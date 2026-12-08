# Non-functional requirements

Status: DRAFT

## NFR-FAILCLOSED-1 — No model without evidence

A missing manifest and a missing waiver produce no model call, no review and no PASS. The exit code is non-zero.

## NFR-DETERMINISM-1 — Platform-identical decision

The pre-model decision is deterministic and identical on Windows and Linux, including line endings and path separators.

## NFR-COST-1 — No token spend on a missing manifest

A missing manifest costs no model tokens; the refusal happens in the launcher or hook before Bun and before any provider request.

## NFR-UX-1 — Machine-readable recovery

The `EVIDENCE_REQUIRED` message is stable and machine-readable: the exact files, schema, sha256 rule, base-commit rule and the commands to create, commit and retry.

## NFR-PLATFORM-1 — Platform-independent evidence rules

The waiver and manifest validation is line-ending and path-separator independent; the same bytes produce the same decision on both platforms.

## NFR-MIGRATION-1 — Explicit reversible migration

The migration of the 12 registered repositories is explicit and reversible; no user data is deleted; a repository can be moved from waiver to manifest without losing history.
