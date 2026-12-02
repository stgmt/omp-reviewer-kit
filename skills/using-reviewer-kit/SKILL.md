---
name: using-reviewer-kit
description: How the omp-reviewer-kit commit review runs and how to read it. Use before running `git commit` in a repository whose pre-commit hook runs the review, and whenever a commit call is killed, times out, or returns no output.
---

# Using omp-reviewer-kit

## The review is the commit

`git commit` runs the review inside the pre-commit hook, on the staged diff. There is no separate
review step in the normal flow: the hook either lets the commit through (`review: PASS`) or refuses
it (`review: BLOCK (<reasons>)`). Do not pre-run a review as a substitute for the commit — the commit
is the trigger, and its output is the verdict.

After staging, optionally prepare the task context with `node .omp/review-kit/run-review.mjs --context request`.
In the reviewer-kit source repository, use `node scripts/run-review.mjs` instead of the vendored runner.
Attach concise JSON using `--context submit <id> <file-or->`. Name the source of each known requirement
or prohibition; when no agreement is accessible, set `intent.status` to `unknown` and explain why.
Context is not approval. The hook still runs normal review.

`review: CONTEXT_REQUIRED` means the review did not start. Run the printed `--context show <id>`
command to recover the request; add `--diff` for the frozen diff (important for partial commits).
Attach the response and repeat the same commit. Do not retry an unanswered request in a loop.

The review is model work. Every stage has a wall-clock deadline (20 minutes by default,
`OMP_REVIEW_KIT_STAGE_TIMEOUT_MS` overrides it) and there is no total cap, so one review can take
several stage deadlines. A tool timeout shorter than the review kills the call and takes the hook's
output with it.

## Run the commit so the review can finish

- Start `git commit` in the tool's background mode (Claude Code: `run_in_background: true`; OMP: an
  async job), or give the command a timeout above the review's per-stage deadline.
- Wait for the completion notice, then read the output. A PASS means the commit continues; a BLOCK
  means it was refused.

## When the call is killed or returns nothing

Silence is not a verdict. Treat a killed, timed-out or output-less commit as "unknown", never as
PASS and never as "the hook hung" without evidence.
If an unanswered context request is possible, run `--context show` first; this stop has no review report.

1. The review may still be running, or it may have finished before the kill. The durable record
   answers which: the newest file in `~/.omp/review-kit-runs/` carries `state` (`running`, `passed`,
   `blocked`, `failed`, `skipped`, `refused`), `verdict`, `reasons`, `reportPath`, and the stages.
   In OMP, `/reviewer-kit:status` prints the same liveness line.
2. Open the report named by `reportPath` when the state is terminal. Reports live outside the
   repository in `~/Documents/omp-reviewer-kit/<repository>/`.
3. If there is no finished verdict, commit again with the same staged bytes. Finished stages are
   stored under the review key — repository identity, index tree, diff hash, kit version, agents
   digest, configuration fingerprint — so the retry continues from the first unfinished stage
   instead of paying for the whole review again. A changed index is a different review.
4. Quote what the record and the report say. If there is no verdict, say so and show the state
   instead of inventing an outcome.

## Reading a BLOCK

- `reviewer verdict BLOCK` — a stage confirmed a finding. Fix it.
- `reviewer verdict BLOCK without stage confirmation` — the report named findings no stage
  confirmed. The host settles that contradiction itself with a second verifier pass; a block that
  survives means the claims stayed unproven, so treat it as unresolved, not as a defect of the
  change.
- `... stage did not finish within <duration> and was stopped` — the review stalled; the change was
  not judged. Commit again; never report a stall as a finding.

Never pass `--no-verify` to get past a finding. The single exception is a procedural BLOCK with zero
findings (for example, the review host itself failed): the bypass covers that one commit and the
reason is recorded in the commit message.

Run records are pruned automatically (newest 200, 30 days) and never contain the report text, a
prompt, a file body or a finding's text — only the verdict, its reasons and the counts.
