# Mandatory evidence gate

Status: APPROVED — owner decision 2026-12-08, variant A.

## Problem

The evidence gate added in 0.39.0 is opt-in. A base revision without `evidence/manifest.json` makes `loadBaseEvidence` return null, the evidence stage is skipped, and a commit can pass without any measured evidence. The gate cannot distinguish a repository that never adopted evidence from a deliberate bypass.

## Decision

The gate becomes mandatory for every change, documentation included (variant A). The review refuses before any model call with `EVIDENCE_REQUIRED` when the base revision has neither a valid evidence manifest nor an owner-approved waiver inside `evidence/manifest.json`. The calling agent is forced through the UX to create and commit the evidence in a base commit, then repeat the commit.

## Scope

- `scripts/run-review.mjs` and the pre-commit hook: the pre-model gate and its UX.
- `src/native/evidence/manifest.mjs`: distinct missing, waived, valid and failed states.
- `src/native/native-review.mjs`, `src/native/verdict.mjs`, `src/domain/review-journal.mjs`: required policy, reasons, report, journal key, stage accounting.
- Tests: no manifest, owner waiver, valid manifest, broken manifest, staged evidence/waiver, docs-only change, scope miss, exact pair, second live case.
- Release 0.39.2 and migration of the 12 registered repositories.

## Sources

- `src/native/evidence/manifest.mjs`, `src/native/native-review.mjs`, `src/native/verdict.mjs`, `src/domain/review-journal.mjs`.
- `tests/evidence-manifest.test.mjs`, `tests/evidence-verdict.test.mjs`, `tests/native-review-evidence.test.mjs`.
- Exact pair 10/10 on tokenplan PR #291 line 178; second live case 1/1 on the retry attempt count.
- Owner decisions in this session: variant A; missing manifest blocks before the model; waiver lives inside `evidence/manifest.json`.
