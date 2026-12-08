# Mandatory evidence gate

Status: DRAFT

## TASK-1 — TASK-1 Evidence states and mandatory policy

- **Status:** planned
- **Requirements:** FR-1, FR-2
- **Coverage scope:** evidence-mandatory
- **Done When:** Change loadBaseEvidence to distinct missing, waived, valid and failed states; add the mandatory policy to native-review; cover the states with unit tests.

## TASK-2 — TASK-2 Pre-model EVIDENCE_REQUIRED gate and UX

- **Status:** planned
- **Requirements:** FR-3
- **Coverage scope:** pre-model-ux
- **Done When:** Refuse before any model with EVIDENCE_REQUIRED; print the changed paths, required files, schema, sha256 rule and bootstrap commands; cover the no-manifest and docs-only refusals with real-hook tests.
