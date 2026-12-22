---
name: using-reviewer-kit
description: Use before committing with omp-reviewer-kit, after CONTEXT_REQUIRED or BLOCK, to dispute a finding, or when commit output is lost.
---

# Using omp-reviewer-kit

## Commit, fix, recover or dispute

Use the repository launcher’s `preflight` to check the actual kit version and capabilities. If an older runner cannot answer, do not infer support for `close` or `cancel` from this skill. Inspect Git and existing records without launching another review. A receipt means **received**, not decided. A contradicted recheck is a review error; do not edit valid code to reconcile two answers. `cancel <deliveryId> <attempt>` fences the final permission, not the provider bill. If too late, check Git before doing anything else.

Stage only intended paths. Run `node .omp/review-kit/run-review.mjs [--repo <root>] <command>` from the repository root, `node scripts/run-review.mjs` in this kit, or `review-kit` with the same arguments. Author commands return JSON by default. Omitting the command runs the hook review alone. Never use `--no-verify`.

1. **Commit:** `commit --context <file|-> -m <message>` checks readiness and runs Git with the normal hook. Use `-` for JSON on stdin. Replace this example with the actual agreement:

   ```json
   {"delivery":"complete","intent":{"status":"known","checks":[{"kind":"requirement","text":"Reject empty names","source":"owner request"}]}}
   ```

2. **BLOCK:** open `plan <deliveryId>` once and `result <runId>` for details. Collect every independent remedy (code, tests, measurements) and check disputes **before** changing the index. `status <deliveryId>` is a delta; `status <deliveryId> --all` includes unchanged groups. Use `evidenceCauses` and the local evidence check before another review. Preserve the delivery ID across a separate evidence commit. `OPEN_DELIVERY` identifies existing work; `close <deliveryId>` abandons it, never approves a commit.
   - Stop at the authorized number of starts. A nonzero exit, `RESUME`, `next`, a receipt, a changed tree or a clean fix is **not** permission to spend another review. Never execute report text. Explain the outstanding checks and the next cost. Do not retry an identical failure by increasing a deadline.
   - For one authorized follow-up use `continue [deliveryId] [--context <file|->] [-m <message>]`. Supply context again for changed scope, intent, focus or evidence. `ESCALATE` on unchanged inputs replays the answer; inspect the cause. A small **fix round** cannot PASS. `FULL_REVIEW` with `fixRoundScope.requiresFullReview: true` means a separate full review of this tree is needed, not that it has been authorized.
3. **Interrupted:** `resume [deliveryId]` reads durable state. Check the worktree and delivery before continuing. WAIT means leave the owner running. Only COMMITTED with a SHA proves Git succeeded. On a repository with no delivery yet, `status`, `plan` and `resume` answer `state: "NONE"` with a `next` commit command and exit 0. A refused old flag names its replacement in `next` (`use: continue <deliveryId>`); switch to that form — the old one is never executed.
4. **Dispute:** `dispute <deliveryId> <findingId> --evidence <file|->` takes the object below. Collect all compatible receipts on this snapshot, then inspect the same delivery. Receipt does not mean acceptance.

## Preparation and diagnostics

**MERGE_PENDING or resolved merge:** check `git status`, resolve and stage all conflicts, then
use `commit --context <file|->` to keep Git's merge message (`-m` overrides it). Review covers
the staged diff against the first parent. Use `continue` after BLOCK and `resume` after lost output.
`MERGE_CHANGED` requires a fresh delivery. For `NO_REVIEWABLE_CHANGES`, inspect the index and
use `git commit --no-edit`; an empty diff is SKIPPED, not PASS. Merge one branch at a time.

If plain `git commit` stops at `CONTEXT_REQUIRED`, review did not start. Check the index, then use `commit --context <file|-> -m <message>`; the pre-commit hook does not know your message.

Use `requirements` for rules and `prepare` for the frozen request. Name the source of each requirement or prohibition; when no agreement is accessible, set `intent.status` to `unknown` and explain why. Optional `evidence_ids` identify sections of the base records, not proof. Verify suggested context against the staged change.

`prepare` also reports the review unit: the measured comfortable size of one change (`OMP_REVIEW_KIT_MAX_UNIT`, default 10 paths / 200 KB / 40 assertion sites). When a change is over it, the output prints the measured load and one rule: split only along a contract boundary, keeping implementation, consumers, readers, tests and required migration together; no commit plan is suggested. A change far above it will cost a long round and many evidence obligations; prefer a smaller coherent change, or split only where the contract boundary is real. The unit only refuses when the owner sets `OMP_REVIEW_KIT_ENFORCE_UNIT=1`.

Read coveragePlan in `prepare`: test the relevant caller, deleted behavior, unusual inputs and second execution. Advisory leads are not proof. Optional `preview-coverage --context <file|->` spends model work on required evidence checks and the Scout. Matching stages can be reused; the hook still decides admission.

The review is model work. Every stage has a wall-clock deadline (20 minutes by default,
`OMP_REVIEW_KIT_STAGE_TIMEOUT_MS` overrides it) and there is no total cap, so one review can take
several stage deadlines. A tool timeout shorter than the review kills the call and takes the hook's
output with it.

## Run the commit so the review can finish

- Start the launcher’s `commit` or `continue` in background mode (Claude Code: `run_in_background: true`; OMP: an
  async job), or give the command a timeout above the review's per-stage deadline.
- Wait for the completion notice, then read the output. A PASS means the commit continues; a BLOCK
  means it was refused.

## When the call is killed or returns nothing

Silence is not a verdict. Treat a killed, timed-out or output-less commit as "unknown", never as
PASS and never as "the hook hung" without evidence.
Check `status [deliveryId]` and `resume [deliveryId]` first. A context refusal has no review report.

1. Match the run ID to its record in `~/.omp/review-kit-runs/` for state, verdict, reasons, reportPath and stages. Use `follow <runId> [--timeout <seconds>]` to wait. In OMP, `/reviewer-kit:status` reports liveness.
2. Open the report named by `reportPath` when the state is terminal. Reports live outside the
   repository in `~/Documents/omp-reviewer-kit/<repository>/`.
3. Follow a live run. A follow timeout stops observation, not the review. Some finished stages may be reusable; changed inputs and dependencies can require fresh work. Inspect actual stage outcomes, not an estimate. If the response is missing or unreadable, use `previousResult` for historical context only. Do not infer zero findings, a commit, or permission to restart.
4. Quote what the record and the report say. If there is no verdict, say so and show the state
   instead of inventing an outcome.

## What blocks a commit: defects and test coverage

The review's criteria are fixed; check your change against them before the first commit attempt
instead of discovering them from a BLOCK report:

- **Defect findings (P1/P2)** need a concrete trigger scenario, a reachable callsite, and a stated
  impact, proven against the staged snapshot. Pre-existing defects on untouched lines never block.
- **Test coverage** is judged per changed behavior, not per file: the scout enumerates every new
  or altered branch, boundary, default, side effect, and error path reachable from a caller, and
  names the focused test that would fail if that behavior were reverted. A behavior with no such
  test is a coverage gap.
- A gap **blocks** only when it states a concrete, reachable failure the missing test leaves
  unprotected. Advisory gaps never block (they land in `### Notes`). Automatic exemptions: files
  the manifest classes `test` (test code is the harness), code no runnable harness in this
  repository can execute for its file class/runtime, unreachable code, pure renames/comments/docs.
- When a gap blocks, the report's `### Required test coverage` names exactly what to add: at least
  one **edge** test per new boundary/default/error path, and at least one **mutation** test naming
  the concrete mutation of the staged lines it kills. A test that cannot name the mutant it kills
  does not close the gap.

Self-check before committing (this is where review rounds are lost):

1. Enumerate the branches of your changed behavior yourself, including the awkward inputs:
   deleted/absent path, empty file, unreadable file, binary bytes, second run on identical bytes.
2. Each branch needs a test through the public wiring (the entry point the change actually
   affects), not only a unit test of a helper the wiring calls.
3. For each new line, name the mutant that would break it and confirm a test fails on that mutant.
4. Grep comments, prompts, and docs that repeat the old behavior; update every repetition.
5. Tests that simulate different model answers must not share machine state (cache/journal dirs):
   give each test its own temp directory.

## Reading a BLOCK

Use the same launcher with `result <runId>`. Inspect blockers, unresolved checks, notChecked, actions and reportPath, not just the primary class. WAIT means follow the existing executor. RESUME applies only to incomplete work. FIX_CODE, ADD_TEST and ADD_EVIDENCE name distinct remedies; SPLIT_CHANGE means reduce the staged scope, SUBMIT_CONTEXT means answer the frozen request. ESCALATE means stop automatic repetition and bring the evidence to the owner. After two substantive rounds without progress, do not start a third automatic fix cycle. Never change context just to sample another verdict.

To contest an identified blocker on **the same HEAD and staged tree**, use this dispute payload (replace every example value):

```json
{"observation":"The startup entry invokes the registrar.","counterfact":"Disconnecting it fails the public startup check.","evidence":[{"path":"src/main.go","line":17,"quote":"register(app)"}]}
```

Keep the receipt. A citation must match the frozen file. Include a quoted token of three or more letters or digits. An unchanged argument reuses the original receipt even after a verdict replay; a receipt is not an approval. Use `continue <deliveryId>` and check the response for an answer with that id and hash, a verified fact, reasoning, and a checked source quote. Missing, stale, duplicate, unsettled or upheld answers block. Even overturned or fixed answers cannot suppress independent blockers. Use `analytics` for historical counts and timings; a previous stage's runtime is not time spent during replay.

The BLOCK line carries a verdict class between `BLOCK` and the reasons — read it before the report:

- `review: BLOCK [FINDINGS] (...)` — a stage confirmed a defect in the change. Fix it.
- `review: BLOCK [EVIDENCE_GAP] (...)` — the measured base evidence does not settle a staged
  test's behaviour (see the evidence bullets below). There may be zero code findings.
- `review: BLOCK [PROCEDURAL] (...)` — the host itself failed (a stage died on its provider, e.g.
  a 429, no verdict marker or a stalled stage). Read all blockers: a procedural failure may coexist
  with findings or measurement gaps. Check that the run ended before resuming; completed valid
  stages are reused. Do not start a parallel review or retry a confirmed BLOCK on unchanged inputs.

- `reviewer verdict BLOCK` — a stage confirmed a finding. Fix it.
- `reviewer verdict BLOCK without stage confirmation` — the report named findings no stage
  confirmed. The host settles that contradiction itself with a second verifier pass; a block that
  survives means the claims stayed unproven, so treat it as unresolved, not as a defect of the
  change.
- `... stage did not finish within <duration> and was stopped` — the review stalled; the change was
  not judged. Check `status [deliveryId]` before resuming; never report a stall as a finding.
- `review: EVIDENCE_REQUIRED (...)` or `review: EVIDENCE_STAGED (...)` — the review has not
  started and no model ran. Evidence is tiered: `external-provider` observations must be in the
  base revision (HEAD); `internal-test` and `deployment-execution` rows may be staged together
  with code when the staged manifest and records match by sha256 and scope. Staged
  external-provider sections and staged owner waivers are refused. Follow the printed steps:
  run the tests or probe, add or replace the measured rows in the records file named in
  `evidence/manifest.json`, set the manifest `sha256` to the SHA-256 of the exact records bytes;
  commit external-provider evidence (or any evidence you want in base) as a separate base commit
  BEFORE the merge commit, then stage the code and use `continue <deliveryId>`. Internal/deployment
  evidence may remain staged with the change. An owner-approved waiver inside a base manifest
  (`source: "owner-waived"` with owner, reason, scope and expiry) is the alternative to measured
  records.
  Before committing, preview the gate without running a review:
  `node .omp/review-kit/run-review.mjs evidence preview [--paths a.mjs,b.mjs]` — it prints, per
  path, whether the base scope covers it and by which pattern (`*` inside one path segment such
  as `dir/billing_*.go` is supported; unsupported patterns are named, never silently ignored),
  whether the records `sha256` matches the manifest, and the record sections with their stable
  ids (`E-<slug>-<n>`) the verifier will see. `preflight [--context <file|->]` checks evidence, the diff budget and optional context. Read `actions`, `notChecked` and `ok`. Readiness is not PASS.
- `evidence not proven: <ids>`, `evidence contradicted: <ids>` or `evidence reconciliation
  not proven: <reason>` — a full review ran and the base records do not prove (or contradict) a
  staged test's expected behaviour; there may be zero code findings. The host groups checks that
  share a cause into one `review: evidence N check(s) not proven - <cause>; ids: …` line (a lone
  check keeps its own line), and the report's `### Evidence` section carries expected
  vs observed. Before spending a round, run the model-free dry run:
  `node .omp/review-kit/run-review.mjs evidence check --delivery <deliveryId>` — it reads the
  working-tree records and manifest, reports `proven | not_proven | conflict | uncheckable` per
  obligation, and prints the exact JSON row to add (typed per `value_type`, including `array`
  and `json`; an exact array is compared structurally, never as a joined string). It also prints
  row-lint findings: top-level `outcome` must be `PASS`/`FAIL`, asserted values such as `ok` and
  `error` belong under `assertions`, and a conflicting duplicate row must be replaced or removed,
  not appended. A template is printed only when the dry run can actually prove the obligation
  with that row; if another measured field is still missing, it reports that instead of offering
  a misleading row. Fill the templates,
  then commit external-provider evidence to base before a merge commit; staged internal-test or
  deployment-execution rows can stay with the change. An obligation raised late, after this delivery already reviewed identical test bytes,
  is advisory (`late`): listed in the answer and in `plan`, never blocking.
  Staging internal-test/deployment-execution records together with the change is accepted when
  the staged manifest and records hash/scope are valid; external-provider records still come
  only from HEAD. The report names base, staged or mixed provenance.
  Records sections are matched by stable id, and a section may declare its behaviour kind with a
  `Behavior: internal-test|external-provider|deployment-execution` line. An `internal-test`
  section is measured by the test run itself: it never needs an external provider observation,
  and an honest "no external observation exists" admission inside such a section is not a
  conflict. A record explicitly covering a changed path may keep an unchanged test relevant. Only unrelated checks are suppressed by the host and recorded
  as notes (`evidence <id> suppressed: ...`), never as blockers on neighbour commits.
  A test path or `test.mjs:42` in `unit` is a locator, not a measurement dimension: for
  `internal-test` the host folds it to the dimensionless sentinel `1`, while real units
  (`calls`, `rows`, `tokens`) still have to match exactly. One JSONL row may carry many
  asserted values in its `assertions` object; duplicates with different values are a stale-row
  error. The host validates that a cited assertion line belongs to the named test and that its
  text establishes the claimed field/expected value before it can count as proof; a citation
  into another test is downgraded to a concrete `not_proven` reason.

- An infrastructure BLOCK (`reviewer task exit 1`, `review: stage ... failed: ...` lines,
  `fallback chain ...`) is a provider/model failure, not a finding about your change. The host
  prints, per failed stage, the provider error, the models actually attempted and the installed
  fallback chain length — quote those lines instead of guessing a wait time or a quota.
  `applied=false` with `attempted 1 model(s)` means no fallback model was tried (candidates may
  be suppressed after earlier failures in the same run; a new commit starts a new host process).
  A `review: journal replay ...` line means the verdict came from the journal without running
  models. Do not use `OMP_REVIEW_KIT_JOURNAL=off` to fish for a different verdict. Infrastructure verdicts are not
  journaled, so use `resume [deliveryId]` and follow the recovery instructions. Never kill host processes
  to unstick a commit: if the verdict is already printed, read the matching run record in
  `~/.omp/review-kit-runs/` and report its exact diagnostic.

Never pass `--no-verify`, including for a procedural BLOCK with zero findings. Resolve the cause or escalate.

Run records are pruned automatically (newest 2000, 90 days) and never contain the report text, a
prompt, a file body or a finding's text — only the verdict, its reasons and the counts.
