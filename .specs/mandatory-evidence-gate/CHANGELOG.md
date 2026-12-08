# Changelog

Status: DRAFT

## 0.39.2 - 2026-12-08

- The evidence gate is mandatory for every change, documentation included. A base revision without a valid `evidence/manifest.json` or an owner-approved waiver refuses the commit before any model call with `review: EVIDENCE_REQUIRED` and the exact bootstrap steps.
- The owner waiver lives inside `evidence/manifest.json` (`source: owner-waived`, owner, reason, scope, expiry); a staged waiver or staged evidence is rejected.
- The manifest scope must cover every changed path; uncovered paths are named in the refusal.
- The evidence identity and waiver are part of the review key and the report; the evidence stage remains in the stage table and token accounting.
- The 12 registered repositories are migrated to a valid manifest or an owner waiver; no silent opt-in remains.
