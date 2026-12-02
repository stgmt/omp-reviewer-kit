# Commit review context — Verification

## FIXTURE-1 — Proactive Git entry
Refs: AC-1.1
`tests/e2e-native-hook.test.mjs` installs the hook in a disposable Git repository and attaches before the first Git commit. Deliberately unavailable Bun distinguishes entry into normal runtime discovery from the earlier context stop.

## FIXTURE-2 — Partial Git recovery
Refs: AC-2.1
The same test file runs a real `git commit --only` with another path already staged. It recovers the request after Git rolls back its temporary index, checks the exact diff, attaches by ID, and retries. A changed selected file creates a different request. An isolated `git commit -a` probe also confirmed recovery after rollback.

## FIXTURE-3 — Stale reuse and unproven evidence
Refs: AC-3.1, AC-4.1
`tests/native-context-review.test.mjs` uses real Git with deterministic stage results. Changing only the answer misses the journal. Replacing the attachment on a journal hit, advancing HEAD, or changing the effective index during final audit I/O each refuses approval without a passing report or run record. Frozen regular text can support an advisory conclusion; unsupported prose, an unstaged file or line, generated review inputs, a link, a binary blob and an empty file cannot. A direct launcher run from a subdirectory checks a relative alternate index before and after the launcher handoff; the default index has a different staged change. These tests are not model-backed acceptance evidence.

## FIXTURE-4 — Both completed Git flows with deterministic review evidence
Refs: AC-1.1, AC-2.1
On real Git with the installed hook, proactive and requested attachments both advanced HEAD and printed PASS from the native host. The stored review was generated with deterministic stage results and reused through the production journal; no model verdict is claimed. The separate live-model attempt hit its enclosing execution deadline; its first run recorded no verdict and HEAD remained at the seed commit.

## FIXTURE-5 — Launcher recovery and malformed advice
Refs: AC-1.1, AC-2.1, AC-4.1
`tests/e2e-native-hook.test.mjs` follows the hint from a real commit in a source checkout while the installed-plugin path points to an older runner that cannot answer the request. The printed runner recovers the exact diff, accepts the answer and reaches normal Bun discovery on retry. `tests/staged-scope.test.mjs` distinguishes a genuinely unborn branch from corrupt or dangling history. `tests/review-runtime-real-resolution.test.mjs` uses the pinned OMP validator to confirm that malformed task observations leave valid code-review evidence usable while invalid code-review decisions are still rejected. These checks do not call a model.
