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
    '- Optionally prepare context for the staged change first: `node .omp/review-kit/run-review.mjs --context request` (use `node scripts/run-review.mjs --context request` in the reviewer-kit source repository). Use the caller’s accessible task decisions, not a reconstruction from the diff. `--context submit <id> <file-or->` attaches the answer; it is not review approval.',
    '- `review: CONTEXT_REQUIRED` means the review did not start. Follow the printed request, attach the context, and repeat the same commit. If the output is missing, `--context show` on the same runner recovers the request; do not retry an unanswered request in a loop.',
    '- Give the commit room to finish: start it in the tool\'s background mode, or with a timeout above the review\'s per-stage deadline (20 minutes by default). The verdict is the commit\'s own output.',
    '- If the commit call is killed or returns no output, never guess PASS or BLOCK and never use `--no-verify`. The review may still be running or already finished: read the newest record in `~/.omp/review-kit-runs/` (`state`, `verdict`, `reasons`, `reportPath`) and open the report.',
    '- No finished verdict? Commit again: finished stages are reused, so the review continues from the first unfinished stage instead of starting over.',
    '- Evidence is read only from the base revision (HEAD), never from the staged change: on `EVIDENCE_REQUIRED`, `EVIDENCE_STAGED` or `evidence not proven`, measure, update the records and the manifest `sha256`, commit only `evidence/*` first (before a merge commit), then repeat the original commit; staging records with the change certifies nothing.',
    '- An infrastructure BLOCK is a provider/model failure, not a finding: the `review: stage ... failed` lines name the error, the attempted models and the fallback chain — quote them, fix quota or routing, and commit again; never kill the host process or pass `--no-verify`. A `review: journal replay` line means the verdict came from the journal without running models.',
    '- Never bypass a finding with `--no-verify`; the one exception is a procedural BLOCK with zero findings, with the reason in the commit message.',
  ];
  if (skill) lines.push('- Full procedure: the `using-reviewer-kit` skill.');
  return lines.join('\n');
}
