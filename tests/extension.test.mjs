import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before, describe, it } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';

import { PluginInstallerService } from '../src/application/installer-service.mjs';
import { renderChainBlock } from '../src/domain/hook-chain.mjs';
import initExtension from '../src/extension.mjs';
import { repoReportsFolderName } from '../src/infra/filesystem-report-store-adapter.mjs';
import { writeRunRecord } from '../src/infra/review-run-store.mjs';

async function createTempRepo() {
  const baseDir = await mkdtemp(path.join(tmpdir(), 'omp-ext-test-'));
  const repoDir = path.join(baseDir, 'repo');
  await mkdir(repoDir, { recursive: true });

  const git = (args) => spawnSync('git', args, { cwd: repoDir, encoding: 'utf8', windowsHide: true });
  git(['init']);
  git(['config', 'user.name', 'Extension Test']);
  git(['config', 'user.email', 'ext@test.local']);

  return { baseDir, repoDir, git };
}

function resolveShExecutable() {
  if (process.platform !== 'win32') {
    return 'sh';
  }
  const gitWhere = spawnSync('where.exe', ['git.exe'], { encoding: 'utf8', windowsHide: true });
  const gitPaths = (gitWhere.stdout ?? '').trim().split(/\r?\n/).filter(Boolean);
  for (const gitPath of gitPaths) {
    const candidate = path.resolve(path.dirname(gitPath), '..', 'bin', 'sh.exe');
    try {
      if (existsSync(candidate)) return candidate;
    } catch { /* keep looking */ }
  }
  const fallback = 'C:\\Program Files\\Git\\bin\\sh.exe';
  return existsSync(fallback) ? fallback : null;
}

function createExtensionHarness() {
  const registeredCommands = new Map();
  const registeredEvents = new Map();
  const logs = [];
  const sentUserMessages = [];
  let agentIdle = true;

  const fakePi = {
    registerCommand(name, options) {
      registeredCommands.set(name, options);
    },
    on(event, handler) {
      registeredEvents.set(event, handler);
    },
    async sendUserMessage(content, options) {
      sentUserMessages.push({ content, options });
      agentIdle = false;
    },
    logger: {
      warn(msg) {
        logs.push({ level: 'warn', msg });
      },
      error(msg) {
        logs.push({ level: 'error', msg });
      },
    },
  };

  initExtension(fakePi);

  const makeCtx = (cwd) => {
    const notifications = [];
    let status = null;
    let ctxIdleOverride;
    return {
      cwd,
      notifications,
      getStatus: () => status,
      isIdle: () => (ctxIdleOverride !== undefined ? ctxIdleOverride : agentIdle),
      waitForIdle: async () => {
        agentIdle = true;
        ctxIdleOverride = true;
      },
      ui: {
        notify(msg, type) {
          notifications.push({ msg, type });
        },
        setStatus(key, text) {
          if (key === 'reviewer-kit') {
            status = text;
          }
        },
      },
    };
  };

  return {
    commands: registeredCommands,
    events: registeredEvents,
    logs,
    sentUserMessages,
    makeCtx,
  };
}

describe('Feature: Native OMP Extension & Installer Service', () => {
  // Every session_start below stops reviews on an older runner, registers its repository and heals the
  // registered ones. Without these settings that reads the developer's ~/.omp/review-kit-runs, can
  // interrupt a live review, and writes to the developer's target registry.
  let savedRunsDir;
  let savedTargets;
  let isolatedRunsBase;
  before(async () => {
    savedRunsDir = process.env.OMP_REVIEW_KIT_RUNS_DIR;
    savedTargets = process.env.OMP_REVIEW_KIT_TARGETS;
    isolatedRunsBase = await mkdtemp(path.join(tmpdir(), 'omp-ext-runs-'));
    process.env.OMP_REVIEW_KIT_RUNS_DIR = path.join(isolatedRunsBase, 'runs');
    process.env.OMP_REVIEW_KIT_TARGETS = path.join(isolatedRunsBase, 'review-kit-targets.json');
  });
  after(async () => {
    if (savedRunsDir === undefined) delete process.env.OMP_REVIEW_KIT_RUNS_DIR;
    else process.env.OMP_REVIEW_KIT_RUNS_DIR = savedRunsDir;
    if (savedTargets === undefined) delete process.env.OMP_REVIEW_KIT_TARGETS;
    else process.env.OMP_REVIEW_KIT_TARGETS = savedTargets;
    await rm(isolatedRunsBase, { recursive: true, force: true });
  });

  it('Scenario 1: empty git repo + session_start creates hook and runner, configures core.hooksPath, sets active status', async () => {
    const { baseDir, repoDir, git } = await createTempRepo();
    try {
      const harness = createExtensionHarness();
      const ctx = harness.makeCtx(repoDir);

      const sessionStart = harness.events.get('session_start');
      assert.ok(sessionStart, 'session_start handler must be registered');
      await sessionStart({}, ctx);

      assert.equal(ctx.getStatus(), 'reviewer-kit: active');

      const hookContent = await readFile(path.join(repoDir, '.githooks', 'pre-commit'), 'utf8');
      assert.match(hookContent, /run-review\.mjs/);

      const runnerContent = await readFile(path.join(repoDir, '.omp', 'review-kit', 'run-review.mjs'), 'utf8');
      assert.equal(runnerContent, await readFile('templates/review-kit/run-review.mjs', 'utf8'));

      const configRes = git(['config', '--get', 'core.hooksPath']);
      assert.equal(configRes.stdout.trim(), '.githooks');
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 1b: session_start injects the review contract into the system prompt, once, and only when the hook is active', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    try {
      const harness = createExtensionHarness();
      const ctx = harness.makeCtx(repoDir);
      const beforeAgentStart = harness.events.get('before_agent_start');
      assert.ok(beforeAgentStart, 'before_agent_start handler must be registered');
      assert.equal(await beforeAgentStart({ systemPrompt: ['base'] }), undefined, 'no contract before the session begins');

      await harness.events.get('session_start')({}, ctx);

      const injected = await beforeAgentStart({ systemPrompt: ['base'] });
      assert.ok(injected, 'an active repository must add the contract');
      assert.equal(injected.systemPrompt[0], 'base');
      assert.equal(injected.systemPrompt.length, 2);
      assert.match(injected.systemPrompt[1], /git commit/);
      assert.match(injected.systemPrompt[1], /~\/\.omp\/review-kit-runs\//);
      assert.match(injected.systemPrompt[1], /--no-verify/);
      assert.match(injected.systemPrompt[1], /using-reviewer-kit/, 'OMP ships the skill, so the contract names it');
      assert.equal(await beforeAgentStart({ systemPrompt: ['base', injected.systemPrompt[1]] }), undefined, 'the contract is never duplicated');
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 1c: leaving Git clears a contract set by an earlier session_start', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    const nonGit = await mkdtemp(path.join(tmpdir(), 'omp-non-git-'));
    try {
      const harness = createExtensionHarness();
      const sessionStart = harness.events.get('session_start');
      const beforeAgentStart = harness.events.get('before_agent_start');

      await sessionStart({}, harness.makeCtx(repoDir));
      assert.ok(await beforeAgentStart({ systemPrompt: ['base'] }), 'the active repository sets the contract');

      await sessionStart({}, harness.makeCtx(nonGit));
      assert.equal(await beforeAgentStart({ systemPrompt: ['base'] }), undefined, 'leaving Git clears a previously set contract');
    } finally {
      await rm(baseDir, { recursive: true, force: true });
      await rm(nonGit, { recursive: true, force: true });
    }
  });

  it('Scenario 1d: a refused setup injects no contract', async () => {
    const { baseDir, repoDir, git } = await createTempRepo();
    try {
      await mkdir(path.join(repoDir, '.githooks'), { recursive: true });
      await writeFile(path.join(repoDir, '.githooks', 'pre-commit'), '#!/bin/sh\necho foreign\n');
      git(['config', 'core.hooksPath', '.githooks']);

      const harness = createExtensionHarness();
      await harness.events.get('session_start')({}, harness.makeCtx(repoDir));
      assert.equal(
        await harness.events.get('before_agent_start')({ systemPrompt: ['base'] }),
        undefined,
        'a repository where the review cannot run must receive no contract',
      );
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 2: repeated session_start on active repo returns active and preserves files unchanged', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    try {
      const harness = createExtensionHarness();
      const ctx = harness.makeCtx(repoDir);
      const sessionStart = harness.events.get('session_start');

      // First run: installs
      await sessionStart({}, ctx);
      assert.equal(ctx.getStatus(), 'reviewer-kit: active');

      const hookPath = path.join(repoDir, '.githooks', 'pre-commit');
      const runnerPath = path.join(repoDir, '.omp', 'review-kit', 'run-review.mjs');
      const hookInitial = await readFile(hookPath, 'utf8');
      const runnerInitial = await readFile(runnerPath, 'utf8');

      // Second run: active, no changes
      await sessionStart({}, ctx);
      assert.equal(ctx.getStatus(), 'reviewer-kit: active');

      const hookSecond = await readFile(hookPath, 'utf8');
      const runnerSecond = await readFile(runnerPath, 'utf8');
      assert.equal(hookSecond, hookInitial);
      assert.equal(runnerSecond, runnerInitial);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 3: stale runner with owned hook is updated to current runner', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    try {
      const installer = new PluginInstallerService();
      await installer.setup(repoDir);

      const runnerPath = path.join(repoDir, '.omp', 'review-kit', 'run-review.mjs');
      await writeFile(runnerPath, '// stale runner v0.0.1\n', 'utf8');

      const staleStatus = await installer.status(repoDir);
      assert.equal(staleStatus.state, 'stale');
      assert.equal(staleStatus.runnerCurrent, false);

      const harness = createExtensionHarness();
      const ctx = harness.makeCtx(repoDir);
      const sessionStart = harness.events.get('session_start');
      await sessionStart({}, ctx);

      assert.equal(ctx.getStatus(), 'reviewer-kit: active');

      const updatedRunner = await readFile(runnerPath, 'utf8');
      assert.equal(updatedRunner, await readFile('templates/review-kit/run-review.mjs', 'utf8'));

      const finalStatus = await installer.status(repoDir);
      assert.equal(finalStatus.state, 'active');
      assert.equal(finalStatus.runnerCurrent, true);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 3b: legacy owned hook is migrated to the trusted path-based template', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    try {
      const installer = new PluginInstallerService();
      await installer.setup(repoDir);
      const hookPath = path.join(repoDir, '.githooks', 'pre-commit');
      const legacyHook = '#!/bin/sh\nset -eu\n\nroot=$(git rev-parse --show-toplevel)\nexec node "$root/.omp/review-kit/run-review.mjs"\n';
      await writeFile(hookPath, legacyHook, 'utf8');

      const staleStatus = await installer.status(repoDir);
      assert.equal(staleStatus.state, 'stale');
      assert.equal(staleStatus.hookOwned, true);
      assert.equal(staleStatus.hookCurrent, false);

      const result = await installer.setup(repoDir);
      const migratedHook = await readFile(hookPath, 'utf8');

      assert.equal(result.success, true);
      assert.equal(result.state, 'updated');
      assert.equal((await installer.status(repoDir)).state, 'active');
      assert.match(migratedHook, /hook_dir=\$\(CDPATH= cd/);
      assert.doesNotMatch(migratedHook, /git rev-parse/);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 4: foreign .githooks/pre-commit remains byte-for-byte identical and reports conflict', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    try {
      const githooksDir = path.join(repoDir, '.githooks');
      await mkdir(githooksDir, { recursive: true });
      const foreignHook = '#!/bin/sh\n# foreign proprietary hook\nexit 0\n';
      const hookPath = path.join(githooksDir, 'pre-commit');
      await writeFile(hookPath, foreignHook, 'utf8');

      const harness = createExtensionHarness();
      const ctx = harness.makeCtx(repoDir);
      const sessionStart = harness.events.get('session_start');
      await sessionStart({}, ctx);

      assert.equal(ctx.getStatus(), 'reviewer-kit: conflict');

      const hookAfter = await readFile(hookPath, 'utf8');
      assert.equal(hookAfter, foreignHook);

      const installer = new PluginInstallerService();
      const status = await installer.status(repoDir);
      assert.equal(status.state, 'conflict');
      assert.match(status.conflictReason, /Existing \.githooks\/pre-commit does not match/);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 4c: foreign .githooks/pre-commit chaining into pre-commit.d is adopted and preserved', async () => {
    const { baseDir, repoDir, git } = await createTempRepo();
    try {
      const githooksDir = path.join(repoDir, '.githooks');
      await mkdir(githooksDir, { recursive: true });
      const foreignHook = '#!/bin/sh\nset -eu\nhook_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n"$hook_dir/pre-commit.d/00-omp-reviewer-kit.chain"\n';
      const hookPath = path.join(githooksDir, 'pre-commit');
      await writeFile(hookPath, foreignHook, 'utf8');
      if (process.platform !== 'win32') await chmod(hookPath, 0o755);

      const harness = createExtensionHarness();
      const ctx = harness.makeCtx(repoDir);
      const sessionStart = harness.events.get('session_start');
      await sessionStart({}, ctx);

      assert.equal(ctx.getStatus(), 'reviewer-kit: active');
      assert.equal(await readFile(hookPath, 'utf8'), foreignHook, 'foreign hook must stay byte-identical');

      const chainedPath = path.join(githooksDir, 'pre-commit.d', '00-omp-reviewer-kit.chain');
      const chainedContent = await readFile(chainedPath, 'utf8');
      assert.match(chainedContent, /omp-reviewer-kit chained hook/);
      assert.match(chainedContent, /run-review\.mjs/);

      const runnerContent = await readFile(path.join(repoDir, '.omp', 'review-kit', 'run-review.mjs'), 'utf8');
      assert.equal(runnerContent, await readFile('templates/review-kit/run-review.mjs', 'utf8'));
      assert.equal(git(['config', '--get', 'core.hooksPath']).stdout.trim(), '.githooks');

      const status = await new PluginInstallerService().status(repoDir);
      assert.equal(status.state, 'active');
      assert.equal(status.hookChained, true);
      assert.equal(status.chainedHookPresent, true);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 4d: chained hook with missing chain entry is repaired without touching foreign hook', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    try {
      const githooksDir = path.join(repoDir, '.githooks');
      await mkdir(githooksDir, { recursive: true });
      const foreignHook = '#!/bin/sh\nset -eu\nhook_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n"$hook_dir/pre-commit.d/00-omp-reviewer-kit.chain"\n';
      const hookPath = path.join(githooksDir, 'pre-commit');
      await writeFile(hookPath, foreignHook, 'utf8');
      if (process.platform !== 'win32') await chmod(hookPath, 0o755);

      const installer = new PluginInstallerService();
      const before = await installer.status(repoDir);
      assert.equal(before.state, 'inactive');
      assert.equal(before.hookChained, true);
      assert.equal(before.chainedHookPresent, false);

      const result = await installer.setup(repoDir);
      assert.equal(result.success, true);
      assert.equal(await readFile(hookPath, 'utf8'), foreignHook, 'foreign hook must stay byte-identical');

      const chainedContent = await readFile(path.join(githooksDir, 'pre-commit.d', '00-omp-reviewer-kit.chain'), 'utf8');
      assert.match(chainedContent, /run-review\.mjs/);
      assert.equal((await installer.status(repoDir)).state, 'active');
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 4e: chained hook with stale chain entry is repaired and repo configured', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    try {
      const githooksDir = path.join(repoDir, '.githooks');
      const chainDir = path.join(githooksDir, 'pre-commit.d');
      await mkdir(chainDir, { recursive: true });
      const foreignHook = '#!/bin/sh\nset -eu\nhook_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n"$hook_dir/pre-commit.d/00-omp-reviewer-kit.chain"\n';
      const hookPath = path.join(githooksDir, 'pre-commit');
      await writeFile(hookPath, foreignHook, 'utf8');
      if (process.platform !== 'win32') await chmod(hookPath, 0o755);
      const chainedPath = path.join(chainDir, '00-omp-reviewer-kit.chain');
      await writeFile(chainedPath, '#!/bin/sh\n# stale chain entry\nexit 0\n', 'utf8');

      const installer = new PluginInstallerService();
      const result = await installer.setup(repoDir);
      assert.equal(result.success, true);
      assert.equal(result.state, 'installed');
      assert.equal(await readFile(hookPath, 'utf8'), foreignHook, 'foreign hook must stay byte-identical');
      assert.match(await readFile(chainedPath, 'utf8'), /omp-reviewer-kit chained hook/);
      assert.equal((await installer.status(repoDir)).state, 'active');
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 4f: foreign hook without chain marker still reports conflict', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    try {
      const githooksDir = path.join(repoDir, '.githooks');
      await mkdir(githooksDir, { recursive: true });
      const foreignHook = '#!/bin/sh\n# foreign proprietary hook\nexit 0\n';
      await writeFile(path.join(githooksDir, 'pre-commit'), foreignHook, 'utf8');

      const installer = new PluginInstallerService();
      const status = await installer.status(repoDir);
      assert.equal(status.state, 'conflict');
      assert.equal(status.hookChained, false);
      assert.match(status.conflictReason, /does not match omp-reviewer-kit template/);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 4g: foreign hook calling a different chain entry name stays conflict', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    try {
      const githooksDir = path.join(repoDir, '.githooks');
      await mkdir(githooksDir, { recursive: true });
      // Calls a DIFFERENT entry — our review stage would never run.
      const foreignHook = '#!/bin/sh\nset -eu\nhook_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n"$hook_dir/pre-commit.d/10-lint.chain"\n';
      const hookPath = path.join(githooksDir, 'pre-commit');
      await writeFile(hookPath, foreignHook, 'utf8');

      const installer = new PluginInstallerService();
      const status = await installer.status(repoDir);
      assert.equal(status.state, 'conflict');
      assert.equal(status.hookChained, false);

      const result = await installer.setup(repoDir);
      assert.equal(result.success, false);
      assert.equal(result.state, 'conflict');
      assert.equal(await readFile(hookPath, 'utf8'), foreignHook, 'foreign hook must stay byte-identical');
      await assert.rejects(readFile(path.join(githooksDir, 'pre-commit.d', '00-omp-reviewer-kit.chain'), 'utf8'), { code: 'ENOENT' });
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 4h: foreign hook enumerating pre-commit.d/*.chain is adopted', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    try {
      const githooksDir = path.join(repoDir, '.githooks');
      await mkdir(githooksDir, { recursive: true });
      const foreignHook = '#!/bin/sh\nset -eu\nhook_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nfor h in "$hook_dir/pre-commit.d"/*.chain; do "$h"; done\n';
      const hookPath = path.join(githooksDir, 'pre-commit');
      await writeFile(hookPath, foreignHook, 'utf8');
      if (process.platform !== 'win32') await chmod(hookPath, 0o755);

      const installer = new PluginInstallerService();
      const status = await installer.status(repoDir);
      assert.equal(status.hookChained, true);

      const result = await installer.setup(repoDir);
      assert.equal(result.success, true);
      assert.equal(await readFile(hookPath, 'utf8'), foreignHook, 'foreign hook must stay byte-identical');
      assert.match(await readFile(path.join(githooksDir, 'pre-commit.d', '00-omp-reviewer-kit.chain'), 'utf8'), /run-review\.mjs/);
      assert.equal((await installer.status(repoDir)).state, 'active');
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 4i: non-executable foreign chained hook reports conflict, not false active', async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX mode bits are not enforced on Windows');
      return;
    }
    const { baseDir, repoDir } = await createTempRepo();
    try {
      const githooksDir = path.join(repoDir, '.githooks');
      await mkdir(githooksDir, { recursive: true });
      const foreignHook = '#!/bin/sh\nset -eu\nhook_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n"$hook_dir/pre-commit.d/00-omp-reviewer-kit.chain"\n';
      const hookPath = path.join(githooksDir, 'pre-commit');
      await writeFile(hookPath, foreignHook, 'utf8');
      await chmod(hookPath, 0o644);

      const installer = new PluginInstallerService();
      const status = await installer.status(repoDir);
      assert.equal(status.state, 'conflict');
      assert.match(status.conflictReason, /not executable/);

      const result = await installer.setup(repoDir);
      assert.equal(result.success, false, 'must not claim success on a hook git cannot run');
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 4j: deployed chain entry resolves the repo root and execs the runner', async (t) => {
    const sh = resolveShExecutable();
    if (!sh) {
      t.skip('no POSIX shell available to execute the chain script');
      return;
    }
    const { baseDir, repoDir } = await createTempRepo();
    try {
      const githooksDir = path.join(repoDir, '.githooks');
      await mkdir(githooksDir, { recursive: true });
      const foreignHook = '#!/bin/sh\nset -eu\nhook_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n"$hook_dir/pre-commit.d/00-omp-reviewer-kit.chain"\n';
      const hookPath = path.join(githooksDir, 'pre-commit');
      await writeFile(hookPath, foreignHook, 'utf8');
      if (process.platform !== 'win32') await chmod(hookPath, 0o755);

      const installer = new PluginInstallerService();
      const result = await installer.setup(repoDir);
      assert.equal(result.success, true);

      // Replace the deployed runner with a stub that proves which path node resolved.
      const markerPath = path.join(repoDir, 'chain-marker.txt');
      const runnerPath = path.join(repoDir, '.omp', 'review-kit', 'run-review.mjs');
      await writeFile(
        runnerPath,
        `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(markerPath)}, process.argv[1]);\n`,
        'utf8'
      );

      const chainPath = path.join(githooksDir, 'pre-commit.d', '00-omp-reviewer-kit.chain');
      const run = spawnSync(sh, [chainPath], { cwd: repoDir, encoding: 'utf8', windowsHide: true });
      assert.equal(run.status, 0, `chain script failed: ${run.stderr}`);
      assert.equal(await readFile(markerPath, 'utf8'), runnerPath);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 4b: unrelated .githooks hook remains inactive and byte-for-byte identical during session_start', async () => {
      const { baseDir, repoDir, git } = await createTempRepo();
      try {
        const hooksDir = path.join(repoDir, '.githooks');
        const foreignHookPath = path.join(hooksDir, 'commit-msg');
        const foreignHook = '#!/bin/sh\nexit 0\n';
        await mkdir(hooksDir, { recursive: true });
        await writeFile(foreignHookPath, foreignHook, 'utf8');

        const harness = createExtensionHarness();
        const ctx = harness.makeCtx(repoDir);
        await harness.events.get('session_start')({}, ctx);

        assert.equal(ctx.getStatus(), 'reviewer-kit: conflict');
        assert.equal(await readFile(foreignHookPath, 'utf8'), foreignHook);
        assert.notEqual(git(['config', '--get', 'core.hooksPath']).status, 0);
        await assert.rejects(readFile(path.join(repoDir, '.omp', 'review-kit', 'run-review.mjs'), 'utf8'), { code: 'ENOENT' });
      } finally {
        await rm(baseDir, { recursive: true, force: true });
      }
    });

    it('Scenario 4c: an omp-tasks worker checkout keeps its stale runner through session_start and the setup command', async () => {
      const baseDir = await mkdtemp(path.join(tmpdir(), 'omp-ext-worker-'));
      const workerDir = path.join(baseDir, 'omp-tasks', 'task-1', 'wt');
      try {
        await mkdir(workerDir, { recursive: true });
        spawnSync('git', ['init'], { cwd: workerDir, windowsHide: true });
        spawnSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: workerDir, windowsHide: true });
        const hookPath = path.join(workerDir, '.githooks', 'pre-commit');
        const runnerPath = path.join(workerDir, '.omp', 'review-kit', 'run-review.mjs');
        const canonicalHook = await readFile(path.join('templates', 'githooks', 'pre-commit'), 'utf8');
        const staleRunner = '// omp-reviewer-kit runner v0.0.1\nold\n';
        await mkdir(path.dirname(hookPath), { recursive: true });
        await writeFile(hookPath, canonicalHook);
        await mkdir(path.dirname(runnerPath), { recursive: true });
        await writeFile(runnerPath, staleRunner);

        const harness = createExtensionHarness();
        const sessionCtx = harness.makeCtx(workerDir);
        await harness.events.get('session_start')({}, sessionCtx);

        assert.equal(await readFile(runnerPath, 'utf8'), staleRunner, 'session_start does not repair the worker checkout');
        assert.equal(await readFile(hookPath, 'utf8'), canonicalHook);
        assert.equal(sessionCtx.getStatus(), null, 'and shows no status for it');

        const commandCtx = harness.makeCtx(workerDir);
        await harness.commands.get('reviewer-kit:setup').handler('', commandCtx);

        assert.equal(commandCtx.notifications.length, 1);
        assert.equal(commandCtx.notifications[0].type, 'warning');
        assert.match(commandCtx.notifications[0].msg, /omp-tasks/);
        assert.equal(await readFile(runnerPath, 'utf8'), staleRunner, 'the setup command refuses it too');
      } finally {
        await rm(baseDir, { recursive: true, force: true });
      }
    });

    it('Scenario 4e: the setup command reports a directory outside Git with the exact message and an error status', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'omp-ext-nogit-'));
      try {
        const harness = createExtensionHarness();
        const commandCtx = harness.makeCtx(dir);
        await harness.commands.get('reviewer-kit:setup').handler('', commandCtx);

        assert.equal(commandCtx.notifications.length, 1);
        assert.equal(commandCtx.notifications[0].type, 'error');
        assert.equal(commandCtx.notifications[0].msg, `reviewer-kit setup failed: Directory is not inside a Git repository: ${dir}`);
        assert.equal(commandCtx.getStatus(), 'reviewer-kit: error');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
    it('Scenario 5: foreign core.hooksPath (.husky) and its files remain untouched and report conflict', async () => { const { baseDir, repoDir, git } = await createTempRepo();
    try {
      git(['config', 'core.hooksPath', '.husky']);
      const huskyDir = path.join(repoDir, '.husky');
      await mkdir(huskyDir, { recursive: true });
      const huskyHook = '#!/bin/sh\nnpm test\n';
      await writeFile(path.join(huskyDir, 'pre-commit'), huskyHook, 'utf8');
      // The repository's own tracked hook is never edited by the kit.
      git(['add', '--', '.husky/pre-commit']);

      const harness = createExtensionHarness();
      const ctx = harness.makeCtx(repoDir);
      const sessionStart = harness.events.get('session_start');
      await sessionStart({}, ctx);

      assert.equal(ctx.getStatus(), 'reviewer-kit: conflict');

      const configRes = git(['config', '--get', 'core.hooksPath']);
      assert.equal(configRes.stdout.trim(), '.husky');

      const huskyAfter = await readFile(path.join(huskyDir, 'pre-commit'), 'utf8');
      assert.equal(huskyAfter, huskyHook);

      const installer = new PluginInstallerService();
      const status = await installer.status(repoDir);
      assert.equal(status.state, 'conflict');
      assert.match(status.conflictReason, /core\.hooksPath is configured to "\.husky"/);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    } });

  it('Scenario 6: user file in standard .git/hooks keeps running, .githooks not created, review chained after it', async () => {
    const { baseDir, repoDir, git } = await createTempRepo();
    try {
      const standardHooksDir = path.join(repoDir, '.git', 'hooks');
      await mkdir(standardHooksDir, { recursive: true });
      const customHook = '#!/bin/sh\necho custom pre-commit\n';
      const hookPath = path.join(standardHooksDir, 'pre-commit');
      await writeFile(hookPath, customHook, 'utf8');

      const harness = createExtensionHarness();
      const ctx = harness.makeCtx(repoDir);
      const sessionStart = harness.events.get('session_start');
      await sessionStart({}, ctx);

      assert.equal(ctx.getStatus(), 'reviewer-kit: active');

      const configRes = git(['config', '--get', 'core.hooksPath']);
      assert.equal(configRes.stdout.trim(), '', 'core.hooksPath must remain unset');

      const hookAfter = await readFile(hookPath, 'utf8');
      assert.equal(hookAfter.replace(renderChainBlock(), ''), customHook, 'the user hook keeps its bytes');
      assert.equal(existsSync(path.join(repoDir, '.githooks')), false);

      const installer = new PluginInstallerService();
      const status = await installer.status(repoDir);
      assert.equal(status.state, 'active');
      assert.match(status.chainHookPath, /[\\/]\.git[\\/]hooks[\\/]pre-commit$/);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 7: non-executable owned hook is reported stale and repaired', async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX executable mode is not enforced by Git on Windows');
      return;
    }

    const { baseDir, repoDir } = await createTempRepo();
    try {
      const installer = new PluginInstallerService();
      await installer.setup(repoDir);
      const hookPath = path.join(repoDir, '.githooks', 'pre-commit');
      await chmod(hookPath, 0o644);

      const stale = await installer.status(repoDir);
      assert.equal(stale.state, 'stale');
      assert.equal(stale.hookExecutable, false);

      const repaired = await installer.setup(repoDir);
      assert.equal(repaired.success, true);
      assert.equal((await installer.status(repoDir)).state, 'active');
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 8: unreadable hook path is reported as conflict and never overwritten', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    try {
      const githooksDir = path.join(repoDir, '.githooks');
      const hookPath = path.join(githooksDir, 'pre-commit');
      await mkdir(githooksDir, { recursive: true });
      await mkdir(hookPath);
      const installer = new PluginInstallerService();

      const result = await installer.setup(repoDir);

      assert.equal(result.success, false);
      assert.equal(result.state, 'conflict');
      assert.match(result.message, /Unable to inspect existing .githooks\/pre-commit/);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 9: repository-controlled hook directory symlink is rejected before writes', async (t) => {
    if (process.platform === 'win32') {
      t.skip('Symlink creation requires elevated Windows privileges');
      return;
    }

    const { baseDir, repoDir } = await createTempRepo();
    const outsideDir = await mkdtemp(path.join(tmpdir(), 'omp-ext-outside-'));
    try {
      await symlink(outsideDir, path.join(repoDir, '.githooks'), 'dir');
      const installer = new PluginInstallerService();

      const result = await installer.setup(repoDir);

      assert.equal(result.success, false);
      assert.equal(result.state, 'conflict');
      assert.match(result.message, /symlink component/);
      assert.equal(await readFile(path.join(outsideDir, 'pre-commit'), 'utf8').catch(() => null), null);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('native hooks inspection failure is reported as conflict before switching hooksPath', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    try {
      const standardHooksDir = path.join(repoDir, '.git', 'hooks');
      await rm(standardHooksDir, { recursive: true, force: true });
      await writeFile(standardHooksDir, 'native hooks path is not readable as a directory', 'utf8');
      const installer = new PluginInstallerService();

      const result = await installer.setup(repoDir);

      assert.equal(result.success, false);
      assert.equal(result.state, 'conflict');
      assert.match(result.message, /Unable to inspect standard hooks directory/);
      assert.equal(await readFile(path.join(repoDir, '.git', 'config'), 'utf8').then(content => content.includes('hooksPath')).catch(() => false), false);
      assert.equal(await readFile(path.join(repoDir, '.githooks', 'pre-commit'), 'utf8').catch(() => null), null);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 10: directory outside Git does not create files or throw during session_start', async () => {
    const nonGitDir = await mkdtemp(path.join(tmpdir(), 'omp-non-git-'));
    try {
      const harness = createExtensionHarness();
      const ctx = harness.makeCtx(nonGitDir);
      const sessionStart = harness.events.get('session_start');

      await assert.doesNotReject(async () => {
        await sessionStart({}, ctx);
      });

      assert.equal(ctx.getStatus(), null, 'Status must not be set for non-git directory');
      assert.equal(harness.logs.length, 0, 'No error logs for normal non-git directory');
      assert.equal(await harness.events.get('before_agent_start')({ systemPrompt: ['base'] }), undefined, 'no review contract outside a reviewed repository');

      const installer = new PluginInstallerService();
      const status = await installer.status(nonGitDir);
      assert.equal(status.isGitRepo, false);
      assert.equal(status.state, 'not-git');
    } finally {
      await rm(nonGitDir, { recursive: true, force: true });
    }
  });

  it('Scenario 11: /reviewer-kit:setup on conflict emits warning notification and keeps conflict status', async () => {
    const { baseDir, repoDir, git } = await createTempRepo();
    try {
      git(['config', 'core.hooksPath', '.custom-hooks']);

      const harness = createExtensionHarness();
      const ctx = harness.makeCtx(repoDir);
      const setupCmd = harness.commands.get('reviewer-kit:setup');
      assert.ok(setupCmd, 'reviewer-kit:setup must be registered');

      await setupCmd.handler('', ctx);

      assert.equal(ctx.getStatus(), 'reviewer-kit: conflict');
      assert.equal(ctx.notifications.length, 1);
      assert.equal(ctx.notifications[0].type, 'warning');
      assert.match(ctx.notifications[0].msg, /reviewer-kit setup conflict/);

      const doctorReport = await new PluginInstallerService().doctor(repoDir);
      const conflictCheck = doctorReport.checks.find((c) => c.name === 'Pre-commit hook conflict');
      assert.ok(conflictCheck);
      assert.equal(conflictCheck.status, 'WARN');
      assert.match(conflictCheck.message, /core\.hooksPath is configured to "\.custom-hooks"/);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('shows the native review while the commit runs, then the BLOCK verdict', async () => {
    const harness = createExtensionHarness();
    const ctx = harness.makeCtx(process.cwd());
    const start = harness.events.get('tool_execution_start');
    const end = harness.events.get('tool_execution_end');

    await start({ type: 'tool_execution_start', toolCallId: 'commit-1', toolName: 'bash', args: { command: 'git commit -m "test"' } }, ctx);
    assert.equal(ctx.getStatus(), 'reviewer-kit: native review running for the commit');

    await end({
      type: 'tool_execution_end',
      toolCallId: 'commit-1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'review: BLOCK (reviewer verdict BLOCK)\n' }] },
      isError: true,
    }, ctx);
    assert.equal(ctx.getStatus(), 'reviewer-kit: native review · BLOCK · commit stopped; report saved');
  });

  it('prioritizes BLOCK when the output carries both verdict lines', async () => {
    const harness = createExtensionHarness();
    const ctx = harness.makeCtx(process.cwd());
    const start = harness.events.get('tool_execution_start');
    const end = harness.events.get('tool_execution_end');

    await start({
      type: 'tool_execution_start',
      toolCallId: 'mixed-verdict-commit',
      toolName: 'bash',
      args: { command: 'git commit -m "mixed"' },
    }, ctx);
    await end({
      type: 'tool_execution_end',
      toolCallId: 'mixed-verdict-commit',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'review: PASS\nreview: BLOCK (reviewer verdict BLOCK)\n' }] },
      isError: true,
    }, ctx);

    assert.match(ctx.getStatus(), /· BLOCK ·/);
    assert.doesNotMatch(ctx.getStatus(), /PASS/);
  });

  it('shows PASS when the output carries the PASS verdict line', async () => {
    const harness = createExtensionHarness();
    const ctx = harness.makeCtx(process.cwd());
    const start = harness.events.get('tool_execution_start');
    const end = harness.events.get('tool_execution_end');

    await start({
      type: 'tool_execution_start',
      toolCallId: 'pass-commit',
      toolName: 'bash',
      args: { command: 'git commit -m "pass"' },
    }, ctx);
    await end({
      type: 'tool_execution_end',
      toolCallId: 'pass-commit',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'review: PASS\nreview: report /r.md\n' }] },
      isError: false,
    }, ctx);

    assert.equal(ctx.getStatus(), 'reviewer-kit: native review · PASS · commit may continue');
  });

  it('does not show review progress for commits that skip hooks', async () => {
    const harness = createExtensionHarness();
    const ctx = harness.makeCtx(process.cwd());
    const start = harness.events.get('tool_execution_start');

    for (const [toolCallId, command] of [
      ['no-verify-long', 'git commit --no-verify -m "test"'],
      ['no-verify-short', 'git commit -n -m "test"'],
      ['no-verify-clustered-short', 'git commit -nq -m "test"'],
    ]) {
      await start({
        type: 'tool_execution_start',
        toolCallId,
        toolName: 'bash',
        args: { command },
      }, ctx);
      assert.equal(ctx.getStatus(), null);
    }
  });

  it('tracks commits whose message merely mentions bypass flags', async () => {
    const harness = createExtensionHarness();
    const ctx = harness.makeCtx(process.cwd());
    const start = harness.events.get('tool_execution_start');

    for (const [toolCallId, command] of [
      ['message-mentions-long-flag', 'git commit -m "--no-verify"'],
      ['message-mentions-short-flag', 'git commit -m "-n"'],
    ]) {
      await start({
        type: 'tool_execution_start',
        toolCallId,
        toolName: 'bash',
        args: { command },
      }, ctx);
      assert.equal(ctx.getStatus(), 'reviewer-kit: native review running for the commit');
    }
  });

  it('shows skipped status for an empty staged change', async () => {
    const harness = createExtensionHarness();
    const ctx = harness.makeCtx(process.cwd());
    const start = harness.events.get('tool_execution_start');
    const end = harness.events.get('tool_execution_end');

    await start({
      type: 'tool_execution_start',
      toolCallId: 'empty-commit',
      toolName: 'bash',
      args: { command: 'git commit -m "empty"' },
    }, ctx);
    await end({
      type: 'tool_execution_end',
      toolCallId: 'empty-commit',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'review: SKIPPED (no staged changes)\n' }] },
      isError: false,
    }, ctx);

    assert.equal(ctx.getStatus(), 'reviewer-kit: native review · SKIPPED · no staged changes; commit may continue');
  });

  it('ignores shell text that merely mentions git commit', async () => {
    const harness = createExtensionHarness();
    const ctx = harness.makeCtx(process.cwd());
    const start = harness.events.get('tool_execution_start');

    for (const [toolCallId, command] of [
      ['log-format', 'git log --format="git commit"'],
      ['printf-text', "printf 'git commit\n'"],
    ]) {
      await start({
        type: 'tool_execution_start',
        toolCallId,
        toolName: 'bash',
        args: { command },
      }, ctx);
      assert.equal(ctx.getStatus(), null);
    }
  });

  it('/reviewer-kit:status prints the absolute path of the latest saved report right after its verdict', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    const reportsRoot = path.join(baseDir, 'reports');
    const savedReportsDir = process.env.OMP_REVIEW_KIT_REPORTS_DIR;
    try {
      const { repoRoot } = await new PluginInstallerService().status(repoDir);
      const reportDir = path.join(reportsRoot, repoReportsFolderName(repoRoot));
      await mkdir(reportDir, { recursive: true });
      const reportPath = path.join(reportDir, `2026-10-10T20-21-51-525Z-${'c'.repeat(64)}.md`);
      await writeFile(reportPath, `# reviewer-kit review: BLOCK

- Diff SHA-256: ${'c'.repeat(64)}
`, 'utf8');
      process.env.OMP_REVIEW_KIT_REPORTS_DIR = reportsRoot;

      const harness = createExtensionHarness();
      const ctx = harness.makeCtx(repoDir);
      await harness.commands.get('reviewer-kit:status').handler('', ctx);
      const lines = ctx.notifications.map((n) => n.msg).join('\n').split('\n');
      const verdictAt = lines.indexOf('Latest Review: BLOCK (2026-10-10T20:21:51.525Z)');
      assert.notEqual(verdictAt, -1, lines.join('\n'));
      assert.equal(lines[verdictAt + 1], `Report: ${reportPath}`);
    } finally {
      if (savedReportsDir === undefined) delete process.env.OMP_REVIEW_KIT_REPORTS_DIR;
      else process.env.OMP_REVIEW_KIT_REPORTS_DIR = savedReportsDir;
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('/reviewer-kit:status prints no Report line when the reports folder holds no report', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    const reportsRoot = path.join(baseDir, 'reports');
    const savedReportsDir = process.env.OMP_REVIEW_KIT_REPORTS_DIR;
    try {
      const { repoRoot } = await new PluginInstallerService().status(repoDir);
      await mkdir(path.join(reportsRoot, repoReportsFolderName(repoRoot)), { recursive: true });
      process.env.OMP_REVIEW_KIT_REPORTS_DIR = reportsRoot;

      const harness = createExtensionHarness();
      const ctx = harness.makeCtx(repoDir);
      await harness.commands.get('reviewer-kit:status').handler('', ctx);
      const text = ctx.notifications.map((n) => n.msg).join('\n');
      assert.match(text, /^Status: /m);
      assert.doesNotMatch(text, /Latest Review:/);
      assert.doesNotMatch(text, /^Report: /m);
    } finally {
      if (savedReportsDir === undefined) delete process.env.OMP_REVIEW_KIT_REPORTS_DIR;
      else process.env.OMP_REVIEW_KIT_REPORTS_DIR = savedReportsDir;
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('/reviewer-kit:status names the last run duration and its stage timings', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    const runsDir = path.join(baseDir, 'runs');
    const savedRunsDir = process.env.OMP_REVIEW_KIT_RUNS_DIR;
    const savedReportsDir = process.env.OMP_REVIEW_KIT_REPORTS_DIR;
    try {
      const { repoRoot } = await new PluginInstallerService().status(repoDir);
      process.env.OMP_REVIEW_KIT_RUNS_DIR = runsDir;
      process.env.OMP_REVIEW_KIT_REPORTS_DIR = path.join(baseDir, 'reports');
      await writeRunRecord({
        schema: 'review-run-record@2',
        runId: 'run-status',
        state: 'blocked',
        verdict: 'BLOCK',
        startedAt: '2026-11-01T09:12:33.120Z',
        durationMs: 252_340,
        repoRoot,
        stages: [{ agent: 'review-context-scout', status: 'completed', durationMs: 62_000 }],
      }, { dir: runsDir });

      const harness = createExtensionHarness();
      const ctx = harness.makeCtx(repoDir);
      await harness.commands.get('reviewer-kit:status').handler('', ctx);
      const text = ctx.notifications.map((n) => n.msg).join('\n');
      assert.match(text, /^Last run: BLOCK 4m12s · scout 1m02s$/m);
    } finally {
      if (savedRunsDir === undefined) delete process.env.OMP_REVIEW_KIT_RUNS_DIR;
      else process.env.OMP_REVIEW_KIT_RUNS_DIR = savedRunsDir;
      if (savedReportsDir === undefined) delete process.env.OMP_REVIEW_KIT_REPORTS_DIR;
      else process.env.OMP_REVIEW_KIT_REPORTS_DIR = savedReportsDir;
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('/reviewer-kit:status reports a running review as liveness, never as an assumed hang', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    const runsDir = path.join(baseDir, 'runs');
    const savedRunsDir = process.env.OMP_REVIEW_KIT_RUNS_DIR;
    const savedReportsDir = process.env.OMP_REVIEW_KIT_REPORTS_DIR;
    try {
      const { repoRoot } = await new PluginInstallerService().status(repoDir);
      process.env.OMP_REVIEW_KIT_RUNS_DIR = runsDir;
      process.env.OMP_REVIEW_KIT_REPORTS_DIR = path.join(baseDir, 'reports');
      await writeRunRecord({
        schema: 'review-run-record@2',
        runId: 'run-live',
        state: 'running',
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        // The test process is the runner, so the pid answers for real and the record is fresh.
        runnerPid: process.pid,
        repoRoot,
        stages: [{ agent: 'review-context-scout', status: 'running', durationMs: 40_000 }],
      }, { dir: runsDir });

      const harness = createExtensionHarness();
      const ctx = harness.makeCtx(repoDir);
      await harness.commands.get('reviewer-kit:status').handler('', ctx);
      const text = ctx.notifications.map((n) => n.msg).join('\n');
      assert.match(text, /^Running review: (working|quiet|stalled|unknown) · /m);
      assert.doesNotMatch(text, /hung/i);
    } finally {
      if (savedRunsDir === undefined) delete process.env.OMP_REVIEW_KIT_RUNS_DIR;
      else process.env.OMP_REVIEW_KIT_RUNS_DIR = savedRunsDir;
      if (savedReportsDir === undefined) delete process.env.OMP_REVIEW_KIT_REPORTS_DIR;
      else process.env.OMP_REVIEW_KIT_REPORTS_DIR = savedReportsDir;
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('/reviewer-kit:status never announces a killed review as a running one', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    const runsDir = path.join(baseDir, 'runs');
    const savedRunsDir = process.env.OMP_REVIEW_KIT_RUNS_DIR;
    const savedReportsDir = process.env.OMP_REVIEW_KIT_REPORTS_DIR;
    try {
      const { repoRoot } = await new PluginInstallerService().status(repoDir);
      process.env.OMP_REVIEW_KIT_RUNS_DIR = runsDir;
      process.env.OMP_REVIEW_KIT_REPORTS_DIR = path.join(baseDir, 'reports');
      // A killed review: state `running`, a pid that cannot belong to it, and a record far older
      // than the stage deadline. The probe calls this `unknown`, so no running line may be printed.
      await writeRunRecord({
        schema: 'review-run-record@2',
        runId: 'run-killed',
        state: 'running',
        startedAt: new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString(),
        runnerPid: 2147483000,
        repoRoot,
        stages: [{ agent: 'review-context-scout', status: 'running', durationMs: 40_000 }],
      }, { dir: runsDir });

      const harness = createExtensionHarness();
      const ctx = harness.makeCtx(repoDir);
      await harness.commands.get('reviewer-kit:status').handler('', ctx);
      const text = ctx.notifications.map((n) => n.msg).join('\n');
      assert.doesNotMatch(text, /Running review:/);
      assert.match(text, /^Status: /m);
    } finally {
      if (savedRunsDir === undefined) delete process.env.OMP_REVIEW_KIT_RUNS_DIR;
      else process.env.OMP_REVIEW_KIT_RUNS_DIR = savedRunsDir;
      if (savedReportsDir === undefined) delete process.env.OMP_REVIEW_KIT_REPORTS_DIR;
      else process.env.OMP_REVIEW_KIT_REPORTS_DIR = savedReportsDir;
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('/reviewer-kit:runs lists the runs of this repository and says so when there are none', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    const runsDir = path.join(baseDir, 'runs');
    const savedRunsDir = process.env.OMP_REVIEW_KIT_RUNS_DIR;
    const savedReportsDir = process.env.OMP_REVIEW_KIT_REPORTS_DIR;
    try {
      const { repoRoot } = await new PluginInstallerService().status(repoDir);
      process.env.OMP_REVIEW_KIT_RUNS_DIR = runsDir;
      process.env.OMP_REVIEW_KIT_REPORTS_DIR = path.join(baseDir, 'reports');
      const harness = createExtensionHarness();

      const emptyCtx = harness.makeCtx(repoDir);
      await harness.commands.get('reviewer-kit:runs').handler('', emptyCtx);
      assert.match(emptyCtx.notifications.map((n) => n.msg).join('\n'), /no review runs recorded/);

      await writeRunRecord({
        schema: 'review-run-record@2',
        runId: 'run-listed',
        state: 'passed',
        verdict: 'PASS',
        startedAt: '2026-11-01T09:12:33.120Z',
        durationMs: 252_340,
        repoRoot,
        reportPath: 'C:/reports/x.md',
        stages: [{ agent: 'review-risk-hunter', status: 'completed', durationMs: 130_000 }],
      }, { dir: runsDir });
      const other = await writeRunRecord({
        schema: 'review-run-record@2',
        runId: 'run-foreign',
        state: 'passed',
        verdict: 'PASS',
        startedAt: '2026-11-01T09:13:33.120Z',
        durationMs: 1_000,
        repoRoot: path.join(baseDir, 'somewhere-else'),
      }, { dir: runsDir });
      assert.ok(other.endsWith('.json'));

      const ctx = harness.makeCtx(repoDir);
      await harness.commands.get('reviewer-kit:runs').handler('', ctx);
      const text = ctx.notifications.map((n) => n.msg).join('\n');
      assert.match(text, /^2026-11-01T09:12:33.120Z PASS 4m12s · hunter 2m10s$/m);
      assert.doesNotMatch(text, /run-foreign|somewhere-else/, 'another repository stays out of this list');
      assert.match(text, /^Report: C:\/reports\/x\.md$/m);
    } finally {
      if (savedRunsDir === undefined) delete process.env.OMP_REVIEW_KIT_RUNS_DIR;
      else process.env.OMP_REVIEW_KIT_RUNS_DIR = savedRunsDir;
      if (savedReportsDir === undefined) delete process.env.OMP_REVIEW_KIT_REPORTS_DIR;
      else process.env.OMP_REVIEW_KIT_REPORTS_DIR = savedReportsDir;
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('/reviewer-kit:runs finds this repository through another spelling of its path', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    const runsDir = path.join(baseDir, 'runs');
    const aliasDir = path.join(baseDir, 'alias-repo');
    const savedRunsDir = process.env.OMP_REVIEW_KIT_RUNS_DIR;
    try {
      // One repository can be reached through a junction, a symlink, or (on Windows) a different
      // letter case. All of them are the same checkout, so all of them show the same history.
      await symlink(repoDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir');
      process.env.OMP_REVIEW_KIT_RUNS_DIR = runsDir;
      const harness = createExtensionHarness();
      await writeRunRecord({
        schema: 'review-run-record@2',
        runId: 'run-aliased',
        state: 'passed',
        verdict: 'PASS',
        startedAt: '2026-11-01T09:12:33.120Z',
        durationMs: 1_000,
        repoRoot: repoDir,
        reportPath: 'C:/reports/aliased.md',
      }, { dir: runsDir });

      const spellings = [aliasDir, ...(process.platform === 'win32' ? [repoDir.toUpperCase()] : [])];
      for (const cwd of spellings) {
        const ctx = harness.makeCtx(cwd);
        await harness.commands.get('reviewer-kit:runs').handler('', ctx);
        assert.match(
          ctx.notifications.map((n) => n.msg).join('\n'),
          /^Report: C:\/reports\/aliased\.md$/m,
          `${cwd} is the same repository as ${repoDir}`,
        );
      }
    } finally {
      if (savedRunsDir === undefined) delete process.env.OMP_REVIEW_KIT_RUNS_DIR;
      else process.env.OMP_REVIEW_KIT_RUNS_DIR = savedRunsDir;
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('PluginInstallerService doctor reports diagnostic health checks', async () => {
    const { baseDir, repoDir } = await createTempRepo();
    try {
      const installer = new PluginInstallerService();
      await installer.setup(repoDir);

      const report = await installer.doctor(repoDir);
      assert.equal(typeof report.ok, 'boolean');
      assert.ok(report.checks.length >= 4);

      const nodeCheck = report.checks.find((c) => c.name === 'Node.js runtime');
      assert.ok(nodeCheck);
      assert.equal(nodeCheck.status, 'OK');

      const gitCheck = report.checks.find((c) => c.name === 'Git executable');
      assert.ok(gitCheck);
      assert.equal(gitCheck.status, 'OK');

      const hookCheck = report.checks.find((c) => c.name === 'Pre-commit hook');
      assert.ok(hookCheck);
      assert.equal(hookCheck.status, 'OK');
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('/slop is registered and its handler sends a dispatcher prompt then blocks until the turn completes', async () => {
    const { commands, makeCtx, sentUserMessages } = createExtensionHarness();
    const slop = commands.get('slop');
    assert.ok(slop, 'slop command must be registered');
    assert.match(slop.description, /slop|adversarial|audit/i);

    const ctx = makeCtx(process.cwd());
    let idleWaited = false;
    ctx.waitForIdle = async () => { idleWaited = true; };
    const result = await slop.handler('src/foo --focus=architecture', ctx);
    assert.equal(result, undefined, 'handler must return void (prompt goes through pi.sendUserMessage)');
    assert.equal(sentUserMessages.length, 1, 'handler must call pi.sendUserMessage exactly once');
    assert.equal(idleWaited, true, 'handler must await ctx.waitForIdle() so the turn completes before returning');
    const prompt = sentUserMessages[0].content;
    assert.equal(typeof prompt, 'string');
    assert.ok(prompt.length > 0);
    assert.match(prompt, /agent "slop"/);
    assert.match(prompt, /src\/foo/);
    assert.match(prompt, /architecture/);
    assert.match(prompt, /VERDICT:/);
  });

  it('/slop handler defaults to the current git status target when args are empty', async () => {
    const { commands, makeCtx, sentUserMessages } = createExtensionHarness();
    const slop = commands.get('slop');
    const ctx = makeCtx(process.cwd());
    await slop.handler('', ctx);
    assert.equal(sentUserMessages.length, 1);
    const prompt = sentUserMessages[0].content;
    assert.match(prompt, /current git status|git diff/i);
    assert.match(prompt, /agent "slop"/);
  });

  it('/slop handler parses space-separated --focus value', async () => {
    const { commands, makeCtx, sentUserMessages } = createExtensionHarness();
    const slop = commands.get('slop');
    const ctx = makeCtx(process.cwd());
    await slop.handler('src/x --focus architecture', ctx);
    const prompt = sentUserMessages[0].content;
    assert.match(prompt, /The audit target is: src\/x\./);
    assert.match(prompt, /The audit focus is: architecture\./);
    assert.doesNotMatch(prompt, /target is: src\/x --focus/);
  });

  it('/slop handler accepts an args array', async () => {
    const { commands, makeCtx, sentUserMessages } = createExtensionHarness();
    const slop = commands.get('slop');
    const ctx = makeCtx(process.cwd());
    await slop.handler(['src/x', '--focus=tests'], ctx);
    const prompt = sentUserMessages[0].content;
    assert.match(prompt, /The audit target is: src\/x\./);
    assert.match(prompt, /The audit focus is: tests\./);
  });

  it('/slop handler consumes a trailing valueless --focus without corrupting the target', async () => {
    const { commands, makeCtx, sentUserMessages } = createExtensionHarness();
    const slop = commands.get('slop');
    const ctx = makeCtx(process.cwd());
    await slop.handler('src/x --focus', ctx);
    const prompt = sentUserMessages[0].content;
    assert.match(prompt, /The audit target is: src\/x\./);
    assert.doesNotMatch(prompt, /--focus/);
  });
});
