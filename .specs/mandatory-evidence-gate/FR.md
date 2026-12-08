# Functional requirements

Status: DRAFT

## FR-1 — Mandatory gate

A base revision without a valid `evidence/manifest.json` and without an owner-approved waiver inside that manifest must refuse the commit before any model call.

## FR-2 — Every change

Every changed path, including documentation and specs-only changes, is subject to the mandatory gate.

## FR-3 — Pre-model refusal

The refusal prints `review: EVIDENCE_REQUIRED` with the changed paths, the required manifest and records, the `review-evidence@1` schema, the sha256 rule, the base-commit rule and the exact recovery commands. The model must not start.

## FR-4 — Base-only trust

The manifest and records are read from the base revision (`HEAD`). Staged evidence and a staged waiver are rejected; the base bytes are the only trust anchor.

## FR-5 — Valid evidence

A valid manifest runs the evidence stage. A conflict or a not_proven result blocks the review and the reason names the stable E ids and the uncovered test line.

## FR-6 — Owner waiver

An owner-approved waiver inside `evidence/manifest.json` allows the review to proceed without the evidence stage. The waiver names the owner, the reason, the scope and the expiry; the report records the waiver and the journal key includes it. The waiver is valid only from the base revision.

## FR-7 — Scope

A manifest must cover every changed path. An uncovered path is a refusal that names the uncovered paths; it is not silently treated as no evidence.

## FR-8 — Bootstrap UX

`--evidence init` writes a template manifest and a records placeholder into the repository. The calling agent fills measured records, commits only the evidence into a base commit, and repeats the original commit. The template is not a trust anchor until it is committed and measured.

## FR-9 — Report and journal

The evidence result or waiver appears in the report and the run record. The journal key includes the evidence identity. The evidence stage appears in the stage table and token accounting.

## FR-10 — Consumer migration

The 12 registered repositories receive a valid manifest or an owner waiver before the mandatory release; no repository is left in a silent opt-in state.
