# Handoff: three review-gate defects blocking omp-spec-kit releases

**From:** omp-spec-kit delivery (releases 4.1.0–4.1.4, worktree `E:\repos\omp-spec-kit-bpmn-int`)
**To:** omp-reviewer-kit maintainer/agent
**Date:** 2026-12-18
**Installed plugin here:** `omp-reviewer-kit@0.43.0` (`~/.omp/plugins/node_modules/omp-reviewer-kit`)
**Source repo:** this repository, `main` @ `ebb00fe`, package `0.48.0`

Each defect was hit in real deliveries. All three forced owner-authorized `--no-verify` bypasses. Draft fixes for defects 1 and 3 already exist **uncommitted in this working tree** (see "Existing draft fixes" at the end) — please extract them carefully; the tree also contains unrelated in-progress changes in the same files.

---

## Bug 1 — Duplicate finding ID keeps BLOCK after a won dispute (ESCALATE dead end)

**Repro (delivery `D-be5a967e31a64f51928fa7457cac0317`, evidence-only commit in omp-spec-kit):**

1. Round 1: BLOCK with finding `F-0dc648e6b0749071e1fa8f64` (evidence rows claim tests absent from HEAD).
2. Dispute it with citations from the frozen tree → receipt `O-c270e2cd27e4d1bef3514318` **overturned**; report says `REVIEW_RESULT=PASS` and "the claimed false certification is overturned".
3. Host verdict is still `BLOCK [OBJECTION_UPHELD: prior finding still present: F-9358a8ba7eed39ea8ce5561c]` — round 2 minted a `missed_previous_round` **clone** of the same finding under a new ID, and the host treats the clone as still-present by ID, without checking that its essence was overturned.
4. Round 3: `action: ESCALATE`, `next: null` — terminal. `continue` just replays the verdict; a fresh `commit` is refused because the delivery is still open (OPEN_DELIVERY); there is no way out except bypassing the hook.

**Expected:** when an objection overturns a finding, clones/duplicates of the same essence (same rule + path + line + normalized problem) are settled too. ESCALATE must not be terminal when every remaining finding is disputed/overturned.

**Acceptance test:** dispute → overturned on finding A while a clone B (different ID, same essence) exists in the next round → verdict PASS (or at minimum not BLOCK on B), history shows both as fixed/settled.

## Bug 2 — `close` command missing in the installed runner (stuck deliveries cannot be abandoned)

**Repro:**

```
node .omp/review-kit/run-review.mjs close D-be5a967e31a64f51928fa7457cac0317
→ {"state":"REFUSED","reason":"INVALID_COMMAND","next":"commit ... | continue | status | ..."}
```

The skill documentation (`using-reviewer-kit`) promises `close <deliveryId>` to abandon a stuck delivery. Source at 0.48.0 already implements it (`scripts/review-application.mjs` author commands; `src/application/author-delivery.mjs`, since commit `32818fa`, tags v0.47.0/v0.48.0) — but the installed copy here is **0.43.0**, which has no `close` at all, so stuck deliveries (Bug 1) are truly unrecoverable without bypass.

**Expected:** `close` works in the installed plugin: CLOSED idempotent; COMMITTED refused (`DELIVERY_COMMITTED`); RUNNING → BUSY (then `status` settles it to INTERRUPTED/NEEDS_FIX, then close succeeds). Delivery task: ship ≥0.48 (with the Bug 1/3 fixes → presumably 0.49) to installed profiles and verify `close` on a deliberately stuck delivery.

## Bug 3 — Evidence-first flow flags disclosed following-change rows as fabrications

**Repro (evidence-only commit in omp-spec-kit):**

1. Stage ONLY `evidence/manifest.json` + `evidence/records.md`. The records add a section with PASS rows for tests that land in the **immediately following code commit** (the documented evidence-first flow), plus an explicit disclosure in the same file: *"Measured test source snapshot (following code change). The evidence-only base commit cannot contain the changed test file … so the exact source … is reproduced here; it lands in the immediately following code commit"* — followed by the exact test source.
2. `node .omp/review-kit/run-review.mjs commit --context <ctx> -m "evidence: …"`
3. **Actual:** BLOCK [FINDINGS] content-risk: "PASS rows claim tests absent from HEAD/Covers … the evidence is unverifiable and misleading". The disclosure and reproduced source in the same frozen snapshot are ignored.
4. Disputing with citations overturns it on substance, but Bug 1 then keeps the delivery blocked anyway.

**Expected:** in an evidence-bootstrap review (the change adds only evidence), rows covered by an in-file following-change disclosure with reproduced source are **not** raised as Covers/HEAD findings; the rows remain available to the evidence reconciler of the next code commit. Undisclosed rows must still block (fail-closed).

**Acceptance test:** fixture evidence commit with disclosure + reproduced source passes round 1 without dispute; the same rows without disclosure still block.

---

## Existing draft fixes in this working tree (uncommitted, mixed with unrelated WIP)

Written by a subagent on 2026-12-18, targeted tests green at the time. **Warning:** `src/native/native-review.mjs` also contains pre-existing uncommitted hunks from another task — extract our changes hunk-by-hunk, do not commit the file wholesale.

| File | Change |
|---|---|
| `src/domain/review-response.mjs` | `sameFindingEssence()` matcher; settled (overturned/fixed) findings settle their clones in `compareRound` and the carry loop |
| `src/native/native-review.mjs` | filters still-present rechecks of settled essences before the OBJECTION_UPHELD loop (mixed with foreign hunks — careful) |
| `src/native/evidence/manifest.mjs` | `disclosedFollowingSnapshot()` helper (disclosure + PASS row + reproduced source/path; fail-closed otherwise) |
| `src/native/assignment.mjs` | assignment note telling stages that disclosed rows are not HEAD claims |
| `src/native/native-review.mjs` | deterministic suppression of matching verifier findings in bootstrap reviews, noted in `notChecked` |
| `tests/review-response.test.mjs`, `tests/native-round.test.mjs` | clone-of-disputed-finding unit + integration tests (incl. negative control without overturn) |
| `tests/evidence-manifest.test.mjs`, `tests/native-review-evidence.test.mjs` | disclosure helper unit tests (positive + negatives); integration: with disclosure PASS, without disclosure still BLOCK |

Full suite at draft time: 1753 pass, 2 fail — both mutation-selector staleness ("deciding test file changed since calibration"), not logic failures. Per AGENTS.md, recalibrate selectors only on a frozen diff (`node scripts/preflight --require-frozen --recalibrate` / `run-mutation-tests.mjs --calibrate-stale`) before release.

## Acceptance criteria for closing this handoff

1. Bug 1: a delivery with an overturned finding + clone reaches PASS without bypass; regression test in the suite.
2. Bug 2: installed plugin ≥0.49 ships `close`; demonstrated on a stuck delivery in a scratch repo.
3. Bug 3: disclosed-snapshot evidence fixture passes round 1; undisclosed fixture still blocks.
4. No changes to run/delivery record formats (draft fixes need none — settled is computed from objections+answers, disclosure is in-memory per round); if you change formats, document migration and keep old records readable.
5. Mutation selectors recalibrated on the frozen release diff; full suite green.
