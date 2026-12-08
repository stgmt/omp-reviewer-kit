# Fixtures

Status: DRAFT

- No-manifest repository: base revision without `evidence/`, staged code or documentation change. Expected: `review: EVIDENCE_REQUIRED`, no model, exit non-zero.
- Valid-manifest repository: the exact pair forecast 800 -> provider actual 0 -> next identical request 3584; staged test asserting next forecast 0. Expected: evidence stage `conflict`, `evidence contradicted: E1`.
- Second case: retry record says four attempts and status 503; staged test asserts three. Expected: evidence stage `conflict`, `evidence contradicted: E1`.
- Waiver manifest: `evidence/manifest.json` with `source: owner-waived`, waiver owner, reason, scope, expiry; base commit. Expected: review proceeds without the evidence stage; report records the waiver.
- Broken manifest: malformed JSON, foreign schema, hash mismatch, missing records, empty records. Expected: `not_proven` with the exact reason.
- Staged evidence/waiver: `evidence/manifest.json` or `evidence/records.md` staged. Expected: staged-evidence block; a staged waiver cannot enable the review.
- Scope miss: manifest scope does not cover a changed path. Expected: `EVIDENCE_REQUIRED` naming the uncovered path.
- Bootstrap: `--evidence init` template, measured records, base commit, repeat the original commit. Expected: valid evidence and a changed journal key.
- 12-repository migration report: each repository has a valid manifest or an owner waiver; a repository without either is reported blocked.
