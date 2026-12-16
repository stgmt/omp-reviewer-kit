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
    '- Stage intended paths and run `node .omp/review-kit/run-review.mjs commit --context <file|-> -m <message>` (same arguments for `review-kit` or `node scripts/run-review.mjs` in the kit). Put optional `--repo <root>` before the command. Author commands return JSON by default. Use actual decisions, not a reconstruction from the diff.',
    '- If plain git commit reports CONTEXT_REQUIRED, review did not start. Check the index and use the command above with your message; pre-commit cannot recover it.',
    `- Use \`requirements\` for rules and \`prepare\` for the frozen request. ${RULES.context.requires} ${RULES.evidence.requires}`,
    '- After fixes stage intended paths and use `continue [deliveryId] [--context <file|->] [-m <message>]`; update context for changed intent, evidence or scope. Recover with `resume [deliveryId]`; WAIT means leave the owner running. Only COMMITTED with the SHA confirms Git success.',
    '- Read `plan <deliveryId>` for the ordered checklist. Before spending a review round on record rows, run `evidence check --delivery <deliveryId>`; it is model-free and prints, per obligation, whether the working-tree records prove it and the exact JSON row to add. Correction answers are deltas (`delta` counts, changed findings only); `status <deliveryId> --all` returns everything. A small correction may be reviewed as a fix round over the delta; it can never PASS: if it answers BLOCK with `action: "FULL_REVIEW"`, run `continue` again on the same staged tree for the full review. Evidence blockers carry `evidenceCauses` counts in status/plan. `close <deliveryId>` abandons a stuck delivery so a fresh commit can start; it never authorizes a commit.',
    '- Give the commit room to finish: start it in the tool\'s background mode, or with a timeout above the review\'s per-stage deadline (20 minutes by default). The verdict is the commit\'s own output.',
    '- If the commit call is killed or returns no output, never guess PASS or BLOCK and never use `--no-verify`. The review may still be running or already finished: read the matching record in `~/.omp/review-kit-runs/` (`state`, `verdict`, `reasons`, `reportPath`) and open the report.',
    '- Check `status [deliveryId]` and wait with `follow <runId> [--timeout <seconds>]`. Resume incomplete work only after the owner has exited; matching finished stages can be reused.',
    '- Evidence is tiered: `external-provider` observations come only from the base revision (HEAD); `internal-test` and `deployment-execution` may be staged together with the code when the staged manifest and records sha256/scope match. A staged owner waiver is never accepted. On `EVIDENCE_REQUIRED`, `EVIDENCE_STAGED` or `evidence not proven`, measure, update the records and the manifest `sha256`, commit evidence to base for external-provider (or any mixture you prefer) before a merge commit, then continue the original delivery by ID.',
    '- Test coverage blocks per changed behavior, not per file: every new branch, boundary, default, and error path reachable from a caller needs a focused test that fails if the behavior is reverted (enumerate deleted/empty/binary/second-run inputs too, and test through the public wiring, not only a helper). A blocking coverage gap names the required edge and mutation tests in the report.',
    '- An infrastructure BLOCK is a provider/model failure, not a finding: the `review: stage ... failed` lines name the error, the attempted models and the fallback chain — quote them, resolve the cause and resume incomplete work; never kill the host process or pass `--no-verify`. A `review: journal replay` line means the verdict came from the journal without running models.',
    '- Read `result <runId>`. Use `dispute <deliveryId> <findingId> --evidence <file|->` with observation, counterfact and evidence [{path,line,quote}]; keep the receipt, continue and check the verifier answer. ESCALATE stops automatic retries.',
    '- Never bypass review with `--no-verify`. Inspect all blockers, not just the primary class. Do not retry an unchanged substantive BLOCK hoping for PASS.',
  ];
  if (skill) lines.push('- Full procedure: the `using-reviewer-kit` skill.');
  return lines.join('\n');
}
