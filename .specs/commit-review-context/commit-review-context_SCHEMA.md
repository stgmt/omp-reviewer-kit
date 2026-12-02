# Commit review context — Data contract

## SCHEMA-1 — Request and response
The local request binds worktree identity, HEAD, staged tree and the current context contract. The stored scope names the base tree, the effective staged tree, changed paths and exclusions. Responses are bounded UTF-8 JSON with `delivery` and `intent`: either `known` with sourced `requirement` or `prohibition` checks, or `unknown` with a reason. `focus` and `unknowns` are optional. The program validates both digests before taking the stored response into review, and checks current identity before approving.
