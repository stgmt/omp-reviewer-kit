# Commit review context — Functional requirements

## FR-1 — Conditional admission
Only reviewable staged changes without a valid matching attachment stop with CONTEXT_REQUIRED, before Bun or models. A preattached valid response starts normal review immediately.

## FR-2 — Recover the actual Git change
Persist a local request identifying the effective staged tree, base and worktree. Submit an answer by request ID and retry the same commit, including a partial commit whose temporary index was rolled back.

## FR-3 — Reject stale approval reuse
A changed staged tree, base, or worktree must not read the previous attachment. A changed answer invalidates verdict reuse. A change during review must prevent printing a stale PASS.

## FR-4 — Treat task assertions as leads
The caller records sourced task decisions or gives an explicit unknown reason. Context cannot narrow the reviewed change, replace the verdict or certify a requirement without independent snapshot evidence.
