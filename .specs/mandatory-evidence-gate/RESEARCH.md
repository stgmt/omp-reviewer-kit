# Research

Status: DRAFT

## Existing evidence gate

0.39.0 added the base-revision evidence manifest, the adversarial `review-evidence-reconciler` stage, the `E*` checks, the journaled stage, the staged-evidence block and the citation validation. The gate is opt-in: `loadBaseEvidence` returns null when the manifest is absent or the changed paths are outside its scope, and `native-review` sets `evidenceRequired` only for a non-null evidence set.

## Verification so far

- Exact pair on tokenplan PR #291 line 178: forecast 800 -> provider actual 0 -> next identical request 3584; 10/10 evidence-stage runs marked the conflict; the real hook blocked with `evidence contradicted: E1`.
- Second live case: retry record says four attempts and status 503; staged test asserts three; the evidence stage completed in 30 s, one conflict check; the full hook blocked with `evidence contradicted: E1`.
- Evidence tests: 29/29; the journal key includes the evidence identity; an unreadable repository is `not_proven`; a missing manifest is absent; an `ok` status cannot hide a conflict; not_proven ids are named; staged evidence and invalid citations block.

## Owner decisions

- 2026-12-08: variant A, mandatory for every change, documentation included.
- A missing manifest must block before the model with `EVIDENCE_REQUIRED` and exact recovery steps.
- The owner waiver lives inside `evidence/manifest.json`, not in a separate file; a staged waiver is rejected.

## Gap

There is no mandatory policy, no pre-model refusal, no waiver schema and no consumer migration. This specification defines them.
