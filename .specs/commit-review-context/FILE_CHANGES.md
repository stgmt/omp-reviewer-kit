# Commit review context — Evidence surfaces

- `scripts/run-review.mjs`: conditional entry, request recovery and attachment commands.
- `src/infra/git-index-identity.mjs` and `src/native/snapshot.mjs`: immutable Git scope.
- `src/application/commit-context.mjs`: request and response matching.
- `src/native/native-host.mjs`, `src/native/review-telemetry.mjs`, and the atomic file writer: publish the passing report and run record only after terminal admission.
- `src/native/native-review.mjs`, `src/native/stage-tasks.mjs`, and `agents/review-finding-verifier.md`: journal reuse and advisory task evidence.
- `tests/e2e-native-hook.test.mjs`: actual Git and installed hook; optional model-backed completion of both flows.
- `tests/native-context-review.test.mjs`: change of intent and rejection of stale approval.
