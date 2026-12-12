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

The BLOCK line carries a verdict class between `BLOCK` and the reasons — read it before the report:

- `review: BLOCK [FINDINGS] (...)` — a stage confirmed a defect in the change. Fix it.
- `review: BLOCK [EVIDENCE_GAP] (...)` — the measured base evidence does not settle a staged
  test's behaviour (see the evidence bullets below). There may be zero code findings.
- `review: BLOCK [PROCEDURAL] (...)` — the host itself failed (a stage died on its provider, e.g.
  a 429, or no verdict marker was produced, or a stage stalled). The change was not judged:
  commit the same staged bytes again — completed stages are reused, so the retry resumes instead
  of starting over, and no `--no-verify` bypass is needed to retry.

- `reviewer verdict BLOCK` — a stage confirmed a finding. Fix it.
- `reviewer verdict BLOCK without stage confirmation` — the report named findings no stage
  confirmed. The host settles that contradiction itself with a second verifier pass; a block that
  survives means the claims stayed unproven, so treat it as unresolved, not as a defect of the
  change.
- `... stage did not finish within <duration> and was stopped` — the review stalled; the change was
  not judged. Commit again; never report a stall as a finding.
- `review: EVIDENCE_REQUIRED (...)` or `review: EVIDENCE_STAGED (...)` — the review has not
  started and no model ran. Evidence is read only from the base revision (HEAD), never from the
  change being committed, so a manifest or records file staged together with code certifies
  nothing. Follow the printed steps: run the tests or probe, append the measured rows to the
  records file named in `evidence/manifest.json`, set the manifest `sha256` to the SHA-256 of
  the exact records bytes, commit ONLY `evidence/manifest.json` and the records file as a
  separate base commit, then repeat the original commit. For a merge commit, land that evidence
  commit on the current branch BEFORE the merge commit, then redo the merge/commit. An
  owner-approved waiver inside a base manifest (`source: "owner-waived"` with owner, reason,
  scope and expiry) is the alternative to measured records.
  Before committing, preview the gate without running a review:
  `node .omp/review-kit/run-review.mjs --evidence preview [--paths a.mjs,b.mjs]` — it prints, per
  path, whether the base scope covers it and by which pattern (`*` inside one path segment such
  as `dir/billing_*.go` is supported; unsupported patterns are named, never silently ignored),
  whether the records `sha256` matches the manifest, and the record sections with their stable
  ids (`E-<slug>-<n>`) the verifier will see.
- `evidence not proven: <ids>`, `evidence contradicted: <ids>` or `evidence reconciliation
  not proven: <reason>` — a full review ran and the base records do not prove (or contradict) a
  staged test's expected behaviour; there may be zero code findings. The host prints up to
  twelve `review: evidence <id> ...` lines (test path and line, and why; any further checks
  are counted in one more line), and the report's `### Evidence` section carries expected
  vs observed. The fix is the same
  evidence-first sequence as above: measure, update the records and the manifest `sha256`,
  commit only the evidence files first (before a merge commit), then repeat the original commit.
  Staging the updated records together with the change cannot work — the review reads HEAD.
  Records sections are matched by stable id, and a section may declare its behaviour kind with a
  `Behavior: internal-test|external-provider|deployment-execution` line. An `internal-test`
  section is measured by the test run itself: it never needs an external provider observation,
  and an honest "no external observation exists" admission inside such a section is not a
  conflict. Checks about tests that are not in this diff are suppressed by the host and recorded
  as notes (`evidence <id> suppressed: ...`), never as blockers on neighbour commits.

- An infrastructure BLOCK (`reviewer task exit 1`, `review: stage ... failed: ...` lines,
  `fallback chain ...`) is a provider/model failure, not a finding about your change. The host
  prints, per failed stage, the provider error, the models actually attempted and the installed
  fallback chain length — quote those lines instead of guessing a wait time or a quota.
  `applied=false` with `attempted 1 model(s)` means no fallback model was tried (candidates may
  be suppressed after earlier failures in the same run; a new commit starts a new host process).
  A `review: journal replay ...` line means the verdict came from the journal without running
  models; `OMP_REVIEW_KIT_JOURNAL=off` forces fresh stages. Infrastructure verdicts are not
  journaled, so a plain recommit resumes from the first failed stage. Never kill host processes
  to unstick a commit: if the verdict is already printed, read the newest run record in
  `~/.omp/review-kit-runs/` and report its exact diagnostic.

Never pass `--no-verify` to get past a finding. The single exception is a procedural BLOCK with zero
findings (for example, the review host itself failed): the bypass covers that one commit and the
reason is recorded in the commit message.

Run records are pruned automatically (newest 200, 30 days) and never contain the report text, a
prompt, a file body or a finding's text — only the verdict, its reasons and the counts.
