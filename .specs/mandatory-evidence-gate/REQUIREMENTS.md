# Requirements

Status: DRAFT

## Functional

- FR-1 Mandatory gate: a base revision without a valid evidence manifest and without an owner-approved waiver must refuse the commit before any model call.
- FR-2 Every change: the policy applies to every changed path, including documentation and specs-only changes.
- FR-3 Pre-model refusal: the refusal prints `EVIDENCE_REQUIRED` with the changed paths, the required files, the schema, the sha256 rule and the exact recovery commands; no model is started.
- FR-4 Base-only trust: the manifest and records are read from the base revision; staged evidence and staged waivers are rejected.
- FR-5 Valid evidence: a valid manifest runs the evidence stage; conflict or not_proven blocks with stable E ids.
- FR-6 Owner waiver: an owner-approved waiver inside `evidence/manifest.json` (`source: owner-waived`, waiver owner, reason, scope, expiry) allows the review to proceed without the evidence stage; the report records the waiver.
- FR-7 Scope: a manifest whose scope does not cover every changed path does not satisfy the mandatory gate; the refusal names the uncovered paths.
- FR-8 Bootstrap UX: `--evidence init` writes a template manifest and records placeholder; the calling agent fills the measured records, commits only the evidence into a base commit, then repeats the commit.
- FR-9 Report and journal: the evidence result or waiver appears in the report and the run record; the journal key includes the evidence identity; the evidence stage appears in the stage table and token accounting.
- FR-10 Consumer migration: the 12 registered repositories receive either a valid manifest or an owner waiver before the mandatory release; no silent opt-in.

## Non-functional

- NFR-FAIL-CLOSED-1: no manifest and no waiver means no model call, no review, no PASS.
- NFR-DETERMINISM-1: the pre-model decision is deterministic and identical on Windows and Linux.
- NFR-COST-1: a missing manifest costs no model tokens.
- NFR-UX-1: the `EVIDENCE_REQUIRED` message is stable, machine-readable and contains the exact commands.
- NFR-PLATFORM-1: the waiver/manifest rules are line-ending and path-separator independent.
- NFR-MIGRATION-1: the migration of the 12 repositories is explicit and reversible; no user data is deleted.
