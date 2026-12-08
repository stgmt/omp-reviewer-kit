# Acceptance criteria

Status: DRAFT

## AC-1.1 — No manifest blocks before the model

Given a repository whose base revision has no `evidence/manifest.json` and no waiver, when a caller commits a code or documentation change, then the hook refuses with `review: EVIDENCE_REQUIRED` and exits non-zero without starting a model.

## AC-2.1 — Documentation is included

Given the same repository, when the only staged change is a documentation or specification file, then the hook refuses with `EVIDENCE_REQUIRED` (variant A).

## AC-5.1 — Valid manifest runs the evidence stage

Given a base revision with a valid manifest and records, when a caller commits a conflicting test, then the evidence stage runs and the review blocks with `evidence contradicted: E1` and the exact pair in the report.

## AC-6.1 — Owner waiver allows the review

Given a base revision with an owner-approved waiver inside `evidence/manifest.json`, when a caller commits a code or documentation change, then the review proceeds without the evidence stage and the report records the waiver and its scope.

## AC-4.1 — Staged evidence and waiver are rejected

Given a staged `evidence/manifest.json`, `evidence/records.md` or waiver mutation, when a caller commits, then the review blocks with the staged-evidence reason and a staged waiver cannot enable the review.

## AC-7.1 — Scope must cover every changed path

Given a valid manifest whose scope does not cover a changed path, when a caller commits that path, then the hook refuses with `EVIDENCE_REQUIRED` naming the uncovered paths.

## AC-8.1 — Bootstrap flow

Given no evidence, when the calling agent runs `--evidence init`, fills measured records, commits only the evidence into a base commit and repeats the original commit, then the review proceeds with the valid evidence and the journal key changes.

## AC-5.2 — Broken evidence blocks

Given a malformed manifest, a foreign schema, a hash mismatch or missing records in the base revision, when a caller commits, then the review blocks as `not_proven` with the exact reason.

## AC-9.1 — Journal and stage accounting

Given two base evidence sets and one tree, when the review runs, then the journal key differs and the evidence stage appears in the stage table and token accounting.

## AC-10.1 — Consumer migration

Given the 12 registered repositories, when the mandatory release is delivered, then each repository has a valid manifest or an owner waiver; a repository without either is reported as blocked, not silently skipped.
