# Design

Status: DRAFT

## Current behavior

`loadBaseEvidence` returns null when the manifest is absent, the changed paths are outside the manifest scope, or the repository has no HEAD. `native-review` sets `evidenceRequired` only when `baseEvidence` is non-null, so a repository without evidence silently skips the evidence stage.

## Target behavior (variant A)

- The evidence policy is mandatory for every change.
- `loadBaseEvidence` returns distinct states: `missing` (no manifest at HEAD), `waived` (owner-approved waiver inside the manifest), `valid` (manifest and records), `failed` (`not_proven` reasons), and `not-applicable` only for an unborn HEAD.
- A `missing` or `failed` state refuses before any model call with `EVIDENCE_REQUIRED`; the message names the paths, the required files, the schema, the sha256 rule and the bootstrap commands.
- A `waived` state allows the review without the evidence stage; the report records the waiver; the journal key includes it.
- A `valid` state runs the evidence stage as in 0.39.0; conflicts and not_proven block.
- A manifest whose scope does not cover every changed path is `missing` with the uncovered paths named.

## Implementation points

- `src/native/evidence/manifest.mjs`: `loadBaseEvidence` states; the waiver parser; the scope check.
- `scripts/run-review.mjs` and the hook: the pre-model gate and the `EVIDENCE_REQUIRED` UX; the `--evidence init` template.
- `src/native/native-review.mjs`: the mandatory policy; the pre-model refusal; the waiver pass-through.
- `src/native/verdict.mjs`: the reasons; the report; the journal key.
- `src/domain/review-journal.mjs`: the evidence identity already present; extend it with the waiver identity.
- Tests: the no-manifest, docs-only, waiver, valid, broken, staged, scope, exact-pair and second-case fixtures; the 12-repository migration report.

## Rollout

Release 0.39.2, then migrate the 12 registered repositories: each gets a valid manifest or an owner waiver. A repository without either is blocked by the gate and listed in the migration report. The release notes describe the `EVIDENCE_REQUIRED` flow and the waiver schema.
