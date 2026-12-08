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

## TASK-3 — TASK-3 Owner waiver inside the manifest

- **Status:** planned
- **Requirements:** FR-6
- **Coverage scope:** evidence-waiver
- **Done When:** Add the waiver schema and parser (source owner-waived, owner, reason, scope, expiry); accept a base-committed waiver; reject a staged waiver; cover valid, expired and staged cases.

## TASK-4 — TASK-4 Evidence scope coverage

- **Status:** planned
- **Requirements:** FR-7
- **Coverage scope:** evidence-scope
- **Done When:** Require the manifest scope to cover every changed path; name uncovered paths in the refusal; cover the scope-miss case.

## TASK-5 — TASK-5 Verdict, report and journal

- **Status:** planned
- **Requirements:** FR-9
- **Coverage scope:** verdict-journal
- **Done When:** Carry the evidence or waiver into the verdict reasons and the report; extend the journal key; keep the evidence stage in the stage table and token accounting; cover the journal difference and report section.

## TASK-6 — TASK-6 Evidence init bootstrap

- **Status:** planned
- **Requirements:** FR-8
- **Coverage scope:** ux-bootstrap
- **Done When:** Implement --evidence init with the manifest/records template; document the base-commit bootstrap; cover the template and the re-commit flow.

## TASK-7 — TASK-7 Exact-pair and second-case regression

- **Status:** planned
- **Requirements:** FR-5
- **Coverage scope:** evidence-valid
- **Done When:** Keep the exact-pair 10/10 and the second live case; add the mandatory-gate cases to the evidence tests; run the full suite and mutation gate.

## TASK-8 — TASK-8 Consumer migration and release 0.39.2

- **Status:** planned
- **Requirements:** FR-10
- **Coverage scope:** migration-release
- **Done When:** Migrate the 12 registered repositories to a valid manifest or an owner waiver; report blocked repositories; cut release 0.39.2 with the mandatory gate; install and heal.

## TASK-9 — TASK-9 Base-only evidence trust

- **Status:** planned
- **Requirements:** FR-4
- **Coverage scope:** evidence-trust
- **Done When:** Enforce that evidence/manifest.json and records are read only from the base revision; reject staged evidence and staged waivers; cover the staged and base-only cases.
