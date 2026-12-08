# File changes

Status: DRAFT

## Runtime

- `scripts/run-review.mjs`: pre-model `EVIDENCE_REQUIRED` gate; `--evidence init`; the changed-path and scope report.
- `src/native/evidence/manifest.mjs`: distinct `missing`, `waived`, `valid` and `failed` states; the waiver parser; the scope coverage check.
- `src/native/native-review.mjs`: the mandatory policy; the pre-model refusal; the waiver pass-through.
- `src/native/verdict.mjs`: the evidence/waiver reasons and the report section.
- `src/domain/review-journal.mjs`: the waiver identity in the review key.
- `templates/githooks/pre-commit`: no format change; the launcher carries the gate.

## Tests

- `tests/evidence-manifest.test.mjs`: missing, waiver, valid, broken, scope, unreadable, unborn HEAD.
- `tests/evidence-verdict.test.mjs`: reasons, report, staged evidence.
- `tests/native-review-evidence.test.mjs`: mandatory refusal, waiver, journal, stage accounting.
- New real-hook cases: no-manifest refusal before the model; docs-only refusal; waiver acceptance; bootstrap flow.
- Exact-pair and second-case regressions remain.

## Documentation

- `README.md`: the mandatory gate, the `EVIDENCE_REQUIRED` flow, the bootstrap and the waiver.
- `CHANGELOG.md`: release 0.39.2.
- `.claude/skills/release-and-deliver/SKILL.md`: the evidence bootstrap step.
