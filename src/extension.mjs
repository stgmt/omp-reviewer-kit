import { PluginInstallerService } from './application/installer-service.mjs';
import { isActiveReviewSnapshot } from './infra/active-review-snapshot.mjs';
import { isGitCommitCommand } from './domain/git-commit-command.mjs';
import { reviewInstructions } from './domain/review-instructions.mjs';
import { TERMINAL_RUN_STATES, formatDuration, stageSummaryLine } from './domain/review-run-summary.mjs';
import { SlopPrompt } from './domain/slop-prompt.mjs';
import { stableReviewSystemPrompt } from './domain/review-system-prompt.mjs';
import { probeRun } from './infra/review-liveness-probe.mjs';
import { readRunRecords, runsRootDir } from './infra/review-run-store.mjs';
import { resolveStageTimeout } from './native/task-engine.mjs';

const REVIEW_STATUS_KEY = 'reviewer-kit';
const AUDIT_AGENTS = new Set(['slop', 'slop-scout', 'slop-verifier', 'review-range-auditor']);

// These diagnostics run in OMP's own task sessions, outside the native review host.
// Only change the child setting. Outside an extension scope OMP can return its global singleton.
async function enableAuditSearch(pi, agent) {
  if (agent?.kind !== 'sub' || !AUDIT_AGENTS.has(agent.name) || pi.getActiveTools().includes('ast_grep')) return;
  const [{ Settings, findScopedSettings, isSettingsInitialized }, { cfgAstGrepEnabled }] = await Promise.all([
    import('@oh-my-pi/pi-coding-agent/config/settings'),
    import('@oh-my-pi/pi-coding-agent/tools/settings'),
  ]);
  const child = findScopedSettings();
  if (!child || (isSettingsInitialized() && child === Settings.instance)) return;
  cfgAstGrepEnabled.override(child, true);
  // OMP queues the registry update in a microtask. Queue activation behind that update.
  await Promise.resolve();
  await pi.setActiveTools([...new Set([...pi.getActiveTools(), 'ast_grep'])]);
}

function textFromToolValue(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(textFromToolValue).join('\n');
  if (!value || typeof value !== 'object') return '';
  return [value.text, value.output, value.content, value.result]
    .map(textFromToolValue)
    .filter(Boolean)
    .join('\n');
}

function bashCommand(args) {
  if (typeof args === 'string') return args;
  if (!args || typeof args !== 'object') return '';
  return typeof args.command === 'string' ? args.command : '';
}

/**
 * Parses /slop command arguments into { target, focus }.
 * Accepts a string ("src/x --focus=architecture") or an args array.
 * `--focus=X` / `--focus X` set the focus; remaining tokens form the target.
 */
function parseSlopArgs(args) {
  const tokens = Array.isArray(args)
    ? args.map(String)
    : String(args ?? '').split(/\s+/).filter(Boolean);
  let focus = '';
  const rest = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '--focus') {
      // Consume the flag even without a value: a trailing '--focus' yields
      // empty focus, never positional target text.
      if (i + 1 < tokens.length && !tokens[i + 1].startsWith('--')) {
        focus = tokens[i + 1];
        i += 1;
      }
    } else if (token.startsWith('--focus=')) {
      focus = token.slice('--focus='.length);
    } else {
      rest.push(token);
    }
  }
  return { target: rest.join(' '), focus };
}

function setReviewStatus(ctx, text) {
  ctx.ui?.setStatus?.(REVIEW_STATUS_KEY, text);
}

/**
 * The native host prints `review: PASS` or `review: BLOCK (reason)` as the last verdict line.
 *
 * @param {string} output
 * @param {boolean} isError
 * @returns {string}
 */
function finalReviewStatus(output, isError) {
  if (/^review: CONTEXT_REQUIRED\b/m.test(output)) return 'reviewer-kit: commit stopped · task context required; review not started';
  if (/^review: CONTEXT_CHANGED\b/m.test(output)) return 'reviewer-kit: commit stopped · staged change or context no longer matches';
  if (/^review: CONTEXT_ERROR\b/m.test(output)) return 'reviewer-kit: commit stopped · context error';
  if (/^review: EVIDENCE_(?:REQUIRED|STAGED)\b/m.test(output)) return 'reviewer-kit: commit stopped · evidence required in the base revision; review not started';
  // BLOCK is checked first: a stale PASS line never outranks a BLOCK verdict in the same output.
  if (/^review: BLOCK/m.test(output)) return 'reviewer-kit: native review · BLOCK · commit stopped; report saved';
  if (/^review: PASS$/m.test(output)) return 'reviewer-kit: native review · PASS · commit may continue';
  if (/^review: SKIPPED \(no staged changes\)$/m.test(output)) return 'reviewer-kit: native review · SKIPPED · no staged changes; commit may continue';
  if (isError) return 'reviewer-kit: native review · error · commit stopped';
  return 'reviewer-kit: native review · finished; result not recognized';
}


/**
 * Native Oh My Pi Extension Entry Point.
 *
 * Implements OMP extension lifecycle:
 * - Subscribes to `session_start` for non-intrusive automatic hook setup in Git repositories.
 * - Registers `/reviewer-kit:setup` for explicit hook initialization.
 * - Registers `/reviewer-kit:status` for inspecting review gate state.
 * - Registers `/reviewer-kit:doctor` for running environment diagnostics.
 *
 * @param {import('@oh-my-pi/pi-coding-agent').ExtensionAPI} pi
 */
export default function initExtension(pi) {
  const installer = new PluginInstallerService();

  const activeReviews = new Map();
  const finalStatusTimers = new Map();
  let reviewGeneration = 0;
  // The review contract reaches the agent's own context, not only the hook's stderr. It is set by
  // session_start once the hook is confirmed active, so an agent in a reviewed repository knows how
  // to run the review alone and how to read a verdict that arrived without its process.
  let reviewContract = null;

  pi.on('before_agent_start', (event, ctx) => {
    if (!reviewContract) {
      if (!ctx?.cwd || !isActiveReviewSnapshot(ctx.cwd)) return undefined;
      const stable = stableReviewSystemPrompt(event, ctx);
      return stable && { systemPrompt: stable };
    }
    const systemPrompt = Array.isArray(event.systemPrompt) ? event.systemPrompt : [];
    if (systemPrompt.includes(reviewContract)) return undefined;
    return { systemPrompt: [...systemPrompt, reviewContract] };
  });

  // A commit must run the review hook. When git would run another hook (a stray core.hooksPath), the
  // guard repairs the checkout and lets the commit go on, or refuses it with the reason.
  pi.on('tool_call', async (event, ctx) => {
    if (!['bash', 'shell', 'terminal'].includes(String(event.toolName).toLowerCase())) return undefined;
    if (!isGitCommitCommand(bashCommand(event.input ?? event.args))) return undefined;
    const guard = await installer.guardCommit(ctx.cwd);
    if (guard.action === 'block') return { block: true, reason: guard.message };
    if (guard.repaired && guard.message) ctx.ui?.notify?.(guard.message, 'warning');
    return undefined;
  });

  pi.on('tool_execution_start', async (event, ctx) => {
    if (!['bash', 'shell', 'terminal'].includes(String(event.toolName).toLowerCase())) return;
    if (!isGitCommitCommand(bashCommand(event.args))) return;

    const generation = ++reviewGeneration;
    activeReviews.set(event.toolCallId, { generation });
    setReviewStatus(ctx, 'reviewer-kit: native review running for the commit');
  });

  pi.on('tool_execution_end', async (event, ctx) => {
    const active = activeReviews.get(event.toolCallId);
    if (!active) return;
    activeReviews.delete(event.toolCallId);
    const previousTimer = finalStatusTimers.get(event.toolCallId);
    if (previousTimer) clearTimeout(previousTimer);

    setReviewStatus(ctx, finalReviewStatus(textFromToolValue(event.result), event.isError));
    const generation = active.generation;
    const timer = setTimeout(() => {
      finalStatusTimers.delete(event.toolCallId);
      if (reviewGeneration !== generation) return;
      setReviewStatus(ctx, 'reviewer-kit: active');
    }, 8_000);
    timer.unref?.();
    finalStatusTimers.set(event.toolCallId, timer);
  });

  // =========================================================================
  // Slash Commands
  // =========================================================================

  pi.registerCommand('reviewer-kit:setup', {
    description: 'Install or repair the pre-commit review hook in the active project',
    handler: async (_args, ctx) => {
      try {
        const result = await installer.setup(ctx.cwd);
        if (result.success) {
          ctx.ui.notify(result.message, 'info');
          if (ctx.ui?.setStatus) {
            ctx.ui.setStatus('reviewer-kit', 'reviewer-kit: active');
          }
        } else if (result.state === 'conflict') {
          ctx.ui.notify(`reviewer-kit setup conflict: ${result.message}`, 'warning');
          if (ctx.ui?.setStatus) {
            ctx.ui.setStatus('reviewer-kit', 'reviewer-kit: conflict');
          }
        } else if (result.state === 'skipped') {
          ctx.ui.notify(result.message, 'warning');
        }
      } catch (err) {
        ctx.ui.notify(`reviewer-kit setup failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
        if (ctx.ui?.setStatus) {
          ctx.ui.setStatus('reviewer-kit', 'reviewer-kit: error');
        }
      }
    },
  });

  pi.registerCommand('reviewer-kit:status', {
    description: 'Display pre-commit review hook status in the active project',
    handler: async (_args, ctx) => {
      try {
        const info = await installer.status(ctx.cwd);
        if (!info.isGitRepo) {
          ctx.ui.notify('reviewer-kit: active directory is not a Git repository.', 'warning');
          return;
        }

        const lines = [
          `Repository: ${info.repoRoot}`,
          `Git core.hooksPath: ${info.configuredHooksPath ?? 'unset'}${info.hooksPathConfigured ? ' (OK)' : ''}`,
          `Pre-commit Hook: ${info.chainHookPath ? (info.chainHookPresent ? `OK (chained into ${info.chainHookPath}${info.chainHookCurrent ? '' : ', newer block'})` : `NOT CHAINED (${info.chainHookPath}; setup adds the block)`) : info.hookFilePresent ? (info.hookOwned ? 'OK (owned)' : info.hookChained ? (info.chainedHookPresent && info.chainedHookCurrent ? 'OK (chained)' : 'CHAINED (entry ' + (info.chainedHookPresent ? 'stale' : 'missing') + ')') : 'CONFLICT (unowned)') : 'MISSING'}`,
          `Runner Script: ${info.runnerPresent ? (info.runnerCurrent ? 'OK (current)' : 'STALE') : 'MISSING'}`,
        ];

        if (info.effectiveHook?.kitExpected) {
          lines.push(`Effective Hook: ${info.effectiveHook.effective ? `OK (git runs ${info.effectiveHook.hookPath}, ${info.effectiveHook.kind})` : `NOT REVIEWED (git runs ${info.effectiveHook.hookPath}: ${info.effectiveHook.kind})`}`);
          const merge = info.effectiveHook.mergeHook;
          if (merge) lines.push(`Pre-merge-commit Hook: ${merge.effective ? 'OK' : 'NOT REVIEWED'} (${merge.hookPath}: ${merge.kind})`);
        }

        if (info.conflictReason) {
          lines.push(`Conflict: ${info.conflictReason}`);
        }

        let overallStatus;
        let notifyLevel;
        if (info.state === 'active') {
          overallStatus = 'ACTIVE (commits guarded)';
          notifyLevel = 'info';
        } else if (info.state === 'conflict') {
          overallStatus = 'CONFLICT (manual resolution required)';
          notifyLevel = 'warning';
        } else {
          overallStatus = 'INACTIVE';
          notifyLevel = 'warning';
        }
        lines.push(`Status: ${overallStatus}`);

        if (info.latestReview) {
          lines.push(`Latest Review: ${info.latestReview.verdict} (${info.latestReview.date})`);
          lines.push(`Report: ${info.latestReview.path}`);
        }

        const recent = await readRunRecords({ repoRoot: info.repoRoot, limit: 5 });
        // A running review is reported as working, quiet or stalled: the hook's silence in a terminal
        // is not evidence of a hang, and this line is what an agent should quote. A killed review
        // leaves its record at `running` forever, so a record the probe calls `exited` or `unknown`
        // is not announced as a running review — the same rule the CLI applies.
        const dir = runsRootDir({});
        let running = null;
        for (const record of recent) {
          if (TERMINAL_RUN_STATES.includes(record.state)) continue;
          const liveness = await probeRun(record, { dir, deadlineMs: resolveStageTimeout() });
          if (liveness.kind === 'exited' || liveness.kind === 'unknown') continue;
          running = liveness;
          break;
        }
        if (running) lines.push(`Running review: ${running.kind} · ${running.text}`);
        const lastRun = recent.find(record => TERMINAL_RUN_STATES.includes(record.state));
        if (lastRun) {
          const stages = stageSummaryLine(lastRun.stages);
          lines.push(`Last run: ${lastRun.verdict ?? String(lastRun.state).toUpperCase()} ${formatDuration(lastRun.durationMs)}${stages ? ` · ${stages}` : ''}`);
        }

        ctx.ui.notify(lines.join('\n'), notifyLevel);
      } catch (err) {
        ctx.ui.notify(`reviewer-kit status check failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    },
  });

  pi.registerCommand('reviewer-kit:runs', {
    description: 'List the recent review runs of this repository with their durations and stage timings',
    handler: async (args, ctx) => {
      try {
        const all = String(Array.isArray(args) ? args.join(' ') : args ?? '').includes('--all');
        const records = await readRunRecords({ repoRoot: ctx.cwd, limit: all ? undefined : 10 });
        if (records.length === 0) {
          ctx.ui.notify('reviewer-kit: no review runs recorded for this repository yet.', 'info');
          return;
        }
        const lines = records.map((record) => {
          const stages = stageSummaryLine(record.stages);
          return `${record.startedAt ?? 'unknown'} ${record.verdict ?? String(record.state).toUpperCase()} ${formatDuration(record.durationMs)}${stages ? ` · ${stages}` : ''}`;
        });
        const newest = records[0];
        if (newest.reportPath) lines.push(`Report: ${newest.reportPath}`);
        ctx.ui.notify(lines.join('\n'), 'info');
      } catch (err) {
        ctx.ui.notify(`reviewer-kit runs failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    },
  });

  pi.registerCommand('reviewer-kit:doctor', {
    description: 'Run diagnostics on OMP Review Kit environment and setup',
    handler: async (_args, ctx) => {
      try {
        const report = await installer.doctor(ctx.cwd);
        const lines = report.checks.map((c) => `[${c.status}] ${c.name}: ${c.message}`);
        const overall = report.ok ? 'All critical checks passed.' : 'One or more checks failed.';
        ctx.ui.notify(`${lines.join('\n')}\n\n${overall}`, report.ok ? 'info' : 'error');
      } catch (err) {
        ctx.ui.notify(`reviewer-kit doctor failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    },
  });
  pi.registerCommand('slop', {
    description: 'Run the adversarial 2-in-1 slop audit (parasitic architecture, spec slop, dead checks) on a target',
    handler: async (args, ctx) => {
      const { target, focus } = parseSlopArgs(args);
      const prompt = new SlopPrompt({ target, focus }).toString();
      // pi.sendUserMessage is fire-and-forget in the ExtensionAPI contract
      // (returns void, wraps session.sendUserMessage asynchronously). The turn
      // starts on the next microtask/tick; calling waitForIdle() synchronously
      // at 0ms would see an empty #runningPrompt and resolve immediately, causing
      // print-mode callers to dispose() before the model begins streaming.
      // Wait for the turn to acquire the streaming state, then block until idle.
      pi.sendUserMessage(prompt);
      if (ctx?.isIdle && ctx?.waitForIdle) {
        const start = Date.now();
        while (ctx.isIdle() && Date.now() - start < 5000) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        await ctx.waitForIdle();
      }
    },
  });


  // =========================================================================
  // Lifecycle Events
  // =========================================================================

  // A new plugin release must reach every repository that already runs the hook, not only
  // the one this session happens to be in.
  const healOtherRepositories = (exceptRoot) => installer.healTargets({ exceptRoot }).then(() => undefined, () => undefined);

  pi.on('session_start', async (_event, ctx) => {
    try {
      await enableAuditSearch(pi, ctx.agent);
    } catch (err) {
      pi.logger?.warn?.(`[reviewer-kit] structural search unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      const info = await installer.status(ctx.cwd);
      if (info.state === 'not-git' || !info.isGitRepo) {
        reviewContract = null;
        if (!isActiveReviewSnapshot(ctx.cwd)) await healOtherRepositories(null);
        return;
      }

      const result = await installer.setup(ctx.cwd);
      reviewContract = result.success
        ? reviewInstructions()
        : null;
      if (result.success) await installer.registerTarget(info.repoRoot);
      await healOtherRepositories(info.repoRoot);
      if (ctx.ui?.setStatus) {
        if (result.success) {
          ctx.ui.setStatus('reviewer-kit', 'reviewer-kit: active');
        } else if (result.state === 'conflict') {
          ctx.ui.setStatus('reviewer-kit', 'reviewer-kit: conflict');
        }
      }
    } catch (err) {
      reviewContract = null;
      if (pi.logger?.warn) {
        pi.logger.warn(`[reviewer-kit] auto-setup failed for ${ctx.cwd}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (ctx.ui?.setStatus) {
        ctx.ui.setStatus('reviewer-kit', 'reviewer-kit: error');
      }
    }
  });
}
