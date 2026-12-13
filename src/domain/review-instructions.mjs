import { RULES } from './review-policy.mjs';

// The standing contract an agent needs before it touches `git commit` in a repository whose
// pre-commit hook runs omp-reviewer-kit. One short block, delivered into the agent's own context —
// at Claude Code SessionStart and in OMP's system prompt — because the failure it prevents is an
// agent that never saw the verdict: it reads a killed commit as "no output", guesses PASS or BLOCK,
// or bypasses the gate. The block is the trigger; the `using-reviewer-kit` skill is the procedure.
//
// The review belongs to the commit. The hook runs it on the staged diff and either lets the commit
// through or refuses it; there is no separate review step in the normal flow. The durable run record
// is what makes a killed call answerable, and the journal is what makes a retry resume.

/**
 * The instruction block for one repository. `skill` is false for a host whose plugin does not ship
 * the `using-reviewer-kit` skill (the Claude Code shell ships only commands, hooks and its bridge):
 * an injected instruction must never point at an artifact its host cannot load.
 *
 * @param {{ skill?: boolean }} [options]
 * @returns {string}
 */
export function reviewInstructions({ skill = true } = {}) {
  const lines = [
    'omp-reviewer-kit is active in this repository: `git commit` runs a multi-stage AI review inside the pre-commit hook, and the review can outlast a tool timeout.',
    `- Use --requirements --json for the applicable rules and --prepare --json for the frozen request. ${RULES.context.requires} ${RULES.evidence.requires}`,
    '- Commit staged paths: `node .omp/review-kit/run-review.mjs --commit --context <file-or-> -m "message"` (source checkout: `node scripts/run-review.mjs` with the same arguments). Use actual task decisions, not a reconstruction from the diff. Manual alternative: `--context request`, `--context submit <id> <file-or->`, then git commit.',
    '- After fixes stage only intended paths and use `--commit --continue <deliveryId>` to confirm unchanged intent; supply --context again if it changed. Recover with `--resume [deliveryId]`; WAIT means leave the owner running. Only COMMITTED with the SHA confirms Git success. `--dispute <deliveryId> <findingId> --evidence <file-or->` takes the evidence object below without runId.',
    '- `review: CONTEXT_REQUIRED` means the review did not start. Follow the printed request, attach the context, and repeat the same commit. If the output is missing, `--context show` on the same runner recovers the request; do not retry an unanswered request in a loop.',
    '- Give the commit room to finish: start it in the tool\'s background mode, or with a timeout above the review\'s per-stage deadline (20 minutes by default). The verdict is the commit\'s own output.',
    '- If the commit call is killed or returns no output, never guess PASS or BLOCK and never use `--no-verify`. The review may still be running or already finished: read the newest record in `~/.omp/review-kit-runs/` (`state`, `verdict`, `reasons`, `reportPath`) and open the report.',
    '- No finished verdict? Wait for a live run. Resume an interrupted run only after checking its status: finished stages are reused, so the review continues from the first unfinished stage instead of starting over.',
    '- Evidence is read only from the base revision (HEAD), never from the staged change: on `EVIDENCE_REQUIRED`, `EVIDENCE_STAGED` or `evidence not proven`, measure, update the records and the manifest `sha256`, commit only `evidence/*` first (before a merge commit), then repeat the original commit; staging records with the change certifies nothing.',
    '- Test coverage blocks per changed behavior, not per file: every new branch, boundary, default, and error path reachable from a caller needs a focused test that fails if the behavior is reverted (enumerate deleted/empty/binary/second-run inputs too, and test through the public wiring, not only a helper). A blocking coverage gap names the required edge and mutation tests in the report.',
    '- An infrastructure BLOCK is a provider/model failure, not a finding: the `review: stage ... failed` lines name the error, the attempted models and the fallback chain — quote them, fix quota or routing, and commit again; never kill the host process or pass `--no-verify`. A `review: journal replay` line means the verdict came from the journal without running models.',
    '- Read --result <runId> --json. Link fixes by task_id + previous_run_id. To dispute a blocker, use --dispute <findingId> <file-or-> --json with runId, observation, counterfact and evidence [{path,line,quote}]; check the verifier answer, not just the receipt. ESCALATE stops automatic retries.',
    '- Never bypass review with `--no-verify`. Inspect all blockers, not just the primary class. Do not retry an unchanged substantive BLOCK hoping for PASS.',
  ];
  if (skill) lines.push('- Full procedure: the `using-reviewer-kit` skill.');
  return lines.join('\n');
}
