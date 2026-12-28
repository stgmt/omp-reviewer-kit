# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.52.1] - 2026-12-28
### Changed
- Reviewers now scope single-language AST searches to a file or recursive glob. Cross-language checks use text search across the assigned scope and follow `.feature` scenarios to their step definitions, even when the scenario omits the code identifier.

## [0.52.0] - 2026-12-27
### Added
- **Structural search for reviewers.** The six native review roles and four OMP audit agents can use `ast_grep` alongside `grep` and `read`. The plugin scopes the setting to its own sessions across repositories. An AST pattern can miss other call forms, so reviewers still check references before declaring code unused.

### Changed
- **Review startup.** An internal review of an active staged snapshot skips checking other repositories for outdated hooks. Regular sessions still repair installations and guard commits.
- **Review context.** The native review can display the root instructions as `./AGENTS.md` in the system prompt while the task retains its absolute snapshot directory. This keeps more of the prefix stable between checks with identical rules. Stage assignments carry compact JSON with the same fields and values.

### Fixed
- **OMP delivery cannot move the plugin backwards.** `scripts/deliver.mjs` installed the OMP plugin with `omp plugin upgrade`, which reads the marketplace entry; that entry points at a checkout and can lag the release, so a delivery after a fresh install downgraded `omp-reviewer-kit` from 0.51.0 to 0.50.0. Delivery now runs `omp plugin install github:stgmt/omp-reviewer-kit --force` and still verifies the installed version; the release skill records that `omp plugin upgrade` must never be used for this kit.

## [0.51.0] - 2026-12-22
### Changed
- **Review unit reports measured load only.** A change over the review unit now prints the measured size and one contract-boundary rule (`SPLIT_GUIDANCE`) instead of a list of chunks grouped by path and file class. Advisory `prepare`/`preflight` output no longer carries `unit.suggestion`; `unitSuggestion` is the measured line plus the rule when over, and `splitAdvice.guidance` uses the same constant. With `OMP_REVIEW_KIT_ENFORCE_UNIT=1`, the `review-unit-too-large` refusal keeps `actions: ["SPLIT_CHANGE"]` but no longer returns `split`. Hard-budget refusals keep `budget.suggestion`; their text now labels coarse groups as estimates and closes with the same rule. Internal `suggestSplitByLoad` and its test-only `maxExecutableBytes` cap are removed. Consumers reading `unit.suggestion` or a unit refusal's `split` must stop relying on them.

## [0.50.0] - 2026-12-20

- Preserve distinct findings on one line. Apply an overturned decision to an identical claim only when the snapshot and receipt match; recheck conflicts.
- Identify quoted test definitions in evidence-only changes and compare promised source with the following code change. Keep independent findings and missing measurements visible.
- Separate missing tests, evidence, incomplete review and code defects. Stop repeated stage timeouts on equivalent work and show unaccepted rechecks.
- Bind merge review to both parents. Record review progress and retry eligibility without deleting damaged journals or dangling entries.
- Require a full review after a clean fix round. Support protected launch allowances in trusted integrations, not as a global CLI spending cap.

## [0.49.0] - 2026-12-18
### Fixed
- **Overturned findings settle their clones.** A dispute won against a finding now settles later-round clones of the same defect (same rule, path, line and normalized problem text), so a withdrawn finding cannot hold the delivery at ESCALATE. Regression tests in review-response.test.mjs and native-round.test.mjs.
- **Disclosed following-change evidence snapshots are respected.** An evidence-only commit whose records disclose that PASS rows measure tests landing in the next code commit (with the source reproduced) is no longer blocked as a false claim about HEAD; the rows remain available to the next commit's reconciler. Undisclosed rows still fail closed. Tests in evidence-manifest.test.mjs and native-review-evidence.test.mjs.
- **Release that ships the close command.** Source 0.47.0/0.48.0 already implemented abandoning stuck deliveries; the installed 0.43.0 copy lacked it. Release 0.49.0 packages that command together with these fixes.

## [0.48.0] - 2026-12-15
### Added
- **Codex delivery target.** `node scripts/deliver.mjs` now also updates the Codex Git marketplace plugin: it adds the marketplace when absent, runs `codex plugin marketplace upgrade omp-reviewer-kit` (which refreshes the snapshot and force-reinstalls the plugin at the new version), installs the plugin when missing, verifies the installed version, and switches `auto_update = true` on in the marketplace's `[marketplaces.omp-reviewer-kit]` config section so Codex refreshes it on its own thereafter. A missing Codex is skipped; a broken one fails delivery instead of being reported as skipped. User-facing install is two commands (`codex plugin marketplace add stgmt/omp-reviewer-kit`, `codex plugin add omp-reviewer-kit@omp-reviewer-kit`) plus the documented `auto_update` line.
- **Antigravity global skills.** Delivery syncs the five review protocol skills (`using-reviewer-kit`, `multi-stage-review`, `reality-first-review`, `range-audit`, `slop`) into Antigravity's documented global skills directory (`~/.gemini/config/skills`, read by both the App and the CLI) and verifies each copy by hash; stale files from a previous copy do not survive. No Antigravity plugin or host hook is required: the agent commits in the terminal like any other, the repository git hook remains the hard gate, and review statuses come back through the commit.

## [0.47.0] - 2026-12-15
### Fixed
- **Evidence unit sentinel.** The kit prescribes unit `"1"` for dimensionless assertions (reconciler prompt and dry-run templates), but rows commonly carry a real unit locator such as `tests/a.test.mjs:131`; the matcher and the measurement-index bucket both required exact unit equality, so a correct row could never prove its check (incident: delivery `D-34873fc…` in omp-spec-kit, 0 of 85 evidence obligations proven by the dry run). Unit `"1"` on either side is now a wildcard at both layers; two different real units still must match. The reconciler prompt now says to copy the row's unit when the row carries one. A measured JSON `null` also resolves a string check expecting `"null"` (the check schema has no null type).
- **Carried evidence obligations are rechecked deterministically.** When a linked round's evidence stage does not re-answer a carried obligation, the host now rebuilds the check from the stored identity and settles it with the gate's own matcher against the base rows (`reconcileAcrossSections`, also used by `evidence check`), instead of emitting a synthetic `no exact recheck` gap. The assertion site must still exist in the snapshot; a measured different value surfaces as a conflict, and a missing row stays an honest `no matching measurement` gap.

### Added
- **`close <deliveryId>`** abandons a stuck delivery (explicit ID required): the record becomes `CLOSED`, `status`/`plan`/`resume` answer that state, `dispute` refuses with `DELIVERY_CLOSED`, closing twice is idempotent, and a fresh commit on the identical staged tree starts a new delivery instead of replaying the closed one. `OPEN_DELIVERY` now names the choice (`continue or close <deliveryId>`). Closing never authorizes a commit; a fresh delivery still passes the full gate.
- **Evidence causes.** `status`/`plan` group evidence blockers by cause (`evidenceCauses`: `no-recheck`, `no-section-match`, `no-matching-row`, `measured-differs`) so a wall of blockers reads as a count per reason, not eighty paragraphs.

## [0.46.0] - 2026-12-15
### Added
- **Fix rounds.** When a delivery is blocked and the staged tree differs from the last reviewed tree, `continue` (linked correction) may run a fix round over the difference only: the delta diff, changed paths, profile and lanes are read from `git diff <last reviewed tree> <staged tree>`. Eligibility is deliberately narrow — delta of at most 8 paths and 300 KB, all delta paths inside the staged change, no `evidence/` path, no test change while evidence is active, no open evidence blockers and no unresolved procedural causes in the previous answer; anything else runs the normal full round, and `OMP_REVIEW_KIT_FIX_ROUND=off` disables fix rounds entirely.
- A fix round can only BLOCK. A clean fix round answers `BLOCK` with `verdictClass: "PROCEDURAL"`, `fixRoundScope: { mode: "fix", paths, bytes, requiresFullReview: true }` and `action: "FULL_REVIEW"`; the next `continue` on the same staged tree links to that answer and runs the full review, which is the only place a PASS can come from. The synthesis prompt is told that a fix round can never PASS, and a host override guarantees it even if the synthesis nevertheless writes `REVIEW_RESULT=PASS` (the stored report marker is rewritten to BLOCK). A fix round never re-evaluates the evidence stage: open evidence obligations send the delivery to the full round.
- Author results expose `fixRound` when a round reviewed a delta, and `status`/`plan` show `action: "FULL_REVIEW"` with `next: "continue <deliveryId>"` for a clean fix round.

### Changed
- `continue` after a clean fix round no longer replays the fix answer: the delivery continues into the full review of the same tree, with the fix answer as its linked predecessor.

## [0.45.0] - 2026-12-14
### Fixed
- `status`, `plan` and `resume` on a repository with no delivery are an empty state (`state: "NONE"` with `next: "commit …"` and exit 0) instead of `REFUSED / NO_DELIVERY` with exit 1. An explicit unknown delivery ID answers `NO_SUCH_DELIVERY` (dispute: `NO_DELIVERY`) instead of a raw ENOENT.
- A retired flag invocation now names the verb command that replaces it (`next: "use: continue D-…"`, with `migratedFrom`) instead of only `INVALID_COMMAND`; the old form is still refused, never executed. Covers `--commit`, `--context submit/show/request/validate/init`, `--resume`, `--delivery-status`, `--result`, `--dispute`, `--prepare`, `--requirements`, `--preflight`, `--evidence`, `--analytics`, `--follow`, `--preview-coverage`.
- The maintainability stage no longer treats test files as duplication support: `tests/**` sites are excluded before grouping (`ground: test-class`), while a mixed group keeps its test site as contract evidence for the centralization exemption. Previously the file classifier marked every JS test as executable, so test-only groups were delivered and confirmed.

## [0.44.0] - 2026-12-14
### Added
- `evidence check --delivery <id>|--run <runId> [--records <path>]`: a model-free dry run of the evidence gate. It reads the working-tree manifest and records, hashes the records exactly as the gate hashes the base blob, runs the same matcher over the record index, and prints per obligation `proven | conflict | not_proven | uncheckable` plus a ready JSONL row template (internal-test, external-provider and deployment-execution shapes, typed per `value_type`). Seconds instead of the 5–10 minutes a model round costs, so an author can verify rows before spending one. An answer that predates the measurement identity says so instead of reporting a false green.
- `plan [deliveryId]`: one ordered checklist built from the last answer — fix code, add tests, add evidence rows (with the local verify command), then late advisories. Presentation only: every item is a blocker the host already decided.
- Evidence blockers now carry a machine-readable `measurement` (`recordId`, `scenario`, `field`, `unit`, `valueType`, `testName`, `behavior`), so a template or a local dry run is exact instead of inferred from prose.
- Review unit (`OMP_REVIEW_KIT_MAX_UNIT`, default `10/200/40` paths/KB/assertion sites): the measured comfortable size of one review. `prepare`/`preflight` report `unit` with a load-aware split suggestion grouped by intent and packed by paths and bytes; the host prints it once. Advisory by default; `OMP_REVIEW_KIT_ENFORCE_UNIT=1` makes it refuse like the diff budget, with `review-unit-too-large` and the same split.
- Late obligations: an evidence obligation the model raises *after* the same delivery already reviewed identical test bytes is advisory — listed in the response (`late`), in `plan`, and in the report notes, but never counted as a blocker and never reopening accepted work. Changed test bytes, an unreadable previous tree or a known obligation keep it blocking.

### Changed
- `status`, `resume` and `continue` report a delta by default: `delta.new`, `delta.introducedByFix`, `delta.stillPresent`, `delta.fixed`, `delta.notRechecked`, `delta.late`; `findings` lists only what changed since the previous round, `unchangedGroups` counts the rest, and `status <id> --all` returns the full list. An unchanged blocker is never dropped, only not repeated.
- `next` on ESCALATE is a real instruction again (`change the staged tree or dispute <id>, then continue <deliveryId>`) instead of `null`, matching the 0.43.2 unfreeze.
- Evidence notes on stderr group obligations that share a reason into one line with their ids and count, so a 60-check refusal reads as a few causes instead of a wall; stage failures and infrastructure diagnostics stay verbatim.

## [0.43.2] - 2026-12-14
### Fixed
- An escalated delivery (`stopAutomatic` after two rounds without progress, action ESCALATE) no longer freezes forever: `continue` replays the verdict only while the staged tree is unchanged and no dispute receipt is new. A changed staged tree or a fresh dispute earns a new review round, whose own response recomputes progress. Before, `continue` returned the frozen verdict regardless of staged fixes while `commit` was refused by the still-open delivery — a deadlock a real session hit with both its code and evidence deliveries escalated.
- Evidence section matching no longer punishes declarations: a `Behavior:` line alone no longer makes a section "structured" and disables legacy prose matching (only observation rows do); a section's `test_path` is bound only by a whole-line `Test: <path>` declaration, so a prose bullet like `- test:unit checkpoint …` cannot capture the token `unit` and reject every check in the section; literal dotted keys inside `assertions` (`{"pushing.value.phase": …}`) resolve like the nested path, with the existing anti-compete rule preserved when both spellings disagree.
- Evidence refusals name their cause: missing base section (with its id), a check lacking scenario/field/unit, an unknown declared behavior kind, a section Behavior mismatch, a section bound to another test path, and a Behavior-declared section carrying no observation rows each produce their own reason instead of one generic `missing or incompatible …` line.

## [0.43.1] - 2026-12-13
### Fixed
- Author argument parsing accepts the Git shapes agents reach for by habit: repeated `-m`/`--message` paragraphs (joined with a blank line, as Git does), `--message` as an alias, and `--context=<value>` / `--evidence=<value>` equals forms, for `commit`, `continue` and `dispute`. A second `-m` no longer refuses a commit that Git itself would accept.
- Every author-argument refusal now names its cause (the unknown option, the duplicate `--context`, the missing value, or the missing required piece) and carries a `next` usage line in the REFUSED JSON, instead of one opaque `Invalid or duplicate commit argument` that forced the calling agent to guess and retry.

## [0.43.0] - 2026-12-13
### Added
- One stable author entry at the installed plugin's `scripts/run-review.mjs` with verbs instead of the flag grammar: `commit`, `continue`, `resume`, `status`, `follow`, `result`, `dispute`, `prepare`, `preflight`, `requirements`, `evidence init|preview`, `preview-coverage`, `analytics`. Author commands return JSON by default; no command runs the hook review. `scripts/review-runs.mjs` remains the internal diagnostics tool with its `--status/--all/--run/--analytics --json` flags.
- `continue` without an ID resumes the unique compatible open delivery. A compatible delivery is the same branch and path set whose HEAD is unchanged or linked by a verified chain of evidence-only commits (see below); ambiguity is refused with the candidate IDs instead of guessing. An unchanged snapshot refuses a second `commit` while its delivery is open. A manual `previous_run_id` in author context is refused — `continue` links the previous run itself.
- Typed evidence assertions: each evidence blocker carries a stable identity derived from the tested semantics (test, scenario, field, expected, unit, type, subject), not from the record's prose or line numbers. The response includes an assertion ledger with proofs and history, a compact summary of still-open blockers, and counts separating still-present, new and not-rechecked findings. Surviving obligations must be answered with a fresh measurement in the next round; a sibling field or a changed record cannot close them.
- Verified literal search facts are carried through a linked fix round only across a proven evidence-only commit chain; a changed search invalidates the fact, including a negative one. No stage can read the whole tree, and no verdict is reused across trees.
- Cheap pre-model checks: changed `*.inputs.json` manifests declaring the `sha256(path NUL sha256 NUL bytes LF)` algorithm are verified against the frozen tree before any model call (13 mismatches in 0.3 s on the incident snapshot; zero on the corrected one).

### Changed
- **Breaking migration:** the flag forms (`--commit`, `--continue`, `--resume`, `--status`, `--result`, `--dispute`, `--prepare`, `--requirements`, `--preflight`, `--context submit/show/...`, `--evidence ...`, `--analytics`, `--follow`, `--json` on the author entry, a positional repository) are removed, not translated. Update callers to the verbs above; the hook and the vendored stub are unchanged, so repositories need no hook rewrite. Internal diagnostics keep their flags via `scripts/review-runs.mjs`.
- `scripts/run-review.mjs` is a fixed seven-line entry point that delegates to `scripts/review-application.mjs`; process and runtime provisioning live in `src/infra/native-process.mjs`. The runner version is read from `package.json` only — no marker on the fixed entry.
- Delivery records use schema `author-delivery@2`; records of the previous schema are history and are never adopted. The 0.42.0 `using-reviewer-kit` skill is recognized by DSH delivery only by its original digest.

### Fixed
- A false PASS where a check of a sibling field (`writes2`) satisfied an earlier obligation about `writes`: surviving assertions are now coverage obligations in the evidence cache key and are enforced before the verdict.
- Open evidence assertions survive host-error rounds instead of being dropped with the missing evidence payload.
- Git object IDs are validated by one shared rule across the evidence lineage, fix-round facts and input manifests.

## [0.42.0] - 2026-12-13
### Added
- Commit staged changes with `--commit --context <file-or-> -m <message>`. Recover the delivery with `--resume`, continue tested fixes with `--commit --continue <deliveryId>`, and dispute a finding by delivery ID. The existing launcher and manual protocol remain supported. Only a verified Git update returns COMMITTED.
- Inspect delivery analytics, overlapping stage time, bounded reference searches and late findings. Diagnostics report observations, not proof of unmeasured savings. Use `release-preflight.mjs --status --json` to distinguish a pending freeze from an invalid release without running the suite or the mutation gate.

### Changed
- Schedule independent tasks in two isolated slots. Share coverage leads and revalidate literal references against changed Git objects on linked corrections. Never reuse a verdict on a different tree. Reject incomplete native Scout results even on journal reads.
- Distinguish newly added scope from a defect demonstrably missed in a prior round. Require an independently checked historical citation for the latter. Neither label clears a finding.
- Recognize unmodified copies of the 0.41.0 DSH instructions with or without a prior installation receipt; continue to refuse unknown edits.

## [0.41.0] - 2026-12-13
### Added
- Ask the installed launcher for the rules and staged coverage checklist with `--requirements --json`. Use `--prepare --json` to create a snapshot-bound request, submit the context explicitly, then run `--preflight --json`. These checks do not start a model. An optional `--preview-coverage --json` runs Scout and any required evidence stage, never a verdict.
- Read a run with `--result <runId> --json`. The host supplies stable finding IDs, closing checks, unresolved work and actions, plus a decision table before the final marker. Link corrections with task_id and previous_run_id. Challenge a finding with `--dispute <findingId> <file-or-> --json`: the verifier must answer every receipt against frozen citations. No receipt grants approval.
- Follow a live executor with `--status --json` or `--follow <runId>`. `--analytics --json` separates fresh work, partial reuse and replay. Two consecutive follow-ups without substantive progress call for escalation, not another automatic attempt.
- Deliver the five DSH skills separately from a verified, extracted release. Preview changes, back up recognized installations outside skill discovery, reject unknown edits and verify installed SHA-256 values.
### Fixed
- Enforce evidence before the change, including internal tests. Check stable IDs, scope and record hashes against HEAD. Compare typed observations only for the same behavior and measurement; a substring, a different service or an explicit absence is not a measurement. Large record sets can reuse a validated lookup index, not another tree's verdict.
- Compare maintainability candidates against the pinned base. Unrelated edits do not inherit proven unchanged debt; new consumers, changed responsibilities and unknown baselines remain reviewable. Report synchronized mirrors and every path the Scout omitted, even for an empty list.
- Resume incomplete checks, invalidate dependent stages when inputs change and replay a completed decision for identical inputs. A recovered provider error is not a failed review. Suggestions never cross an unprovable orphan-branch boundary.

## [0.40.1] - 2026-12-12
### Fixed
- The evidence cache key now includes the repository identity. Two fixture repositories committed inside the same second share a base sha, records hash and staged bytes, and the release verification on ubuntu recorded another review's reconciler answer for the missing-evidence case. Supersedes 0.40.0, whose release workflow verification failed on that collision before anything was published.
## [0.40.0] - 2026-12-12
### Added
- Evidence records are matched by stable section ids (`E-<slug>-<n>`, derived from headings when a legacy records file has none; a manifest may declare its table of contents in `sections`). The reconciler reads a deterministic `index.json` materialized from the base bytes and returns a check-to-record matrix. Sections and checks declare a behaviour kind (`internal-test`, `external-provider`, `deployment-execution`): an internal test is measured by its own run and a deployment check by its fake execution, so neither demands an external provider observation that does not exist by construction. The host suppresses checks about tests outside the staged diff and records them as notes instead of letting one records bullet poison every following commit; a negative admission in the records is never a conflict, and a blocking external gap is named in one deduped sentence per check id.
- `--evidence preview` dry-run (also `scripts/evidence-preview.mjs`): per-path scope coverage with the pattern that matched, unsupported patterns named out loud, the records sha256 against the manifest, and the record sections visible from `HEAD`. Scope matching now supports `*` inside one path segment (e.g. `gateway/model/billing_*.go`) and a whole `**` segment anywhere.
- Verdict classes on the host line and in the report header: `review: BLOCK [FINDINGS]`, `[EVIDENCE_GAP]`, or `[PROCEDURAL]` — a provider failure, a missing marker or a stall reads as procedural, never as a product defect, and the retry guidance says to recommit the same bytes (finished stages are reused). The reconciliation result is cached under `(base sha, records sha256, every changed file's staged bytes)` at `~/.omp/review-kit-evidence-cache` (`OMP_REVIEW_KIT_EVIDENCE_CACHE_DIR` overrides); `review: evidence cache hit|miss` is printed and recorded in the report. Identical repeats do not re-run the reconciler.
- A diff-budget refusal now proposes a split: changed paths grouped by directory and file class into commits that fit the path budget, printed under the refusal (`suggestSplit`/`formatSplitSuggestion`).
### Fixed
- A synthetic internal test whose records honestly state that no independent external observation exists no longer blocks unrelated commits with `evidence contradicted`/`not proven` (Tokenplan cache-forecast and catalog incidents, 2026-12-11).
- Single-star scope patterns such as `gateway/model/billing_*.go` no longer silently miss: they match within their segment, and `EVIDENCE_REQUIRED` output points at `--evidence preview` before the commit.
## [0.39.5] - 2026-12-11
### Added
- Failed stages now name themselves on stderr next to the BLOCK line: the provider error that ended the stage (summarized from its own session transcript), the models actually attempted, and the fallback chain length OMP installed; the reviewer failure line carries the same evidence for synthesis. Run records carry `providerError`, `attemptedModels` and `fallbackChainLength` per stage (additive within record schema v2), and `review-runs` prints the error and attempted models in the stage table.
### Fixed
- Infrastructure verdicts (a stage or the reviewer task failing on its provider) are no longer stored in the review journal: replaying them answered the next attempt with the same failure in milliseconds and masqueraded as a fresh review. Completed stages are still journaled one by one, so a recommit resumes from the first failed stage. A `review: journal replay ...` line now sits next to the verdict whenever a stored verdict answers, with the `OMP_REVIEW_KIT_JOURNAL=off` remedy named.
- The native host exits explicitly (short flush grace) after the verdict, report and run record are published, instead of lingering on OMP session timers with only `process.exitCode` set — a hang observed after provider-fallback sessions, which left the launcher and the calling commit waiting on a verdict that already existed.
- The caller-facing contract documents infrastructure BLOCKs: which lines to quote, what `applied=false` with one attempted model means, journal replay semantics, and never killing host processes to unstick a commit.
## [0.39.4] - 2026-12-11
### Added
- A manifest or records file staged together with any other change now refuses the commit before any model with `review: EVIDENCE_STAGED`, naming the staged evidence paths and the evidence-first sequence (measure, update the records and the manifest `sha256`, commit only the evidence files first — on the current branch before a merge commit — then repeat the original commit). The verdict still blocks staged evidence when the host is invoked directly.
### Fixed
- An evidence BLOCK now prints one `review: evidence <id> ...` line per unproven or contradicted check (up to twelve, test path and line included) and an evidence-first next step, instead of opaque check ids and the generic fix-the-findings line at zero code findings. The structured evidence result is persisted in the review journal, so a replayed verdict still names its checks.
- The caller-facing contract — the injected instructions and the `using-reviewer-kit` skill — now documents the evidence-first sequence for `EVIDENCE_REQUIRED`, `EVIDENCE_STAGED` and `evidence not proven` blocks, merge order included; the OMP status line recognises the pre-model evidence refusals.
## [0.39.3] - 2026-12-11
### Fixed
- Evidence citations may point to unchanged tests present in the frozen staged snapshot; missing and out-of-snapshot paths still block.
- Review reports distinguish a reviewer PASS from a host BLOCK by the evidence gate.

## [0.39.2] - 2026-12-08
### Added
- Mandatory evidence gate (variant A): every change, documentation included, needs a base-revision `evidence/manifest.json` with measured records, or an owner-approved waiver inside the manifest. A base revision without either refuses the commit before any model with `review: EVIDENCE_REQUIRED`, naming the changed paths, the required files, the schema, the sha256 rule and the bootstrap commands.
- `loadBaseEvidence` returns distinct states (`valid`, `missing`, `failed`, `waived`, `not-applicable` for an unborn HEAD); the manifest scope must cover every changed path, and evidence paths are rejected as staged evidence rather than counted as a scope miss.
- An owner waiver (`source: owner-waived`; owner, reason, scope, expiry) allows the review without the evidence stage and is recorded in the report.
- `--evidence init` writes the manifest/records template; a change that adds only the evidence is the bootstrap and is exempt from the gate.
- Evidence and waivers are read only from the base revision; staged evidence and staged waivers never certify a change. The base-evidence reads use the caller's pinned Git environment, so a review started from a subdirectory keeps working.

## [0.39.1] - 2026-12-08
### Fixed
- Claude Code delivery now enables the plugin after an update and treats `already enabled`/`already_in_goal_state` (including the stderr-only refusal) as success, so a release cannot leave the host disabled. The install plan ends at `claude plugin install`, which enables by default; the README and release procedure record the already-enabled result.

## [0.39.0] - 2026-12-07
### Added
- Base-revision evidence gate: the review reads `evidence/manifest.json` and its measured records from the base commit, materializes them into the staged snapshot, and runs an independent `review-evidence-reconciler` stage before the planned stages. The stage reports `status` and stable `E*` checks; a conflict, a not-proven result, an inconsistent status, or a missing check blocks the commit.
- The evidence stage is journaled and appears in the run record's stage table and token accounting; a rerun reuses it. The review key includes the base evidence hash and manifest, so a stored verdict never answers changed evidence.
- Staged evidence files are blocked: evidence is a base-revision trust anchor and must be committed in an owner-approved base commit. The host validates each evidence citation's staged test path, test line and record excerpt.
### Fixed
- A read error while loading base evidence is `not_proven` and blocks instead of silently disabling the gate; a repository without `HEAD` is treated as having no evidence, not as a read error.
- A conflict reason names the `not_proven` ids as well as the conflicts; an `ok` status cannot hide a conflict check; an empty `ok` result blocks.
- The evidence gate was proven against the tokenplan PR #291 cache-forecast case: the measured pair forecast 800 → provider actual 0 → next identical request cached 3584 is a conflict at `gateway/service/cache_history_test.go:178`. Ten of ten independent evidence-stage runs marked it; the real hook blocked with `evidence contradicted: E1`.

## [0.38.1] - 2026-12-07
### Fixed
- A `spec-docs` review with no hunter candidate no longer blocks because the verifier stage is intentionally not planned. Synthesis now receives an explicit `not planned ... not a missing stage result` note, and the reviewer contract blocks only when a **planned** stage result is missing or invalid. The verifier is still omitted for that profile, preserving the existing stage-order contract.
- A provider error is no longer labelled as the review's failure when OMP recovered: the header says `Requested model error (recovered; fallback produced the verdict)` and keeps `Reviewer provider error (review fatal; no verdict produced)` only when no verdict exists. A retried 403 can no longer be read as the review's outcome or as proof that a provider is down.
- Every BLOCK carries a `Block kind` (`finding`, `coverage`, `maintainability`, `stage-missing`, `stage-invalid`, `infrastructure`). A procedural or infrastructure block no longer reads as a product finding.
- Environment claims are validated: a provider, service or tool said to be down must carry its target, probe command with output and scope; otherwise it is recorded as `unknown` and cannot block. `scripts/probe-model.mjs` turns one selector into a JSON probe result.
- All review agents treat a tool, MCP server, provider or command error as `unknown`, never as an empty result or proof that the target is absent.

## [0.38.0] - 2026-12-02
### Added
- Commit review context: when a staged change has no valid attachment, the pre-commit hook stops before Bun and any model with `review: CONTEXT_REQUIRED <id>` and the exact recovery command. `--context request|show|submit` prepares, recovers and attaches one bounded JSON summary of the task being completed: delivery scope, sourced requirements and prohibitions, the riskiest scenario and open questions. Partial and automatic commits recover the exact frozen diff after Git rolls back its temporary index.
- The attachment is bound to the worktree, HEAD and effective staged tree. Changing only the answer misses the journal, and an attachment, HEAD or index change during the final audit I/O refuses the attempt with `CONTEXT_CHANGED`, including on journal reuse, without publishing a passing report or run record.
- The verifier's advisory task observations reach a separate `### Commit context` section: a supported or contradicted claim needs a citation to an existing line of regular text in the frozen Git tree, otherwise it reads `not proven`, and the section never changes the code-review verdict. Malformed advisory observations cannot invalidate the verifier's otherwise valid code-review evidence.
### Changed
- The launcher resolves relative Git metadata and index paths before changing directory, and prints a recovery command that runs in the current checkout, including the kit source repository when the installed plugin is older.
- A corrupt or dangling branch is a technical error instead of an unborn branch; a genuinely unborn branch keeps the empty-tree base.
- A failed retention pass no longer reports the run record as unwritten.

## [0.37.3] - 2026-12-01

### Fixed
- Every CLI entry point now uses the realpath-aware module guard: `audit-range`, `deliver`, `measure-maintainability`, `release-preflight`, `run-mutation-tests`, `sync-targets`, the native host and the Claude bridge. Reaching any of them through the installed plugin's junction no longer turns it into a silent no-op. The Claude shell carries the same guard locally because it ships without the OMP plugin's helper; the delivery-CLI test fixture now copies that helper into its isolated tree.

## [0.37.2] - 2026-12-01

### Fixed
- The installed `review-runs` command no longer exits silently when the plugin is reached through its junction: the entry guard compares real paths (`isMainModule`) instead of the argv path against `import.meta.url`, so `--status`, `--last`, `--all`, `--run` and `--follow` work from `~/.omp/plugins/node_modules/omp-reviewer-kit/scripts/`. Covered by a test that starts the CLI through a junction.

## [0.37.1] - 2026-12-01

### Fixed
- A review stopped by a signal — the caller's timeout, a shell, the operating system — is recorded as `interrupted` and its process exits 1, instead of leaving `state: running` forever and reading as a live review. Unfinished records whose runner pid is gone are reconciled to `interrupted` when the next review starts; a reconciled record reports its duration as unknown instead of the gap until reconciliation.
- A terminal record is never overwritten by a late completion or crash: a signal that wins the race keeps `interrupted` on disk, so the record cannot claim PASS while the process exits 1.
- `review-runs` reports a dead running record as `INTERRUPTED` in `--last`, `--all`, `--follow` and `--run` alike; a settled record without a verdict keeps its own state word, so a skipped review reads SKIPPED.
- The review launcher spawns the native host asynchronously and forwards `SIGINT`/`SIGTERM`/`SIGHUP` (`SIGBREAK` on Windows) to it, so a killed launcher no longer leaves a detached Bun review running with no caller. A host that ends by signal is still a failed review, never a pass. On Windows a forwarded termination may end the host without running its handler; that run is reconciled by the next review, which is why the record exists on disk.

## [0.37.0] - 2026-11-30

### Added
- An agent working in a repository whose hook is active now receives the review contract in its own context: OMP appends it to the system prompt of each request, and the Claude Code SessionStart hook emits it as `additionalContext` even when the repository is healthy. It says that the review runs inside `git commit`, so the commit is started in the background (or with a timeout above the review's per-stage deadline); that a killed or output-less call is "unknown" and is answered from the durable run record in `~/.omp/review-kit-runs/`, never guessed; that a retry resumes from the first unfinished stage; and that a finding is never bypassed with `--no-verify`.
- The consumer skill `using-reviewer-kit` carries the full procedure: the commit-triggered flow, timing, the run record and report paths, what each BLOCK reason means, and how a retry resumes.
- A finished review ends with `review: next` lines: the commit continues on a PASS, or the confirmed findings are fixed and the commit retried on a BLOCK, plus the stall-versus-finding rule. A skipped or refused diff returns before any stage and prints no such line.

## [0.36.1] - 2026-11-26

### Added
- The correctness lane now owns a sixth anti-parasitic form: a compatibility surface with no live consumer — a version table, a supported-version list, a second reader or writer for an old record shape, or a wait for a legacy event. A writer that labels the new shape with an old version is a `P1` contract defect; a compatibility branch whose old format has no producer in the snapshot and no named external consumer is `P2`. Compatibility that is live in the field stays out of the gate, and the verifier applies the same standard in its own terms.
- A deterministic version census runs before the native task and reaches the hunter in the assignment: which `family/vN` literals the changed code produces, consumes and lists, which of them no producer in the snapshot writes (`deadVersions`, `deadBranches`), and which the change only reads while an unchanged module still writes them (`unproducedVersions`). A constant imported from another changed module is resolved across the changed set. The census never blocks: only the hunter and the verifier decide what a dead surface means. `OMP_REVIEW_KIT_COMPAT` selects `off`/`advisory` (default `advisory`).
- The producer/consumer reconciliation now reads Python through the standard-library `ast` with the same pairing and argument-grounding rules as JavaScript, and pairs a writer with a reader in another changed module only when the reader's module imports the writer by name from the writer's module. A Python probe child calls the pair on the staged snapshot; `contract@1` pairs carry `language` and `crossModule`.

### Changed
- The review journal key includes the census policy, so a stored verdict for one census configuration is not reused for another.

### Fixed
- A repository that already has a pre-commit hook manager can now be reviewed. The kit used to treat any foreign `core.hooksPath` (or any real hook in git's default hooks directory) as a conflict, so setup refused and every commit there went unreviewed. It now keeps the manager's directory and inserts a marked `EXIT` trap into the `pre-commit` file git runs: the review runs after that hook and the host's exit code is preserved. Incidentally, a block appended after husky's generated shim would never have run at all: the shim sources `h`, and `h` exits. This covers husky v9 (`.husky/_`), simple-git-hooks and lefthook (both generate into `.git/hooks`), and an untracked hand-written hook; the host's bytes are never rewritten. A regenerated hook is reported as stale and restored by the guard on the next commit. A hooks directory outside the checkout (a linked worktree's shared directory, a submodule's, a global one) is a stated conflict: a block there would start no runner in the other checkouts. A chained install writes no dead safety-net shim, and a shim whose `.githooks/pre-commit` is gone is reported as `dead` and repaired, not counted as a review. A hook that replaces the shell with `exec` (pre-commit's generated hook) or installs its own shell trap, a hook for another interpreter or a file that is not UTF-8 text, a tracked hook, a symlink or a hooks directory outside the checkout, and an edited block stay `conflict`.

## [0.36.0] - 2026-11-16

### Added
- Every delivered maintainability group carries a deterministic `preVerdict`, and the artifact counts them under `preVerdicts`: `pass-through` (every occurrence forwards the set — MR-08's `forwarding_only`, decided by code with no model turn), `staged-declarations` (this change itself declares the same set twice), `in-file-repetition`, and `cross-file-clump`. The assignment quotes the split.

### Changed
- The maintainability stage answers every group in **one batched pass** instead of one reasoning round per group, and reads only the sites the table does not settle (at most two per group). Nothing is skipped: every candidate still gets a decision, its evidence and its ground. The stage's request count no longer grows one-per-group, which is where most of its wall time went. The pass-through groups are rejected by code, so the model no longer re-litigates chains that MR-08 says cannot carry a cost.

## [0.35.0] - 2026-11-16

### Changed
- The maintainability stage no longer hands the model every maximal parameter group. A group reaches the stage only when the deterministic cost signal finds a repetition in this repository: at least two of its occurrences are declarations and it carries at least three parameters. On the two recorded runs that motivated this, 200 delivered groups became 39 and 119 became 13, while the model had rejected every one of those groups; the stage was 41% of a review's wall time (8m25s median) and is now proportional to the surviving set. Every kept-out group stays in `maintainability.json` under `belowSignal` with its ground (`foreign-signature`, `single-definition`, `parameter-pair`), a per-ground count and up to ten examples, and the assignment states the count, so a narrowed set never reads as "nothing there".

## [0.34.0] - 2026-11-16

### Added
- `node scripts/review-runs.mjs --status` answers the one question a silent terminal cannot: is the review working, quiet, stalled, unknown or dead? Silence decides the word, and whether a commit still waits is reported as context after it. It reports the stage in flight, its tokens and requests, the age of the last progress write, whether the runner process is still the one that started the run, and whether a `git commit` is still waiting for the verdict. The vocabulary exists because "it hangs" was wrong every time it was said from a bare terminal: a stage that emits an event every few seconds for twenty minutes and a stage that died look identical when silence is the only evidence.
- `/reviewer-kit:status` shows the same line for the active repository, so an agent quotes liveness instead of guessing.
- The record's age is cross-checked against the stage deadline before a pid is believed, and a pid that answers while the age cannot be trusted is reported as `unknown`: Windows recycles pids, and neither a month-old record nor an unreadable one is proof of a live review — or of a dead process.

## [0.33.1] - 2026-11-15

### Fixed
- A review can no longer hang on a child that stops answering. Every stage now has a 20-minute wall-clock deadline (`OMP_REVIEW_KIT_STAGE_TIMEOUT_MS`, `0` disables): at the deadline the host aborts the native call, stops waiting for it, marks the stage `timedOut` in the run record, and the verdict blocks with `<agent> stage did not finish within <duration> and was stopped` instead of holding the commit and `.git/index.lock` until the caller kills it. Two commits in one repository waited more than 25 minutes on a `review-context-scout` stage that never answered and produced no report at all.
- The stage deadline is part of the review key (`configFingerprint`), so a verdict refused because a stage was stopped does not answer a review re-run under another deadline; the run record keeps the stopped stage as `status: timed-out` with its `timeoutMs`, not as an ordinary abort; and a verdict decided while a stage was stopped is never stored for reuse, so the next attempt re-runs the stage that never answered instead of replaying the refusal.
- The review's native stages now run with the staged snapshot as their working directory, not the repository. A scout command that grepped the live working tree — which held an ignored folder of 183 nested checkouts, 46 GB and 3.7M files — never returned; the assignment now also gives the repository root as `git -C <root> …` metadata only, and the scout contract forbids recursive searches rooted there.

## [0.33.0] - 2026-11-13

### Added
- A changed function whose shape repeats an existing one is now a review candidate, not a hint: the deterministic reuse scan hands every pair (`reuse-N`, both `path:line` ranges, similarity, shared calls) to the adversarial verifier, and a pair it confirms becomes a confirmed finding that blocks the commit. A pair it rejects goes to `### Notes`. This is the gate for a second implementation of the same thing under another name (a v2 of an existing module); the scan's own thresholds stay advisory, so boilerplate alone never blocks.

### Fixed
- The reuse stage's candidates were previously rendered only as bounded hint lines in the assignment, so a duplicated implementation could pass a review without any stage deciding it.

## [0.32.0] - 2026-11-12

### Added
- A report can no longer stop a commit on its own. When the synthesis blocks with findings no stage confirmed — and that contradiction is the one thing keeping the commit refused — the host runs one more verifier task (`FindingRecheck`) over exactly those claims against the staged snapshot. A completed pass that confirms nothing and decides every claim (a `rejected` or `fixed` disposition per claim) lets the evidence decide, and the rejection is recorded as `re-verification rejected N finding(s) the report raised`; a claim left `not_proven` or unanswered keeps the block (`re-verification left the finding(s) the report raised unproven`), so silence never becomes a pass; a pass that confirms a claim keeps the block and names the re-verification; a pass that does not complete keeps the commit blocked. The run record carries the verdict notes (`notes`), `scripts/review-runs.mjs` prints them, and the hook log prints each as its own `review: note …` line so the verdict line every consumer parses (`review: PASS`, `review: BLOCK (…)`) stays byte-identical.

### Changed
- The synthesis task no longer receives the scout's free-text `change_goal` and `claims`. A document inside the diff that narrates an earlier BLOCK — "the previous reviewer returned BLOCK on head <sha>; finding R1" — was reaching synthesis as prose about the staged change, and one free-model review restated it as a blocking finding that contradicted the same report's `Verified-OK` and the verifier's empty `confirmed_findings`. The scout's factual fields (changed paths, consumers, invariants, test evidence, harness answer, coverage map, waived items) are still supplied.

### Fixed
- A verifier decision of `still_present` counts as a confirmation on both sides of the rule, and the re-verification answers numbered claims: a duplicate decision no longer settles an unexamined claim.
- A findings section written as a numbered list is read like a bulleted one, and the indented field lines under a finding are no longer sent to the re-verification as claims of their own; before, a numbered list was invisible to the guard and one finding could arrive as four fragments.
- A BLOCK that no stage supported no longer reads as a finding. The verdict says `reviewer verdict BLOCK without stage confirmation`, and a report whose `### Confirmed findings` lists bullets the verifier never confirmed adds `report lists N confirmed finding(s) that no stage confirmed`. With the re-verification above, that block no longer refuses a commit whose evidence is complete.
- A PASS whose own report lists a finding with a `P1`/`P2` priority is rejected with its own reason, so a report cannot carry a finding and a passing marker at once.

## [0.31.1] - 2026-11-10

### Fixed
- On Windows, the review launcher finds Bun in the standard user installation when it is absent from `PATH`.

## [0.31.0] - 2026-11-10

### Added
- A review journal outside every repository (`<home>/.omp/review-kit-journal`, `OMP_REVIEW_KIT_JOURNAL_DIR`). The key is the repository identity, the index tree, the diff hash, the kit version, an agent-prompt digest and the stage configuration, so a staged ignored file cannot reuse an older verdict.
- A finished verdict for the same key answers the next review without calling the model, and the stored report is replayed with the original provenance.
- The host runs the stages itself: scout, one hunter per lane, the maintainability stage and the verifier are separate native tasks, and the `reviewer-kit` agent is the synthesizer. A stage result is journaled the moment it exists, so a review killed by the caller's timeout continues from the first stage without a valid entry instead of starting over.
- The hook log names journal reuse (`review: stage <id> reused (journal)`, `review: journal hit|miss <key>`), the run record carries the journal key, the index tree and the reused paths, and the report names the journal state and any staged path the repository's ignore rules would ignore.

### Fixed
- A hunter that completed with a valid structured result but a lane spelled with different case or spaces no longer blocks with `no completed review-risk-hunter task`; the reason now names the lanes that did arrive, and the run record persists the lane the verdict saw.
- Test runs no longer write into the user's journal directory.

## [0.30.0] - 2026-11-05

### Fixed
- The host doctor recognizes OMP's marketplace runtime link as one installation, while retaining the conflict warning for distinct installations and malformed registrations.
- The OpenCode commit guard reads the command and working directory from the host's tool arguments, and starts the guard with Node even when the host is a compiled Bun executable.
- The host commit guard reviews literal `git -C` and `cd directory &&` targets in their selected directory. Ambiguous commands still review the current directory, which may differ from the eventual commit target.
- Fresh marketplace installs prepare their locked review dependencies in an atomic user cache outside the reviewed repository. The launcher rejects an installed OMP package with the wrong name or version, and the native host resolves the pinned library from the cache rather than a different globally cached version.
- The Claude/OpenCode doctor warns when it cannot verify a library beside the plugin, instead of instructing a manual install that automatic runtime preparation no longer requires.
- OpenCode now installs native agents and commands instead of copying incompatible OMP and Claude definitions. Read-only reviewers use a bounded Git inspection tool, and command dispatch uses the loaded plugin rather than a checkout-dependent path.
- OpenCode installation records hashes for kit-owned files, preserves user edits on upgrade and removal, and reports conflicts or an unreadable manifest as failures before enabling the plugin.
- The OpenCode installer selects the matching release tag, preventing the host's Git package cache from silently retaining an older version after an upgrade.
- Git-installed packages include the OpenCode and Claude entry points, host manifests, and lockfile needed by fresh installations.

## [0.29.1] - 2026-11-05

### Fixed
- A plugin installed through a symbolic link or Windows junction now starts the review instead of silently allowing a commit without one. The launcher resolves linked paths while still leaving an imported module inactive.

## [0.29.0] - 2026-11-05

### Added
- **One package, four hosts.** `src/domain/host-manifests.mjs` and `scripts/sync-host-manifests.mjs` make `package.json` the only place a release number is written: they generate the OMP catalogue, the Claude catalogue and plugin manifest, the Codex plugin manifest and hooks file, and the native Codex marketplace. `--check` fails on any disagreement and runs inside `npm run check` and the release preflight.
- `scripts/hook-guard.mjs`: one commit guard for hosts without a Git hook of their own. Its classifier is deliberately wider than Git's — subshells, command and process substitution, nested substitutions and `--no-verify` all reach the review, while comments, single-quoted spans and double-quoted text without a substitution are ignored; a help request is skipped, and past the substitution bound the guard blocks rather than calling a command safe.
- `opencode/plugin.mjs` with `exports["./server"]` and `engines.opencode`: the entry OpenCode resolves, verified against 1.19.3, without which a git install is refused.
- `scripts/host-install.mjs`: the OpenCode installer. It edits the JSONC config preserving comments and tuple options, copies flat and directory components, never overwrites a user file, keeps a cumulative record through `installRecord`, refuses a config it cannot preserve, and on removal resolves real paths so neither the config root nor a symlinked directory pointing outside it is deleted — and it never creates a config that did not exist. For OMP, Claude Code and Codex it prints their own commands instead of re-implementing them.
- `scripts/host-doctor.mjs`: version, install mode and paths per host, an `activeToml` reader and the exact `isKitPackageSpec` identity; two install modes for one name, or a marketplace pointing at a local checkout, exit nonzero — including in `--json`.
- `src/infra/main-module.mjs`: one correct "was this script started as a program" check through `fileURLToPath`, so an install under a path with a space still runs.

### Changed
- The mutation gate copies the host directories into its worker trees; a missing root is skipped instead of failing the gate.

## [0.28.0] - 2026-11-03

### Changed
- **A release no longer patches the repositories that use the kit.** The installed hook carried the release version (`# omp-reviewer-kit hook v0.26.3 body-sha256:…`), so every release changed the file in all 80 registered repositories and demanded a sync. It now carries the hook *format* and the digest of its own body (`# omp-reviewer-kit hook-format v1 body-sha256:…`): the release version lives only in the plugin and the marketplaces, and a release that leaves the hook alone leaves every repository byte-identical. Hooks written by earlier releases are recognised through the same body digest, keep their ownership, and are rewritten exactly once by the next sync.
- **One delivery command.** `node scripts/deliver.mjs` upgrades this kit's OMP marketplace entry (scoped — never another plugin), updates the Claude Code plugin, and rejects a shipped hook that still names *any* release version, not only the current one. It has no repository step, and that absence is checked rather than assumed. Codex and the other hosts need nothing: they run the same git hook, which now never changes.
- `stampHookTemplate` takes the format instead of a version; `scripts/stamp-hook.mjs` stamps the format and the digest; `check-layout` rejects a template whose marker is stale or whose body no longer matches it, and the hook template may no longer contain a release version at all.

## [0.26.2] - 2026-11-03

### Fixed
- **The library lookup no longer depends on a resolution the package refuses.** 0.26.1 resolved an exported entry, but the package declares its entry points for `import` only, so `require.resolve` refused even `"."` and a fresh plugin install was still blocked. The launcher now walks up from its own folder through every parent — the one path that exists in a plugin or workspace install — and keeps a module-resolution attempt as a second chance, never the only one. Measured on the installed 0.26.1 plugin: both `findLibrary()` and every commit were refused; 0.26.2 resolves `C:\Users\stigm\.omp\plugins\node_modules\@oh-my-pi\pi-coding-agent\package.json`.

## [0.26.1] - 2026-11-03

### Fixed
- **A fresh `omp plugin install` can review again.** The launcher looked for `@oh-my-pi/pi-coding-agent` by resolving its `package.json`, but the package does not export that path, so only a copy inside the kit folder was ever found — and a reinstall wipes that copy. Resolution now goes through an exported entry (`…/sdk`) and walks up to the manifest, which is how OMP's hoisted install is found; the kit folder stays the first candidate. Measured on the delivered 0.26.0 plugin: the hook blocked every commit with "the OMP library is not installed", and after this fix the same launcher resolves the hoisted install.

## [0.26.0] - 2026-11-02

### Added
- **Contract reconciliation, a deterministic stage.** For every changed JavaScript/TypeScript module the review now finds a producer and its consumer — `writeRecord`/`readRecord`, `serialize…`/`parse…`, `encode…`/`decode…` — builds a record with the writer's own defaults (only the parameters without a default are filled in) and hands it to the reader in a child process. A reader that throws on the record its own writer just produced is reported with the file, both function names, the thrown error and the record itself, and blocks the commit under the `block` policy. Measured on a planted defect — writer defaults `service: null`, reader requires a non-empty string — the stage reported `writeRecord -> readRecord: ledger: service must be a name` and the record `{"service":null}` in under a second, where a model review of the same diff had listed both halves as neutral facts and reported a different defect.
- **The stage never claims agreement it did not observe.** No pair in the diff is `no-pairs`, a writer that throws is `partial`, an unparsable module is listed as unparsed, a probe that cannot run is `failed`. Only a real round-trip is `ok`. Policy `OMP_REVIEW_KIT_CONTRACT` (`off`/`advisory`/`block`, default `advisory`): the stage reports the throw in the assignment and the report, and blocking is an opt-in until its argument grounding has a record in the field — a heuristic input must never be the reason a valid commit is refused.
- **The launcher finds the OMP library where the host installed it.** A workspace install hoists `@oh-my-pi/pi-coding-agent` to a parent `node_modules`, which is exactly what OMP does for its own plugins; the launcher used to look only in the kit folder and refused to review after a fresh `omp plugin install`. It now resolves through the module resolver with the kit folder as one candidate, and keeps the actionable install command for the truly missing case.

## [0.26.4] - 2026-11-03

### Fixed
- **A copy that sits next to an import is no longer exempt.** The centralisation exemption accepted a consumer that imports the owner *and* keeps its own definition of the same rule, because only the import was checked. Such a consumer now keeps the group blocking: the exemption is for one definition with users, not for a copy that happens to import the original. Found by probing the exemption after its release, not by a test.

## [0.26.3] - 2026-11-03

### Changed
- **A shared contract is not a maintenance cost.** The maintainability stage used to confirm any repeated parameter group, including the one formed by one module, the consumers that import it and its contract test — the shape of a single definition with users, and exactly what the rule exists to create. `classifyContractCentralization` (`src/domain/maintainability-centralization.mjs`) recognises that shape and `evaluateReview` exempts it by group id. The exemption is proven, not assumed: every non-test occurrence must be the owner or import it by name, a contract test must be present, and a consumer whose source cannot be read leaves the group blocking. A second independent implementation, a copy in a module that does not import the owner, or a group without a contract test still blocks.

## [0.25.3] - 2026-11-02

### Changed
- **One gate run is one value.** The certificate used to carry `digest`, `mutants`, `killed` and `durationMs` as four loose fields that every caller had to keep in step — the domain constructor, the validator, the preflight and a dozen fixtures — which is exactly the coordination cost the maintainability stage charges for. `gateRun({ digest, mutants, durationMs })` is now the only shape a run has, and `createCertificate(run, { createdAt, nodeVersion, platform })` builds the record from it.
- **`killed` is gone, not renamed.** A certificate is written only after a gate run that killed every curated mutant, so the field could only ever repeat `mutants`; a run that killed part of the catalog is not recorded at all. The impossible state "333 of 351" can no longer be stored, and the validation branch that had to reject it — with its curated mutant — is removed instead of kept in step. The document schema moves to `mutation-certificate@2`: a certificate of the previous shape is ignored once, and the next preflight runs the gate once and writes the new one.

## [0.25.2] - 2026-11-02

### Fixed
- **A proof certifies one runtime.** The certificate recorded `nodeVersion` and never compared it, and no platform at all, while the gate itself hashes `process.version` and `process.platform` into its fingerprint: a proof taken under Node 22 certified the catalog under Node 24, and one taken on Linux certified it on Windows. Both are compared now, and a mismatch simply means "no certificate".
- **The after-run digest reads fresh bytes.** The preflight caches its reads for the before-run snapshot; that cache is no longer reused for the digest that is stored, so a stored proof is always keyed to the catalog the run ended with.
- **The preflight never touches the real certificate folder in tests.** `pruneCert` is injectable like `readCert` and `writeCert`, so a test run cannot delete the owner's proofs for other repositories.
- **`writeRunRecord` and `writeCertificate` validate their file names again.** Both go through the helper that enforces the id/digest shape, so a malformed id can no longer write outside its folder through the write path while the read path rejects it.
- **Generated run artifacts are untracked.** `audit-reports/mutation-result*` and `audit-reports/*.log` are evidence of a run, not of the release: the ignore rules now cover both, and the eight files earlier commits tracked (two `mutation-result` documents, two smoke logs, two suite logs uploaded with the run that produced them, and two more suite logs of the 0.25.0 release) are removed from the index.

### Changed
- **`--recalibrate` refuses a moving tree on its own.** The frozen check no longer needs `--require-frozen`: a run on bytes that a half-saved finding can still change proves nothing, so recalibration refuses while an unstaged change or an untracked file exists.
- **One retention rule.** `src/infra/retained-folder.mjs` prunes both folders; the run records and the certificates no longer keep two copies of the same loop with two sets of defaults, and a file nobody can parse is left alone instead of deleted.

### Added
- **A deterministic reuse hint, before the model reads anything.** `src/native/reuse/` scans the snapshot into units — every function or method with a range, a shape and the calls it names — and reports pairs where the changed code has the same shape as code that already exists, whatever the two are called. The shape drops names and keeps structure, so a renamed copy still matches: 5-token shingles, an inverted index to narrow the field, and a boilerplate filter that drops the shingles a tenth of the units share. JS/TS go through `@babel/parser`, Python through `ast` in one child interpreter; test-class paths are skipped. At most 12 lines reach the assignment (`.review/reuse.json` keeps the whole list with the numbers behind it).
- The hint is additive by construction: it adds an input to the review, never removes one, never enters `evaluateReview`, and can neither block nor pass a commit. `OMP_REVIEW_KIT_REUSE` (`off`/`advisory`, default `advisory`) is the only switch. A truncated or failed scan says so, and the assignment never claims that no duplicate exists.
- **A content-addressed scan cache.** Unchanged bytes are answered from `~/.omp/review-kit-cache/reuse` (`OMP_REVIEW_KIT_REUSE_CACHE_DIR` overrides) instead of being parsed again: measured on this repository, 218 ms cold and 33 ms warm. Every read and write is best-effort, and an entry of another schema is ignored, never migrated.
- `scripts/measure-reuse-index.mjs` reproduces the measurement: a synthetic corpus (renamed copy, reformatted copy, copy with renamed names inside, and an unrelated function of the same length) plus the pairs this repository produces and the cold/warm cost.

### Changed
- The version pin lives in `package.json` and the release checklist, not in test literals: `tests/marketplace.test.mjs` and `tests/plugin-layout.test.mjs` now assert that every source agrees with `package.json` — both marketplace catalogs, the Claude manifest and the runner marker — instead of naming the release number three more times. A version bump no longer turns the suite red on three lines that only repeat the number.
- Two rules that exist twice now exist once: `resolvePolicyFromEnv` (`src/domain/policy-env.mjs`) and `applyNumberOverrides` (`src/domain/config-overrides.mjs`) are shared by the maintainability and reuse analyses, and the AST walker of the reuse scan is the maintainability one (`walkAst`).

## [0.25.1] - 2026-11-02

### Fixed
- One repository has one identity for every consumer that compares repository paths. The run history already resolved the real path, but the target registry and the session heal compared letter case only, so one checkout reached through a junction or a symlink could be registered twice, healed twice, or healed while it is the current checkout. The rule now lives once in `src/infra/repo-identity.mjs`; registrations are keyed and deduplicated by that identity, removal finds a registration written by an earlier, spelling-keyed release, and the size cap counts identities rather than spellings.

### Changed
- Record shapes that were written out at every producer now come from one place each: `doctorCheck(name, status, message)` for the `doctor()` checks, `src/infra/registration-record.mjs` for a persisted session registration, and `writeTarget(repoRoot, targetPath)` for the pair the symlink guard defends.

## [0.25.0] - 2026-11-02

### Added
- **A gate run is now a certificate, not a habit.** `scripts/release-preflight.mjs --recalibrate` stores its result in `<home>/.omp/review-kit-mutation/<digest>.json` (`OMP_REVIEW_KIT_MUTATION_CERT_DIR` overrides), keyed by a content hash of the whole working tree (`git write-tree` through a throwaway index, so the digest survives the release commit) plus the gate fingerprint. A second preflight on the same bytes prints `mutation certificate - N/N mutants proved in …` and runs nothing; any edit anywhere changes the digest and the gate runs again. The rules live in `src/domain/mutation-certificate.mjs`, the store in `src/infra/mutation-certificate-store.mjs`.
- **The policy is written down, in the output.** A recalibration now prints, in the transcript an agent reads, that the gate runs once on the frozen diff and that a review round in progress is not a reason to recalibrate. The commit hook repeats it after every verdict (`review: mutation gate - not part of this hook; run it once after PASS on the frozen diff, never per review round`), and `.claude/skills/mutation-fast-default/SKILL.md` carries the rule as a section.
- `src/infra/atomic-json-file.mjs` holds the atomic write shared by the run records and the certificates.

### Changed
- **A frozen diff is now the staged release, not a clean tree.** `checkFrozen` treats the index as the diff under review and refuses only an unstaged change or an untracked file, so a release that is staged and ready can be calibrated; the reports folder and `scripts/mutation-selectors.json` are never pending, because the gate writes the latter during the run it certifies.
- **The mutation gate is local-only.** Its job in `ci.yml` and the step in `release.yml` are removed: a GitHub runner cannot see a local certificate and would repeat the whole catalog for nothing. `npm run test:mutation` and the preflight remain.

### Removed
- The unused `sleep`/rename helpers of `src/infra/review-run-store.mjs`; the store now calls the shared atomic writer.

## [0.24.1] - 2026-11-01

### Added
- **Release preflight.** `node scripts/release-preflight.mjs` answers, in milliseconds and before any review runs, what a release used to discover after a twenty-minute review: whether the version sources agree (`package.json` version and `omp.version`, both marketplace catalogs, the Claude manifest) and the changelog has a dated heading for that version; whether every curated mutant anchor still matches its target file exactly once; whether any selector no longer fits its deciding test (a hash comparison, not a gate run); then the layout check and the suite. `--recalibrate` re-proves the stale selectors with one gate run, and `--require-frozen` refuses to start while the diff is still moving.

### Changed
- The release order is enforced rather than documented only: the preflight refuses a recalibration while the diff is not frozen, because a review that is still changing the diff invalidates every selector it would prove. The release skill states the order - review first, one gate run on the frozen diff, then the commit.

### Fixed
- `--require-frozen` stopped reporting a pending diff and still ran the gate, and the gate fingerprint covered the mutant targets and deciding tests but neither the curated definitions nor the catalog source the gate process loads. The strict mode now stops before anything is calibrated, and the fingerprint covers the target and test paths (deduplicated and sorted), their normalized bytes, the sorted unique definitions and `scripts/run-mutation-tests.mjs`, so a verdict that a later edit invalidated is reported instead of certified. Five mutants and edge tests hold each rule in place.

### Verified
- `npm test` on the merged tree: 638 tests, 628 pass, 0 fail, 10 skipped.
- `npm run check`: layout ok, 80 files.
- The very first review of the preflight change passed on the first attempt (`REVIEW_RESULT=PASS`), where the same class of change previously needed three attempts.

## [0.24.0] - 2026-11-01

### Added
- **Run records and live stage progress.** Every review now writes one machine-readable record per run outside every repository (`<home>/.omp/review-kit-runs/<runId>.json`, `OMP_REVIEW_KIT_RUNS_DIR` overrides it): wall-clock duration, the snapshot/native-task/verdict/report phases, the settled verdict, and one entry per stage with its duration, tokens, requests, resolved model and the counts of what it reported. The numbers come from OMP's own task result (`durationMs`, `tokens`, `requests`, `contextTokens`, `AgentProgress`), so no subagent is instrumented and no model is chosen by the kit. The record never carries the report, a prompt, a file body or a finding's text.
- The hook prints `review: run <id> started`, a live `review: stage <agent> … <status> (duration, tokens, requests)` line as each stage settles, and `review: run <id> <state> <duration>` at the end; `OMP_REVIEW_KIT_PROGRESS=0` silences the live stage lines. The report gains a `## Run` section with the duration, the phases and a stage table; older report lines keep their exact shape.
- `node scripts/review-runs.mjs` reads records (`--last`, `--all`, `--repo`, `--run`, `--json`, `--follow <runId>`, `--timeout`) and never writes or stops a review. `/reviewer-kit:runs` lists the runs of the current repository and `/reviewer-kit:status` adds the last run's verdict, duration and stage timings.
- Retention keeps the newest 200 records and everything from the last 30 days, never deletes the newest record or a run that is still alive, and ignores a record of another schema instead of migrating it.
- **Maintainability review of repeated parameter groups.** The kit now finds groups of values that are always passed together and spread across many nodes, callers and forwarders, and asks one dedicated subagent whether the group describes one entity and carries a real maintenance cost. The search is deterministic: `src/native/maintainability/extract.mjs` parses JS/TS through `@babel/parser` (now a direct dependency, already present in the lock as `7.29.9`) and Python through stdlib `ast`, `group.mjs` keeps only maximal groups above the support threshold, and `analyze.mjs` writes `.review/maintainability.json` (`maintainability@1`) inside the staged snapshot before the native task starts. Candidates start in the changed paths while support counts the whole snapshot, so a group spread over sixteen sites stays visible when the change touches two of them.
- The stage is `agents/review-maintainability.md` (`model: "@task"`, read-only tools) and appears in the orchestrator's `spawns`; the assignment names the candidate file and the policy. Blocking needs four machine fields at once - a confirmed decision, a non-empty `stated_cost`, priority `P2` and `forwarding_only: false` - and each of them alone keeps the commit. These items never enter `confirmed_findings` or `confirmed_coverage_gaps`.
- `OMP_REVIEW_KIT_MAINTAINABILITY` selects `off`, `advisory` or `block` (default `block`). Analysis limits (`maxFileBytes` 512 KB, `maxScanFiles` 4 000, `maxScanMs` 5 000 ms) make incompleteness explicit: a file the kit cannot parse is `unparsed` with its reason, an exhausted scan reports `truncated`, `supportComplete: false` and `coverage: partial`, and neither blocks a commit by itself. `node scripts/measure-maintainability.mjs` reproduces the specification's measurement table.

### Fixed
- A reviewer yield was read only as a bare string or `{ report }`; the 12:18 run yielded `{ data: "<markdown>" }`, so a finished review blocked with `reviewer yield carries no Markdown report` while the report was in the payload. The payload is now read at one boundary (`src/domain/report-envelope.mjs`): the report string, or exactly one object wrapping it. Anything deeper, ambiguous or empty is refused, and the BLOCK reason names the keys that arrived (`payload: data.data`), so the next occurrence is diagnosable from the log alone.
- The review had no size ceiling: a 54-path diff spent 27 minutes before it was blocked. `OMP_REVIEW_KIT_MAX_DIFF` now refuses such a diff before the reviewer runs (default 40 paths / 1.5 MB, `<paths>/<megabytes>` to change, `off` to disable). The host prints one line with the observed numbers and the budget, the run record says `state: refused` with the same numbers, and the exit code is 1 with no model spend. A malformed value is refused with the offending text instead of silently defaulting.
- The maintainability stage no longer blocks a review for its own budget: the agent analyzes every candidate group the analyzer delivers instead of the first five, and a group is `not_proven` only when its evidence cannot be read. The analyzer group ceiling is 200 instead of 10 - enough that a diff inside the 40-path budget is delivered whole - and groups beyond it are counted in `droppedGroups` and make the coverage `partial` instead of disappearing. A measured 21-path diff produces 80 groups, so the former ceiling of 10 hid 70 of them. The unused `maxCandidates` and `maxToolCalls` settings are gone: they described a limit the stage no longer has.
- `/reviewer-kit:runs` and `node scripts/review-runs.mjs --repo` compared repository paths as plain strings, so one checkout reached through a junction, a symlink or another letter case was not the same repository: the command answered `no review runs recorded for this repository yet` while that checkout's records sat in the store. Identity is now the real path, case-folded on Windows, resolved once per distinct spelling.

### Changed
- `stageEvidence` now also carries `durationMs`, `tokens`, `requests` and `contextTokens`; `native-review` returns a `runSummary` with the phase timings.

### Verified
- `npm test` on an export of the release index: 628 tests, 618 pass, 0 fail, 10 skipped (the live model cases).
- `npm run check`: layout ok, 79 files.
- `node scripts/run-mutation-tests.mjs --calibrate-stale` (8 workers): the gate killed 327/327, exit 0, 193.1 s.
- Repository identity: the new `tests/extension.test.mjs` case reaches one checkout through a directory junction and through an upper-case spelling and gets the same history (it fails on the previous implementation), and `node scripts/review-runs.mjs --repo` returns the identical record for `E:/repos/omp-reviewer-kit`, `E:\repos\omp-reviewer-kit` and `E:/REPOS/OMP-REVIEWER-KIT`.
- Replayed the real yield of the 12:18 review through the new boundary: the payload `{ data: "<markdown>" }` now decodes to the 13 018-character report and the false `reviewer yield carries no Markdown report` reason is gone.
- Offline budget smoke (a temporary repository with 41 staged paths, `OMP_REVIEW_KIT_MAX_DIFF=40`): the host refuses with one line, writes `state: refused` and exits 1 without starting a reviewer.
- The maintainability ceiling: `tests/maintainability-status.test.mjs` covers a tree with two groups under a ceiling of one, which reports `droppedGroups: 1` and `coverage: partial`; the mutation gate kills the two mutants that would hide the dropped groups.

## [0.23.1] - 2026-10-29

### Added
- The review report and the hook log name the reviewer's fallback transition: `Reviewer fallback: applied|not applied (requested <selector>)`, `Reviewer fallback candidates: <n>` for the chain OMP installed on the reviewer, and `Reviewer provider error: <status …>` when the task ended without a model switch. The host prints the same state as `review: reviewer fallback=… candidates=…`. The evidence is read from OMP's own `session_init` and assistant error records in the reviewer transcript (`src/native/fallback-evidence.mjs`): the kit reads no owner configuration, names no model, and the verdict is unchanged.
- Why: a blocked review used to say only `reviewer task exit 1`, so "the chain had no usable candidate" and "no fallback was tried at all" were indistinguishable without opening the transcript by hand (`audit-reports/review-fallback-403-2026-10-29.md`).

### Verified
- `npm test` (clean export of the staged index): 465 tests, 455 pass, 0 fail, 10 skipped.
- `npm run check` (clean export): layout ok, 66 files.
- `node scripts/run-mutation-tests.mjs --calibrate-stale` (8 workers): the version assertion in `tests/plugin-layout.test.mjs` is the deciding test of eight curated mutants, so their selectors were stale; each was re-proved with a focused run, then the full catalog killed 292/292, exit 0, 761.0 s.

## [0.23.0] - 2026-10-28

### Changed
- **Coverage gate precision.** A coverage gap now blocks a commit only when all of the following hold: it carries `severity: "blocking"` with a non-empty concrete `impact`, its file class is not `test`, its per-entry `test_harness` is not `absent`, and the scout reports a runnable harness. Advisory gaps, `test`-class files and harness-absent entries are mirrored to `### Notes` and never block. The verdict applies this filter deterministically from the staged file-class manifest (`.review/file-classes.json`), not only from prompt text.
- Scout `coverage_map` entries carry `file_class` and a per-entry `test_harness`; hunter gaps and verifier-confirmed gaps carry `severity`, `impact`, `file_class`, and `test_harness`. Rejection grounds add `test-class` and `advisory-impact`. A gap that omits the new fields keeps the legacy fail-closed behavior.
- The impact floor closes the reported class where test helpers, BDD steps, seed tooling and presentation text produced blocking test demands with no proven reachable impact (`audit-reports/coverage-gate-test-demand-2026-10-27.md`).

### Verified
- `npm test`: 450 tests, 440 pass, 0 fail, 10 skipped.
- `npm run check`: layout ok, 65 files.
- `node scripts/run-mutation-tests.mjs --calibrate-stale` (8 workers): 1 stale selector calibrated (`native-snapshot-file-classes-dropped`), then 292/292 curated mutants killed, exit 0, 561.6 s.



## [0.22.1] - 2026-10-24

### Fixed
- Windows: the hook guard and `sync-targets` compared a hooks path spelled with an 8.3 short name (`RUNNER~1`) against the long path git prints. A stray `core.hooksPath` was then reported as a conflict instead of a repairable stale value, and the Windows CI failed. Paths are compared in canonical spelling: the parent is resolved, the last name is kept, so a hooks junction is still treated as a link.

### Changed
- The release workflow verifies the tag on Windows and Linux before it publishes: layout and tests on both, the mutation gate on Linux as in CI. 0.22.0 was published after an Ubuntu-only verification.

## [0.22.0] - 2026-10-22

### Replaced
- The review runs on OMP's native `TaskTool`. The Bun host (`src/native/native-host.mjs`) calls the pinned OMP library (`@oh-my-pi/pi-coding-agent` 18.12.5) directly with `agent: reviewer-kit`, and the orchestrator runs the three specialists through native `task`. No OMP source patch is needed.
- Each risk hunter reports its assigned lane in the top-level `lane` field, and the verdict requires one completed hunter per planned lane. The verdict used to count hunter completions, so two correctness hunters satisfied `OMP_REVIEW_KIT_LANES=correctness,security` and the security lane could be skipped under PASS.
- The reviewer completes with native `yield` containing one Markdown string. The host checks the single completed native result and its role provenance. It does not re-emit or re-parse model output.
- Removed: the model dispatcher and preflight, the `task`-to-`default` chain overlay and its reader, model re-emit, provider-driven whole-review reruns, the review wall-clock option, the verdict cache, delta rounds, the context pack, hunter shards, the batch gate and its retries, the rejection envelope, run telemetry and per-run records, the progress command and `review-progress` skill, the superseded-run stop, and pre-review check execution. Every model and chain setting (`OMP_REVIEW_KIT_MODEL`, `OMP_REVIEW_KIT_TASK_CHAIN` and the others) is gone.
- Requires Bun 1.4.1 and the pinned library installed in the plugin directory (`bun install --cwd ~/.omp/plugins/node_modules/omp-reviewer-kit`). The launcher prints this command when the library is missing.
- CI tests Node 22 and 24 on Ubuntu and Windows. Node 18 and 20 are no longer tested.

### Verification (native tree)
- Clean export of the staged index before the review round: `npm test` 396 tests, 387 pass, 0 fail, 9 skipped; `npm run check` layout ok (65 files); `npm run test:mutation` 286/286 killed by a deciding assertion.
- After the review round added tests for its six coverage gaps: the five touched test files, 83 tests, 80 pass, 3 skipped. A full re-run of `npm test` and the mutation gate on this exact tree is not recorded here.
- Hook end to end with real git: nothing staged gives SKIPPED; Bun missing refuses the commit with HEAD unchanged; a live commit through the owner's OMP configuration gives `review: PASS`.
- Mutation gate and clean-export results: see `.specs/native-task-review/STATUS.md`.
- The BLOCK exit code (1) is pinned offline by `tests/native-host.test.mjs`; a live BLOCK has not been run.
- Not verified: the fallback to a configured model, owner override provenance, a live full-profile multi-lane review, a live `spec-docs` review, and the plugin-directory install. See STATUS.md.

### Fixed
- The commit guard reads a message attached to `-m` or `-F` (`-mnote`, `-m"new feature"`) as text, not as the `-n` (`--no-verify`) flag. The guard used to be skipped for those commits. A cluster such as `-an` is still `--no-verify`.
- Staged file names are escaped before they reach the reviewer's assignment or the changed-files manifest, so a name cannot forge a profile line or split the manifest.
- **Commits no longer skip the review when another tool rewrites `core.hooksPath`.** Claude Code Agent Teams writes `<repo>/.git/hooks` into the shared Git config when it creates a worktree. The review hook lives in `.githooks`, so from then on `git commit` ran no review at all, in every checkout of that repository, and nothing said so (a commit in `tokenplan` was made this way). The kit now defends against it in four layers, all in `PluginInstallerService`:
  - **Repair.** A `core.hooksPath` that names git's own default hooks directory (the common dir's `hooks` or `<repo>/.git/hooks`) while that directory holds no real hook is a stray value, not another tool's choice. The installation state is `stale` (new field `hooksPathRepairable`), and `setup()`, the registry heal, `sync-targets --apply` and the session start put `.githooks` back, in `config.worktree` when the value lives there (`parseConfigOrigin` reads `git config --show-origin`). Real hooks in that directory, or another hook system such as `.husky`, stay a conflict and are never rewritten. A repository that carries the kit hook next to its own other hooks in `.githooks` (for example a tracked `pre-push`) is repaired too; without the kit hook those hooks still block activation.
  - **Shim.** `setup()` stores a small shell shim in `<git common dir>/hooks/pre-commit` that runs the checkout's own `.githooks/pre-commit`, so a stray value still reaches the review (`src/domain/hook-shim.mjs`; line 2 carries `hook-shim v<format> body-sha256:<digest>`, and the shim format, not the release, versions it). It never replaces another tool's hook or an edited shim, never overwrites a newer format, and is not written through a symlinked hooks directory. A checkout without `.githooks/pre-commit` gets a warning on stderr and the commit goes on.
  - **Commit-time guard.** Before an agent runs `git commit`, `guardCommit(cwd)` checks which hook git would run. The OMP extension (`tool_call`) and a new Claude Code PreToolUse hook on Bash (`claude-plugin/scripts/bridge.mjs guard`, behind a cheap regex prefilter so ordinary commands never load the plugin) allow the commit when it is the kit's, repair the checkout through `setup()` and say so when it is not (not with `OMP_REVIEW_KIT_AUTO_SYNC=0`), or refuse the commit with the reason and `git config core.hooksPath .githooks`. Only checkouts that carry the kit's own `.githooks/pre-commit` are guarded, never the skipped targets, `--no-verify` commits are left alone, and any internal failure allows the commit. `OMP_REVIEW_KIT_GUARD=0` turns the guard off. `isGitCommitCommand` moved to `src/domain/git-commit-command.mjs` so the extension and the Claude shell use one parser.
  - **Visibility.** `assessHook(dir)` reports the hook git really runs (`kit`, `shim`, `chained`, `foreign`, `missing`, `not-executable`) and whether it starts the review. `/reviewer-kit:status` prints `Effective Hook`, `/reviewer-kit:doctor` fails `Effective pre-commit hook` and its registered-repositories check lists repositories that would commit unreviewed, `sync-targets` reports them as `NOT-REVIEWED` and fails the run until they are repaired, and a Claude Code session start tells the agent `Commits here are NOT reviewed`.
- **A scout that cites a neighbour's file no longer fails the review.** A scout reads the whole staged diff, so it routinely cites evidence (claims, declared checks, non-coverable items) from a file another scout owns. `mergeScoutReports` treated each such entry as a protocol violation (`Claim outside ownership`), failed the scout, and a second failure ended the review as an infrastructure failure: 6 of 10 scouts failed this way on the first attempt to commit 0.22.0, 3 of 11 on 0.21.2. Entries are now attributed instead of rejected: an entry whose path some scout of the batch owns is kept (the merge deduplicates it against the owner's own entry), an entry no scout owns is dropped and counted in `merged.dropped_entries`, and neither fails a task. Per-task validation judges a scout against the paths the whole batch owns, and discovery is still judged on what was kept, so a scout whose only findings were unowned still counts as having discovered nothing. Coverage-map ownership, completion paths and changed paths stay strict.
- **A verifier whose task text quotes a lane no longer fails with a TypeError.** `validateBatchResults` ran the "Hunter result belongs to another lane" check on verifier results too; when the orchestrator wrote `lane: "correctness"` into the verifier's task, the check evaluated `data.candidates.some` on a result that has no `candidates`, the retry repeated it, and the review ended with `Native task failed again after its retry: Verifier` after 100 minutes. The check now applies to hunter results only (module and bundled runner). No test covered the lane check before; `tests/verifier-task-lane.test.mjs` does.
- **The model walk of a review is visible.** The adapter follows the child's own log (`~/.omp/logs/omp.<date>.<pid>.log`, read incrementally, `src/infra/child-log-model-walk.mjs`) and keeps, per model, the turns, the errors, their HTTP status and a coarse class (`src/domain/provider-error-class.mjs`). A change of the walk (a new model, a new error) is announced as a progress line while the review runs (`model fallback: opencode-go/longcat-2.5-preview-free failed x1 (401) -> anthropic/claude-haiku-5-5 ok x1`), recorded in `last-run.json` (`modelWalk`: last model, serving model, hops, errors) and in the attempt record of `runs.jsonl`, and the report and `/reviewer-kit:status` list `modelsTried`. Until now a review that fell back, or that sat on a failing model, looked the same as a healthy one. The log is read-only, a missing or unreadable log means no walk, and no provider text is stored. The tracker keeps its own ordered list of at most 16 distinct models, so a long walk that evicts old runs from its bounded run list still reports every model it served.
- **A scout scope that import and directory grouping left too large is cut.** `planScoutScopes` glues files by imports and by the same directory, so one change could leave a single scope with 26 files and 463 KB of diff. A scout reads every path it owns within its own turns, and such a scope ended twice as an `execution_failure` (`Scout8` returned `unresolved` obligations after 21 and 22 turns) although the code was fine. A scope above `OMP_REVIEW_KIT_SCOUT_MAX_FILES` files (default 8) or `OMP_REVIEW_KIT_SCOUT_MAX_BYTES` diff bytes (default 120000) is now cut into chunks, a source file ordered next to its test; a single file above the byte limit gets a scout of its own and no path is ever dropped. `0` switches a limit off; a value that is not a non-negative integer falls back to the default. Hunters still cover every path, and the scout ownership, coverage-map and completion rules of the gate are unchanged. This is the deterministic first step of the planner analysed in `audit-reports/scout-turn-budget-analysis-2026-10-17.md`; scouts planned by a model (`OMP_REVIEW_KIT_SCOUT_PLAN`) are not part of this release.
- **A retried scout is told what its first attempt left open.** In the dogfood runs of this release the scouts that ended with `Unresolved scout obligations` had stopped after 8 to 19 turns on a model of the `task` chain and listed checks that belong to other scouts or were only sampled; the gate's one retry sent the same task again and got the same shallow pass (Scout1 of a one-line `agents/reviewer-kit.md` diff failed twice). `validateBatchTasks` now returns the scout's own `unresolved` items (strings only, at most 6, 300 characters each) next to the failure, and the gate appends them to that scout's retried task as data, followed by the duty to inspect each of them with read, grep or lsp before yielding. They are never written to the gate event record or the report, and the failure rules are unchanged: a scout that still leaves anything unresolved ends the review. The scout agent now also keeps `completion.unresolved` for its own scope and sends another scout's checks to `unknowns`.
- **Every specialist task names the exact snapshot directory.** The orchestrator composes the text of the specialists' tasks itself, and in a dogfood run it wrote the full 64-character diff hash into the snapshot path where the directory carries only the first 24; the scouts looked for the staged files in a directory that does not exist and ended with unresolved obligations. `gateReviewBatch` now adds, on its own line directly after `REVIEW_TASK_ID=`, the directory taken from the runner's own manifest prompt, with the instruction to read staged files from there and ignore any other spelling of it. The line is taken only from a line that starts with the sentence (a sentence quoted from the diff is not taken for the directory), carries no carriage return, and is left out when the prompt names no snapshot. The orchestrator's own task keeps the verbatim prompt.

### Changed
- `scripts/run-mutation-tests.mjs --calibrate-stale` recalibrates only the mutants whose selector is missing, moved, built for an edited mutant, or recorded against a test file whose bytes changed, merges the result into `scripts/mutation-selectors.json`, and then runs the ordinary gate over every mutant. Proven selectors are kept even when another mutant of the calibration fails, so the next run repeats only the failures, and the merge keeps the existing order of the catalog, so a recalibration changes only the entries it touched instead of rewriting the generated file. The exit code is always the verdict of the whole catalog: 0 only when every curated mutant is killed by a deciding assertion, 1 when a stale mutant survives (the full gate then does not run, and the result file is marked `subset`) or the full gate fails. The first draft printed the full-gate success line and exited 0 after proving 3 of 653 mutants; the pre-commit review confirmed it as a P2, and again in two later rounds for the exit code alone (a documented exit 0 on a subset was not accepted), which is why a stale-only run no longer ends before the full gate. The command line lives in `runCli` and the script entry in `runAsScript` of `scripts/mutation-runner.mjs`, covered by `tests/run-mutation-tests-cli.test.mjs` with 52 mutants; the entry guard is covered by running the script in a subprocess. A full `--calibrate` stays available. The ordinary gate still proves every selector again on every run.

### Verification of the earlier tree (before the native rewrite)
- Chain/scout commit, clean export: `npm test` 1539 tests, 1495 pass, 0 fail, 44 skipped live checks; `npm run check` passes (72 files); mutation gate 1061/1061 in 1051 s. All 233 tracked files were compared byte-for-byte with the staged blobs before committing.
- Whole 0.22.0 tree: an earlier mutation gate passed 1115/1115 in 1554 s, but the subsequent clean-export gate failed 1113/1115 because an ACL-dependent unreadable-transcript test skipped on Windows, invalidating two selectors. That fixture now uses a real deterministic stream-open error without ACL changes; its suite passes 38/38 without skips and all 52 affected selectors recalibrated successfully. The mandatory full gate then passed 1115/1115 in 686 s; no earlier green result was transferred to the edited bytes. The separate healing-test failure was fixed by removing the production scan budget only from two functional full-traversal tests: the clean-export full suite then passed 1585 tests, 1539 pass, 0 fail, 46 skipped, with layout passing (74 files). The final full suite after the deterministic transcript-test change passed 1585 tests: 1541 pass, 0 fail, 44 skipped; layout passed (74 files). See `audit-reports/verification-0.22.0-2026-10-18.md` for the failed intermediate runs and the exact verification boundary.
- Mutation catalog: 1115 curated mutants killed by a deciding assertion (474 new since 0.21.2: 68 for the review gate and the mutation tooling, 54 for the hook guard, 101 for the task chain, the dispatch audit and the model walk, 38 for the scout scope cap, 37 for the scout retry feedback, 162 for the findings/coverage-gap fixes, 14 for the exact snapshot line; 4 workers). The calibration of the new mutants found 11 weak tests (a guard whose refusal was never asserted, a skipped checkout, a foreign `.githooks` hook, a message that looks like `--no-verify`, the hooks.json registration, a dispatch audit that counted a synthetic result of another tool); each now fails on an assertion. The scope cap had a shortcut (return early when a scope is within the limits) whose boundary mutants no test could kill because the chunk loop gives the same result; the shortcut was removed instead of the mutants being waived.
- Historical live, through the legacy runner: with the owner's `task` primary dead (`opencode-go/longcat-2.5-preview-free`, 401), earlier preflights answered through `anthropic/claude-haiku-5-5` instead of the old `default` chain. The 06:42 dogfood run's native results directly record `modelRole: task` and `resolvedModelIsFallback: true` for all nine specialist sessions (five scout attempts, three hunters, one verifier); their transcripts show the longcat error followed by Haiku tool calls. The 12:20 attempt was blocked at preflight: longcat 401, Haiku 429 with a 185986-second retry hint, and the only later entry (`cat-jam-free`) unknown to OMP. The later investigation proved a native `primary:auto`/bare position-identity defect caused the earlier Luna/OpenRouter entries to be skipped; this was not a valid workaround or a reason to reorder owner configuration; no review stages ran and no commit was created. Not run live: a not-executed `task` call against a real provider failure mid-call (covered by the unit and mutant tests only).
- A fixed version in `tests/review-progress.test.mjs` made a release bump fail the suite; it now reads the Claude plugin manifest.

### Notes
- The root cause is outside this repository: the Agent Teams runtime should not write `core.hooksPath` into the shared repository config. No bug report was filed; that is the owner's decision. The kit no longer depends on it.
- Not part of this release: a planner for the scout turn budget and richer per-stage observability. Both are analysed in `audit-reports/scout-turn-budget-analysis-2026-10-17.md`.

## [0.21.2] - 2026-10-17

### Fixed
- **One failed task no longer ends the whole review.** OMP flags a whole native `task` call as an error when any child fails, and the gate used to treat that as final: a single failed scout among 212 discarded about 80 minutes of completed work and every later dispatch was rejected. Results are now matched to tasks by identity and judged one by one. Completed tasks are kept, and only the failed ones are dispatched again, once. A second failure of the same task ends the review exactly as before. The orchestrator's own failure, an error flag with every task result intact, and a verifier that omits an authoritative disposition remain final. A scout whose report leaves obligations unresolved or claims foreign paths is judged per scout and retried alone instead of failing the final merge. OMP returns a task dispatched again under the next free id (`Scout3-2`, per `OutputManager.allocate`); the gate recognizes that id for its own task only, never for another planned task of the same call.
- **The first failure is the one reported.** The gate checked a dispatch's fields before checking whether the review had already failed, so a model's malformed follow-up dispatch ("Review tasks must inherit native model and agent output policy") masked the real cause. A failed review now answers every later dispatch with `Review already failed (<cause>)`, and a completed stage answers `already complete`.
- **The report says why a native batch ended.** Before, the cleanup of the session directory removed the only record, and the report ended with a bare "Native review batch incomplete". Gate events now carry the failing stage and reason, a bounded list of failed tasks (exit code, aborted, truncated, errored; never provider or model text), the retried tasks, and the dispatch rejections, and the adapter appends them to the review output as `Review stage failures`, `Native task failures`, `Native task retries` and `Gate rejections`.

### Verification
- `npm test` in a clean export of the index: 1185 pass, 0 fail, 44 skipped live checks; `npm run check` passes.
- Mutation gate: 641/641 curated mutants killed by a deciding assertion (32 new, 4 workers).
- The release's own pre-commit review exposed the re-issued id and a scout ownership violation (3 of 12 scouts reported claims outside their paths) in the first draft; both are covered by regression tests, and the failed review's report now names the stage, tasks and reasons.

### Notes
- Scout count and scope planning are unchanged. A measurement of the 212-scout diff showed that 90% of import edges between changed files cross scout boundaries and that capping the count alone does not change that, so no cap was introduced. 5.5 MB of the 8.4 MB diff was binary fixtures, which is what inflated the byte-based count.

## [0.21.1] - 2026-10-14

### Fixed
- **Native task-role identity.** The dispatcher, health probe, verbatim re-emission and all four review agents select OMP's existing `@task` role, preserving its configured models, effort, overrides and fallback chain without changing user settings.
- **OMP 18.10.4 structured completion.** A temporary per-attempt config overlay enables native `task.structured` for gated review children. Agent-owned schemas and `yield` remain authoritative; plain-text or fenced JSON is not accepted as stage completion. Native `solutionSpace` assignment metadata is preserved when the gate rebuilds tasks.
- **Blocking verifier evidence survives contradictory synthesis.** A complete, successful, invocation-bound verifier result can be serialized into a strict BLOCK envelope when synthesis incorrectly emits PASS. Actual nonzero exits, timeouts, missing stages and invalid evidence still fail closed.
- **Verifier BLOCK remains terminal in production output.** A provenance-validated repair quotes diagnostics before its envelope and final BLOCK marker, preserving the original child stderr separately. Combined-output parsing cannot turn confirmed findings into a permissive marker re-emission; the full workflow is regression-tested for empty and marker-bearing stderr in source and bundle.
- **Inferred max-time expiry forbids substantive repair.** Verifier BLOCK reconstruction checks the adapter's inferred timeout as well as explicit child timeout flags. Source and bundled regressions combine empty-output expiry, invocation-bound artifact recovery and completed verifier evidence, while retaining the ordinary non-timeout recovery control.
- **Bounded scout completion.** Hypothetical external consumers remain disclosed unknowns after completed snapshot inspection; only concrete unfinished mandatory inspection belongs in `completion.unresolved`.

### Verification
- Current OMP 18.10.4 native matrix: 23/23. The release gate additionally requires captured native dispatch guidance, task-role outage remediation and catalog-presence regressions; every curated mutant remains mandatory, with assertion-only kill accounting.
- Live controls through the user's unchanged `@task`: a vacuous test yields a substantive P2 BLOCK and a clean public CLI yields PASS. Review acceleration is not claimed: the completed comparisons did not establish a quality-preserving speedup.

## [0.21.0] - 2026-10-13

### Added
- **Native review stage gate.** The review child validates exact planned scout and hunter task identities before native OMP dispatch, collects every mandatory result, and rejects incomplete, aborted or invalid stages independently of the final model report. Native flat calls are supported when `task.batch` is disabled; user models, fallbacks and concurrency remain unchanged.
- **Specialist-owned output contracts.** Scouts, hunters and the verifier declare native output schemas, yield one complete result and have bounded invalid-submission recovery. Stage diagnostics distinguish useful completion time from deferred cleanup and count repeated read ranges without logging raw file content.
- **Scoped scouts for independent changes.** A deterministic path/import grouping seed keeps related source and tests together, without merging unrelated contracts solely through a common tests directory. Scoped reports merge only after every ownership obligation has completed with substantive discovery.

### Changed
- **Mutation checks use four asynchronous workers, pristine reusable copies and calibrated leaf-test selectors.** Process/timing-sensitive suites run exclusively. The development gate requires Node 22+ for precise nested selection; the plugin runtime remains Node 18+. Missing/stale selectors and infrastructure failures block, and only deciding assertions with a green baseline count as kills.
- **Scout baselines are historical evidence unless the whole staged snapshot is unchanged.** Agent metadata, not task-name suffixes, identifies scout artifacts. Snapshot bytes, paths and modes bind reuse, and truncated baselines explicitly require revalidation. Per-scope dependency reuse is not claimed.
- **Shared snapshot input replaces duplicated inline diff bodies in normal reviews.** Agents read the authoritative staged diff from snapshot files; the model orchestrator and semantic synthesis remain in place.

### Fixed
- **Review-child agent discovery cannot be shadowed by an older installed plugin.** Gated reviews disable ambient extension discovery only in the child, then load the explicit gate and its plugin catalog. User model roles, fallbacks and configuration remain unchanged.
- **Damaged report delivery can recover without another model call.** Recovery requires one completed reviewer-kit artifact bound to the current invocation and matching its native yield payload. Ambiguous artifacts, nonzero exits and substantive BLOCK output cannot turn into approval.
- **Verifier conclusions cannot disappear into PASS synthesis.** Authoritative hunter outputs and previous findings are passed to verification; omitted or duplicate dispositions block. Confirmed findings and harness-coverable coverage gaps reject contradictory PASS output.
- **Copied completion paths do not make an empty scout successful.** Scope completion also requires discovery results, the owned changed-path manifest and inspected inputs; legitimately non-coverable scopes retain their deciding evidence.
- **Excluded worker checkouts are left alone by superseded-review maintenance.** The stopper applies the existing target skip policy before process inspection or termination, matching setup and healing exclusions.
- **Red-proof execution builds the reverted snapshot in both implementations.** The control run preserves staged test changes while reverting source, instead of losing execution evidence to an undefined snapshot variable.

### Verification
- Production contracts and nested native task hooks are exercised by a free offline OMP transport, including native concurrency, flat mode, confirmed findings, coverage gaps, omitted outputs and previous-round dispositions. This does not claim remote-provider, OAuth, LSP or live semantic performance validation.

## [0.20.3] - 2026-10-11

### Fixed
- **The canonical thin runner no longer produces a newer-runner warning.** Installer status recognises the exact canonical stub as current rather than comparing its deliberately high version with the algorithm release. A genuinely newer noncanonical runner remains protected from downgrades and still produces the warning.
- **Timed-out execution commands terminate their child processes.** The modular execution adapter now uses the same process-tree termination as the review adapter instead of calling `require()` inside an ES module on Windows. Both modular and bundled execution commands start a separate process group on POSIX so descendants are terminated together. This only bounds opt-in execution commands, not full reviews.
- **Modular execution reports its measured duration.** Its result now carries `durationMs`, matching the bundled runner and preserving execution evidence timing.

## [0.20.2] - 2026-10-10

Review reports leave the repository, and a guard that denies the reviewer's shell command no longer fails the review. Before this release, the reviewer wrote a durable copy of its report through a bash heredoc, and an omp-spec-kit guard denied that command whenever it named the spec folder; the reviewer then yielded the denial instead of the report and the commit was blocked as a review failure.

### Changed
- **Review reports live outside the repository.** Each report is saved to `~/Documents/omp-reviewer-kit/<repository folder name>/<timestamp>-<diff-hash>.md`; The repository folder name is the directory name plus a 12-character hash of the absolute path, so checkouts that share a directory name never share a folder. `OMP_REVIEW_KIT_REPORTS_DIR` moves the root. The verdict line, the verdict cache and `/reviewer-kit:status` carry the path. Repositories no longer get a report file per review; run telemetry and the verdict cache stay in `audit-reports/commit-reviews/`.

### Fixed
- **A review no longer fails when a guard denies its report write.** The reviewer's durable copy was a bash heredoc, and a spec-write guard in omp-spec-kit denied any shell command that names the spec folder. A report quoting spec paths was denied, the reviewer yielded the denial instead of the report, and the commit was blocked as a review failure.

### Removed
- **The reviewer no longer writes a durable report copy.** `OMP_REVIEW_KIT_REPORT_PATH`, its bash-heredoc exemption for project guards, and the `reviewer-kit-report-*.md` copy are gone. The orchestrator yields its report; the runner stores it and recovers the text from the task session artifact when the dispatcher output loses it.

## [0.20.1] - 2026-10-10

The vendored runner stays the thin stub. Before this release, an installer from 0.19.x found the stub's first line without a version number and wrote the whole review algorithm over the stub, and the 0.20.0 installer wrote the stub back, so the file flipped between the two.

### Added
- **A newer plugin stops superseded live reviews.** Installing a newer plugin stops live review runs whose runner is older than the installed plugin, when the new plugin first starts (session start in Claude or OMP) and through `scripts/stop-superseded-runs.mjs` (`--dry-run`, `--json`). Quiet runs on the current runner are only reported, never stopped by a timer; finished runs and runs on the current or a newer runner are never touched; a run whose process cannot be verified is listed as unverified and not killed. `OMP_REVIEW_KIT_STOP_SUPERSEDED=0` disables only the automatic stop at session start. The stopped review's commit is blocked and must be committed again for a review on the new runner. The stop does not run inside `omp plugin install`, because Bun does not run install scripts.
- **Runs record their runner version.** Each run record carries `runnerVersion`, the version of the runner the review ran with.

### Changed
- **The thin stub carries a version above every algorithm release.** `templates/review-kit/run-review.mjs` opens with `// omp-reviewer-kit runner v1.0.0`, so an installer that predates the stub keeps it instead of copying the algorithm over it. `check-layout` fails when the stub's version does not outrank the algorithm's marker, so a future algorithm release that reaches the stub's version forces a new stub version.

### Fixed
- **Test runs no longer rewrite registered repositories.** `npm test` and `npm run test:mutation` keep review run records and the target registry in throwaway folders. A test that started a session used to heal the user's registered repositories with the kit's own stub.
- **Worker checkouts are never written.** Repositories inside an `omp-tasks` folder (disposable checkouts of the task runner) are refused by setup, skipped by the sync, the automatic heal and the session-start repair, and never registered. The automatic heal now honours the same skip list as the sync (`tp-*`, the release checkout).
- **The mutation gate does not count a timeout as a kill.** `npm run test:mutation` allows each mutant's tests 120 seconds; it allowed 15, less than the suites that start real processes take on Windows, so a timeout looked like a kill. A mutant whose run still reaches the limit is reported as a survivor, so 100% means every mutant made a test fail.

## [0.20.0] - 2026-10-08

Hook updates no longer need a hand-kept list. Before this release, every change to `templates/githooks/pre-commit` required adding the previous template to `LEGACY_HOOK_TEMPLATES` by hand, or repositories on the old hook stopped receiving new runners. A commit review can also be followed while it runs, from a shell, from OMP, or from Claude Code.

### Added
- **Review progress for agents and people.** Each commit review writes its own run record, `~/.omp/review-kit-runs/<runId>.json`, so reviews running at the same time (in one repository, or in several sessions) no longer overwrite one shared status file. `scripts/review-progress.mjs` lists and follows the records (`--mine`, `--all`, `--run`, `--follow`, `--commit`, `--json`) without changing anything. `/reviewer-kit:progress` shows the active repository's runs in OMP, and the Claude Code plugin adds a `review-progress` skill plus a line of session context when a run needs attention. A run with no activity for `OMP_REVIEW_KIT_QUIET_MS` (default 10 minutes) is reported as quiet and is never stopped. When a review starts, the hook prints its run id, the command that follows it, and how many other live reviews the repository has.
- **Session tag on runs.** The Claude Code SessionStart hook exports `OMP_REVIEW_KIT_RUN_TAG` through `CLAUDE_ENV_FILE`, so `--mine` lists the reviews of commits made in that session.

### Changed
- **The vendored runner is a thin stub.** `.omp/review-kit/run-review.mjs` is now the same few lines (`templates/review-kit/run-review.mjs`) in every repository. It runs the algorithm of the installed OMP plugin with the same arguments, forwards the exit code, and fails closed with `reviewer-kit INFRA_ERROR` when no plugin is installed. Repositories no longer carry a copy of the review logic, so an older copy can no longer disagree with the plugin about its version. A repository that still holds a 0.19.x runner is updated by `setup`, `sync-targets --apply`, or the session-start healing; the replacement is the plugin's own file and is left out of the review like the hook.
- **The kit repository keeps no mirror of the algorithm.** `scripts/run-review.mjs` is the only copy of the algorithm, `.omp/review-kit/run-review.mjs` is the stub, and `check-layout` requires the vendored copy to match the stub and the algorithm to carry its version marker. The vendored-file exemption compares against the stub of the installed plugin.
- **The hook template carries a self-verifying marker.** Line 2 of `templates/githooks/pre-commit` is `# omp-reviewer-kit hook v0.20.0 body-sha256:<digest>`, and the digest covers every other line. A hook whose marker matches its body is the kit's own whichever release wrote it, so later template changes reach every repository without editing any list. A hook whose body was edited while keeping the marker is still a conflict. `node scripts/stamp-hook.mjs` writes the marker after each template edit, and `check-layout` rejects a template whose marker is missing, stale or wrong.
- **A hook from a newer kit release is never downgraded**, the same rule that already protects a newer runner.
- **The kit repository runs `scripts/run-review.mjs` directly** instead of first copying it over `.omp/review-kit/run-review.mjs`, so the template body no longer depends on the copy. Consumer repositories are unchanged: they keep running their vendored copy.
- Hooks from releases 0.1.0 to 0.3.x, 0.4.0 to 0.12.x and 0.13.0 to 0.19.1 are recognised through frozen digests (`LEGACY_HOOK_DIGESTS`), one per template revision; their files live in `tests/fixtures/hooks/`. The list is never extended: every release from 0.20.0 carries a marker.

### Fixed
- **Risk stage and heartbeat.** Hunter lanes that OMP dispatches as `ReviewerKit.HunterS1` or `ReviewerKit.HunterS2` were not recognised, so a review in its risk stage kept showing the stage it had last been recognised in. The progress heartbeat also rewrote the status without the stage. Both are fixed.
- **The review reads the staged diff whatever the git display settings.** A committer's `color.diff=always` put escape codes into the diff a review read and hashed, and `diff.mnemonicPrefix` changed the `a/` and `b/` prefixes of the staged diff. The staged diff now uses fixed prefixes without colour, and `--commit` computes its hash the same way.
- **The OMP warning about a failed MCP server no longer hides the verdict.** OMP can print `Warning: MCP server "…" failed to connect` on stderr after the verdict line. That line was read as the last line of the output, so a PASS or BLOCK became a missing-marker BLOCK. The reviewer's stderr sanitizer now drops that line.
- **The registry heal never replaces a hook from a newer kit release.** `sync-targets --apply` judged the hook without a version, so it overwrote a newer hook. The hook is now judged by its own marker, as the installer judges it.
- **The run-record sweep removes only kit records.** It removed any old finished JSON file in the runs folder; it now removes only files with the run-record schema.

## [0.19.1] - 2026-10-08

### Fixed
- **Automatic propagation skipped repositories that run another tool's hook.** A `pre-push` (or any other) hook in `.githooks` next to ours made `setup` refuse the repository as a conflict even when `core.hooksPath` already pointed at `.githooks` and ours was the current pre-commit, so its runner was never refreshed. Other tools' hooks now count as a conflict only while `core.hooksPath` is not yet `.githooks`, that is, only when setting up would start running them.

## [0.19.0] - 2026-10-07

Automatic runner propagation. A new release used to reach only the repository a session happened to be in; every other repository kept a stale vendored runner until someone ran `scripts/sync-targets.mjs` by hand. The kit now keeps itself rolled out.

### Added
- **Target registry.** Every repository where the hook is set up is remembered as one small file in `~/.omp/review-kit-targets.json.d/`, next to the owner-edited `~/.omp/review-kit-targets.json` that the kit only reads (`OMP_REVIEW_KIT_TARGETS` overrides the path; `sync-targets` reads both). `tp-*` and the release checkout are never registered (the same skip list as `sync-targets`), nor are repositories under the OS temp directory, nonexistent paths or duplicates; the registry holds about 200 entries at most. One file per repository means sessions registering at the same time cannot drop each other's entry
- **Healing at session start.** When a session starts, in the OMP extension and in the Claude Code SessionStart hook, every registered repository whose installed hook or runner went stale is repaired by the same `setup` the session would run in it, within a time budget. A repository that is not stale, never installed the hook, carries a foreign hook, or has a runner newer than the plugin is left alone, and an entry that stopped being a Git repository is dropped. The Claude Code hook also repairs the current repository instead of only reporting it. `OMP_REVIEW_KIT_AUTO_SYNC=0` turns all of it off.
- `/reviewer-kit:doctor` reports how many registered repositories are stale.

### Changed
- `isSkippedTarget` moved to `src/domain/target-policy.mjs`, shared by `sync-targets` and the registry.
- Healing only copies the runner and hook; a repository that tracks them sees ordinary modified files and commits them through its own hook, where the vendored-file exemption leaves them out of the review.


Review speed. A hook review round took one to one and a half hours; measured over 535 finished runs, a stage lasts (model turns) x (about 100 seconds per turn), so this release cuts turns, repeated work and the biggest stage instead of touching models.

### Added
- **Stage statistics in the run telemetry.** Each attempt records a `stage_stats` event with, per stage (scout, hunter, verifier, orchestrator), the model turns, tool calls by kind, span, turn-gap median/p90/max and the model, read from the session transcripts before the per-attempt session directory is removed. `npm run analyze-review` prints it, so slow stages no longer have to be guessed.
- **Deterministic context pack for the scout.** The runner builds a pack from the staged snapshot (changed files with +/- counts, changed symbols with who references them across the snapshot, a test-file mapping) into a per-run file next to the report and names it in the prompt; the scout starts from it and is told to finish in one parallel batch plus at most one gap batch instead of about 30 tool calls. The file is removed with the run (`context_pack_built` telemetry).
- **Scout baseline across rounds.** The scout's `coverage_map` and waived items are read from the session artifacts and stored with the BLOCK round; the next round's scout gets a `SCOUT BASELINE` block, keeps entries that are untouched by the delta and covered, and re-derives the rest. This stops the map from being rebuilt differently every round, which kept finding one or two new coverage items per round. A BLOCK without a fresh scout report carries the earlier baseline on.
- **Hunter shards for large diffs.** A `full`-profile diff above `OMP_REVIEW_KIT_SHARD_BYTES` (default 40000, `0` disables) is split into up to `OMP_REVIEW_KIT_MAX_SHARDS` (default 3) groups of files, a source file staying with its tests, and the orchestrator runs one correctness hunter per group in parallel, with one shared digest and `correctness-s<shard>-<ordinal>` candidate ids, then merges the lists for the verifier (`hunter_shards_planned` telemetry).

### Changed
- In the kit repository the self-hosted `.omp/review-kit/run-review.mjs` is left out of the reviewed diff when it equals the staged `scripts/run-review.mjs` (same mode rules and CRLF normalisation as the vendored-file exemption), cutting the diff by about a tenth.
- The scout, hunter and verifier agents must not run the project's test, build, lint or mutation suites; the dispatcher runs them and supplies the execution evidence. Hunters used to spend two to four minutes on `node --test`.
- `getStagedDiff` now always issues one `git diff --cached --raw` listing before the diff call.


### Fixed
- The review hook of a target repository no longer reviews the vendored kit files. A staged `.omp/review-kit/run-review.mjs` or `.githooks/pre-commit` that is byte-identical (line endings aside) to the copy in the installed OMP plugin is left out of the reviewed diff, and a commit made only of such files is skipped. Before, the changed runner was reviewed as the committer's code and blocked on "required test coverage" because the kit's tests live in the kit repository, so the documented rollout (`sync-targets --apply`, then commit through the target's own hook) could not pass in a repository with its own test harness. A hand-edited copy, or any doubt (no installed plugin), still goes through review.
- A verdict-cache hit now ends the delta-round chain like any other PASS; before, a superseded BLOCK round stayed active and the next different diff was reviewed as "round 2" with the old findings.
- `addedLinesByFile` no longer reads an added line that starts with `++ ` (a diff line `+++ …`) as a file header once a hunk has started, which produced a bogus path in the round delta.
- The round chain still carries at most 20 findings, but the prompt now says how many confirmed findings the list omits and that they stay binding (`findingsTotal` is stored with the round).

## [0.17.1] - 2026-10-04

### Fixed
- A completed review no longer fails with `execution_failure` ("full report unreadable; durable report not found") when the dispatcher output is truncated and a project guard denies the reviewer's bash report write. The review child now runs with a per-attempt `--session-dir`, and the runner recovers the complete task result from the persisted task artifact (`report_artifact_recovered` telemetry) whenever the dispatcher output lacks a verdict marker or carries an `execution_failure` envelope. The recovered text still goes through the fail-closed verdict and envelope validation.

### Changed
- The per-run report path is exported to the review child as `OMP_REVIEW_KIT_REPORT_PATH`, and the reviewer's write to it is best-effort (no retry or workaround when denied). README documents the narrow exemption projects with deny-first command guards should add.
- Orphan `reviewer-kit-session-*` directories from crashed runs are swept with the existing TTL/owner-pid rule.

## [0.17.0] - 2026-10-04

### Changed
- **The Claude Code plugin is now a thin shell over the OMP plugin** (`claude-plugin/`, about 20 KB; installing the old root-sourced plugin from a working copy cached 3.9 MB, 1.9 MB of it tracked files). It ships a manifest, a SessionStart hook, four commands, and `bridge.mjs`; the runner, the hook installer, and the hook template come only from the installed OMP plugin, so a repository's single git hook has one owner (`PluginInstallerService`). `.claude-plugin/marketplace.json` now points its source at `./claude-plugin`; the root `.claude-plugin/plugin.json` and `commands/review.md` are gone, and `package.json` `files` no longer lists them.
- `/omp-reviewer-kit:review` runs `<repo>/.omp/review-kit/run-review.mjs`, the very file the git hook executes (previously a separate copy from the plugin cache), after an idempotent setup, so `/review` and the following commit agree on the runner version and a PASS is served from the verdict cache.

### Added
- `/omp-reviewer-kit:install-omp`: checks for `omp` and for the OMP plugin first, then installs only what is missing, after an explicit confirmation (the command carries no tool pre-approval, so Claude Code shows the exact command; without `--yes` it only prints the plan). Order of preference: `bun install -g @oh-my-pi/pi-coding-agent`, then the official install script; the plugin is pinned to the Claude plugin's version tag. Logging in and choosing models remain OMP's business.
- `/omp-reviewer-kit:setup`, `/omp-reviewer-kit:doctor [--probe]`: delegate to the OMP plugin's installer and diagnostics (hook state, versions, optional one-request model check). The SessionStart hook is silent when healthy and otherwise adds one context line (OMP missing, plugin outdated, hook missing, hook conflict); it never installs or changes anything.
- Runner version marker: `scripts/run-review.mjs` starts with `// omp-reviewer-kit runner vX.Y.Z`, enforced against `package.json` by `npm run check`. The installer (`PluginInstallerService`, new `runnerNewer` status field) and `scripts/sync-targets.mjs` never overwrite a vendored runner that is newer than their own, so two install channels can no longer roll each other back.
- `npm run check` also verifies the exact file set and size (< 100 KB) of `claude-plugin/` and version synchronization of both Claude manifests.

## [0.16.0] - 2026-10-03

### Added
- Envelope repair: a BLOCK whose rejection envelope is missing or malformed gets one bounded no-tools verbatim re-emit. The repaired output is accepted only when it is again a BLOCK with a valid non-failure envelope; a re-emit that flips to PASS, fails, or still lacks an envelope keeps the original failure, so a repair can never downgrade a BLOCK. Telemetry `reemit_recovery` gains `mode` (`missing_marker`|`envelope_repair`).
- PASS verdict cache: a PASS is reused when the staged index tree (`git write-tree`) and the diff hash are both identical to an earlier PASS (merge, cherry-pick, amend, retried commit), so the reviewer is not invoked again. The hit is honored only when the referenced report still exists inside the repository with the same diff hash and `result: PASS`, and is at most 14 days old. BLOCK is never cached. New `VerdictCachePort`, `FileSystemVerdictCacheAdapter`, `GitPort.getIndexTree`, event `verdict_cache_hit`; `OMP_REVIEW_KIT_CACHE=0` disables it. The index lives in `audit-reports/commit-reviews/verdict-cache.jsonl` (ignored by default).
- Delta review rounds: after a BLOCK with confirmed findings or coverage gaps, the next review of the same repository (different diff, within 12 hours) receives a `PREVIOUS ROUND` block with those findings and the lines added since. The verifier must decide fixed/still-present for every previous finding (still-present stays confirmed and blocks); new P2 candidates must be rooted in the round delta, new P1 candidates stay admissible anywhere. A PASS ends the chain, an infrastructure failure leaves it intact. New `RoundStorePort`, `FileSystemRoundStoreAdapter` (`audit-reports/commit-reviews/last-block.json`), `ReviewRound`, event `review_round_context`; `OMP_REVIEW_KIT_ROUNDS=0` disables it. Trade-off: a pre-existing P2 that round 1 missed and that sits outside the round delta no longer blocks a later round.

## [0.15.0] - 2026-10-03

### Added
- Claude Code plugin (`.claude-plugin/`, `commands/review.md`): `/review` runs the same fail-closed runner (the git pre-commit hook remains the only enforcement point). `agents` is pinned to `[]` so OMP agent frontmatter is not loaded by Claude Code.
- `scripts/sync-targets.mjs`: dry-run table of runner and hook hashes across target repositories (`~/.omp/review-kit-targets.json` or explicit paths), `--apply` copies; `tp-*` and `omp-reviewer-kit-release` are always skipped.

## [0.14.0] - 2026-10-03

### Changed
- **BREAKING: reviewer-kit no longer chooses, passes, or falls back between models.** OMP is the user's configured tool: login, the default model role, `modelRoles`, `retry.fallbackChains`, and `modelFallback` live in OMP, and the review child and all agents inherit them. The child is spawned without `--model`/`--thinking`. Removed: `OMP_REVIEW_KIT_MODEL`, `OMP_REVIEW_KIT_FALLBACK_MODELS`, `OMP_REVIEW_KIT_MAX_FALLBACKS`, `OMP_REVIEW_KIT_PROBE_TIMEOUT_MS`, `OMP_REVIEW_KIT_QUOTA_STALL_MS`, `OMP_REVIEW_KIT_EFFORT`, the in-kit fallback chain, per-model probes, role resolver, and the quota-stall watchdog. `OMP_REVIEW_KIT_MAX_TIME` stays as an opt-in child-side bound.
- `agents/*.md` no longer pin `model:`; subagents inherit the user's default role. Note `agentModelOverrides` in `~/.omp/agent/config.yml` still wins.
- `formatProviderOutageError(lastStderr)` now takes only the last provider error and points at the OMP configuration. `modelsTried` is always empty; `review_chain` telemetry records `preflightTimeoutMs`/`maxTime`/`skills`.

### Added
- **Fast preflight**: one short model-less health call (`OMP_REVIEW_KIT_PREFLIGHT_TIMEOUT_MS`, default 90000) runs before the four stages. If OMP cannot answer (no login, dead provider, exhausted quota with no configured fallback) the commit is blocked in seconds with an actionable infrastructure message instead of after a full review. Healthy = exit 0 with an answer. New `preflight_started`/`preflight_finished` events; `analyze-review-run` reports them.
- A hard OMP child crash (Windows `0xC0000409` / `-1`) with no output is re-run once.

### Fixed
- Verdict parsing tolerates the OMP epilogue tail and the `Working...` progress line; snapshot leases use strict identity (commit 359803f, previously unreleased).

### Migration
Remove the deleted `OMP_REVIEW_KIT_*` model variables from shells, CI, and project instructions; configure models and fallbacks in OMP. Update the globally installed plugin so the agents stop pinning `@slow`/`@smol`.

## [0.13.0] - 2026-09-30

### Added
- **Review profiles (`full` / `spec-docs`)**: the runner now classifies every staged path deterministically (`executable`, `test`, `prompt`, `spec`, `docs`, `config`, `data`) into `.review/file-classes.json` (`file-classes@1`, per-path class + staged-content SHA-256) and states the profile on the `Review profile for this diff:` prompt line. Diffs with zero `executable`/`test` files (docs, specs, agent/skill prompts, configs, audit data) run a reduced review — scout without `coverage_map`, one `content-risk` hunter lane (secrets in text, doc-vs-code contradictions, dead links/commands/steps, fabricated numbers, prompt-contract drift), verifier only when candidates exist, and no coverage machinery — instead of the full risk-lane pipeline. Confirmed content findings still BLOCK via `confirmed_findings` (`defect_class: "content-risk"`); the `coverage_required` envelope is never emitted under `spec-docs`.
- **Deterministic snapshot reuse**: identical staged content (same diff bytes, e.g. re-running a commit after a `--no-verify` bail or a hook retry) reuses the content-addressed snapshot directory (`reviewer-kit-snapshot-<diffHash24>`) instead of re-materializing the whole index; cached copies are verified by byte-comparing `.review/diff.patch` and pruned past 5 entries or 7 days.
- **Live stage progress + per-stage receipts**: `last-run.json` now carries `stage` (`scout`/`risk`/`verifier`/`synthesis`), `stagesCompleted`, and a `stageHistory` timeline, derived from the child OMP log (`Configured subagent`/`subagent launch timing` events) — the outer runner stays stage-agnostic while `/reviewer-kit:status` and Git hook output show where wall time actually goes.
- **Risk-lane configuration (`OMP_REVIEW_KIT_LANES`)**: stage 2 now spawns one `review-risk-hunter` per lane named in a comma-separated allowlist over `correctness|security|content-risk`. Unset, the `full` profile runs the correctness lane only (the security lane is opt-in); `OMP_REVIEW_KIT_LANES=correctness,security` restores the classic two-lane stage 2. Unknown lane tokens fail closed with an actionable error.
- **README badge**: every completed review writes `audit-reports/review-badge.json` (shields.io endpoint payload: verdict + duration) and `review-badge.full.json` (`review-badge@1` side-car: runId, diff hash, profile, stage trail, models tried). The README renders the badge from the committed endpoint file — it reflects the previous run's verdict by design.

## [0.12.7] - 2026-09-30

### Changed
- **Review child lists only the plugin skills and plugin-named skills** (`OMP_REVIEW_KIT_SKILLS`): the skill catalog is resent with every request of every stage (orchestrator, scout, hunters, verifier), and an autolearn-grown store of ~480 managed skills made the base request ~213KB before any diff content (measured with `omp -p` on `@slow`: 213KB full catalog vs ~92KB filtered; a `review-finding-verifier` sub-agent's first request 220KB → 85KB, so the filter is inherited by sub-agents). The review child now passes `--skills=multi-stage-review,reality-first-review,range-audit,slop,*reviewer-kit*,*review-kit*` by default (estimated ~-33% request bytes per review from the ~360KB average request, lower prefill latency, and no skill-discovery delay at child start, which was observed taking >10s with the full store). The four plugin skills are always included, because the orchestrator autoloads the protocol skills and a filter that hides them empties the catalog (commit-review finding: `skill://` reads throw on an empty catalog). `OMP_REVIEW_KIT_SKILLS` is a comma-separated list of extra globs added to them (invalid lists fall back to the default extras); `all` (any case, anywhere in the list) restores the full catalog. No model, effort, stage, or verdict semantics change. Projects whose domain skills do not match the default extras should list them in `OMP_REVIEW_KIT_SKILLS`.
- `review_chain` telemetry records the effective selection as `skills`.

## [0.12.6] - 2026-09-29

### Fixed
- **Quota-stall watchdog could be starved by retry chatter** (found by the commit review of the v0.12.5 runner): a persistent refusal whose retries each logged a request line counted as "progress" and disarmed the watchdog forever. Recovery now requires new main-flow log lines to outnumber new refusal lines within the stall window (`childLogActivity` replaces `childLogProgressCount`); a request+refusal retry storm is killed.
- **Stale-run sweep missed pid-less live states**: `started`/`executing` carry no attempt pid and `probing`/`reemitting` were absent from the live-state set, so a killed run in those phases left `last-run.json` permanently live. `RunTelemetry` now stamps `runnerPid` (the hook runner's pid) on every last-run doc; the sweep and `reconcileLastRun` check it (falling back to `pid`), and `probing`/`reemitting` are live states.

## [0.12.5] - 2026-09-29

### Fixed
- **Quota-stall watchdog killed healthy reviews after one recovered provider error**: a single warn line such as `agent turn ended with provider error` (e.g. a socket error) armed the watchdog, and with no stdout for `OMP_REVIEW_KIT_QUOTA_STALL_MS` the whole review was killed even though the child log showed sub-agents still working (incident: tokenplan run 2026-09-29T05-10-19, devin/swe-2, killed while the Verifier sub-agent was starting). The kill now also requires that the child log showed no new main-flow lines (neither title-generator nor refusal lines) since arming; a recovered error followed by progress disarms, while refusals with no progress still kill. New `childLogProgressCount`; regression tests use a fake child log.

## [0.12.4] - 2026-09-28

### Fixed
- **Coverage gate blocked document HTML for untested viewer chrome**: the `coverage_required` gate (v0.12.0) treated `test_harness` as repo-global, so an inline TOC scroll-spy `<script>` in a standalone spec HTML produced a blocking gap even though no runnable harness covers repo-root spec pages, and the verifier had no contractual ground to reject it (incident: tokenplan `telegram-bot-spec.html`, 2026-09-27; identical script already shipped untested in `index.html` and `billing-spec.html`). The scout now excludes harness-uncoverable code from `coverage_map`, and the hunter skip list plus verifier rejection grounds cover two new cases: no runnable harness exercising the file's class/runtime (a repo-global harness that cannot reach it counts as absent) and byte-identical copies of already-committed untested code (citation required). Genuine defects in the same code still produce P1/P2 candidates — only the coverage directive is suppressed. ROADMAP Phase 4a tracks the pending per-item harness-schema revision.
- **Killed reviews left `last-run.json` stuck in a live state**: a review process terminated mid-attempt (SIGKILL/crash) left `last-run.json` at `state:'reviewing'` forever, so status surfaces kept reporting a live review. `RunTelemetry` now tombstones the previous live doc at construction — appending a `run_abandoned` event to `runs.jsonl` and rewriting the stale doc to `state:'interrupted'` — before the new run's own writes land; `reconcileLastRun` covers every live state (`started`/`executing`/`reviewing`/`working`/`response`/`probe`), not only `reviewing`.
- **Analyzer stage rows showed phantom uniform ~7.0m durations**: `analyze-review-run.mjs` paired each `subagent launch timing` record (which is emitted at task finish, not dispatch) with a *deferred* `Session exit recorded` cleanup that fires ~420s later, producing identical 7.0-minute rows that look like timeouts. Stages are now paired dispatch → finish via `Configured subagent runtime model fallback chain` → `subagent launch timing`; per-agent model/thinking-level/message spans are read from `%TEMP%/omp-task-*` transcripts attributed by attempt window, repo cwd, and diff hash; `run_abandoned` runs render as `ABANDONED` in `--all`.

## [0.12.3] - 2026-09-23

### Fixed
- **Quota-stall watchdog killed healthy reviews on title-generator noise**: `childLogHasQuotaSignal` scanned the whole child-log tail, so `title-generator` 403 `FreeTierError` / 429 `FreeUsageLimitError` lines armed the watchdog even while the main review flow streamed normally (observed 2026-09-23: pids 46340/79756/27104/58628 stall-killed with zero main-flow provider errors). Child-log lines containing `title-generator` are now stripped before the quota-signal test; main-flow provider errors still arm the watchdog.

## [0.12.2] - 2026-09-19

### Fixed
- **`/slop` turn prematurely aborted by session dispose**: `pi.sendUserMessage` is fire-and-forget in the `ExtensionAPI` contract (returns `void`, wraps `session.sendUserMessage` asynchronously). Calling `waitForIdle()` immediately at 0ms saw an empty `#runningPrompt` and resolved instantly, causing print-mode callers to call `session.dispose()` before the turn started streaming. The handler now polls until `!ctx.isIdle()` (streaming acquired) before awaiting `ctx.waitForIdle()`, ensuring the complete multi-stage audit runs and prints its verdict.

## [0.12.1] - 2026-09-19

### Fixed
- **`/slop` command never reached the LLM**: `pi.registerCommand` handlers return `void` — OMP discards the return value, so the `SlopPrompt` string built by the handler was silently dropped. The handler now calls `pi.sendUserMessage(prompt)`, which routes through `AgentSession.prompt()` and starts a real turn. Tests updated to assert the `sendUserMessage` contract.

## [0.12.0] - 2026-09-19

### Added
- **Coverage-required gate**: changed executable behavior without a covering test now blocks the commit via a new `coverage_required` envelope kind (`review-rejection-envelope@1`) carrying `coverage_items` — each gap names the concrete tests the committer must add: at least one `edge` test per new boundary/default/error path and at least one `mutation` test naming the staged-lines mutant it kills. The scout emits `coverage_map` + `test_harness`, the correctness hunter emits `coverage_gaps`, the verifier confirms `confirmed_coverage_gaps`, and the orchestrator reports them under `### Required test coverage`. Gaps never block when the repository has no runnable test harness (recorded under `### Notes`); confirmed findings take precedence over coverage items when both exist.
- **Native `/slop` adversarial audit**: the slop 2-in-1 audit (parasitic architecture, spec slop, dead checks) is now a first-class review-kit command instead of a user-saved dynamic-workflows script. Three declared agents — `slop` orchestrator (`@slow`, spawns allowlist) → `slop-scout` candidate discovery (`@smol`) → `slop-verifier` adversarial challenge (`@slow`, Anti-Noise Gate + "can it turn red" + grounding filters) — run on the native task tool with `autoloadSkills: [slop]`; `SlopPrompt` builds the `/slop` dispatcher prompt and `SlopReport` renders the `VERDICT:` report in the skill://slop Part V format. Fail-closed: a failed scout/verifier stage emits `VERDICT: ERROR`, never `CLEAN`. Removes the omp-dynamic-workflows dependency and its `thinking.ts` disk-load failure mode.

## [0.11.6] - 2026-09-18

### Fixed
- **O(N) git spawns per commit**: `getSnapshot` ran one `git cat-file` child per tracked file (~20-45ms each — minutes on large indexes, pushing users to `--no-verify`). Now a single `git cat-file --batch` stream reads every blob; `defaultRunner` accepts an optional stdin buffer.
- **Forged verdict markers**: `ReviewVerdict.fromOutput` accepted a `REVIEW_RESULT=PASS` line anywhere in output, and staged content is quoted verbatim into the reviewer report — a planted marker could pass the gate. The marker must now be the last non-empty line; non-terminal markers degrade to `missing_verdict_marker` (fail closed). Envelope pairing uses `lastIndexOf` for the BLOCK line. Prompt and agent contracts updated to require the terminal marker.
- **Provider-refusal retry after marker+stderr noise**: `isModelProviderFailure` now keys on marker *presence* (not verdict validity) before consulting refusal text, so a BLOCK followed by trailing stderr noise is still verdict-shaped and never retried; a `review_failure` envelope with refusal text still retries.

## [0.11.5] - 2026-09-18

### Fixed
- **Quota-stall watchdog never armed after first stdout**: `armQuotaStall` refused to arm once any stdout existed, so a mid-run provider refusal (detected via the child OMP log poller) after any banner left the commit hook hanging forever. The guard is removed; the stall timer is cleared by each stdout chunk, so arming while stdout flows is harmless.
- **Provider-refusal BLOCK never retried**: `isModelProviderFailure` returned `false` on any verdict marker before checking for a provider refusal, so a dispatch failure wrapped in a synthetic `review_failure` BLOCK was treated as a completed review and never fell back. Now a `review_failure` envelope carrying refusal text retries; a `confirmed_findings` BLOCK quoting refusal text still counts as a real verdict.
- **CRLF verdict lines rejected**: `REVIEW_RESULT=(PASS|BLOCK)$` did not match `\r\n` endings, so a reviewer printing CRLF produced `missing_verdict_marker` instead of a verdict.
- **`getHeadFile` swallowed real git errors**: every `cat-file` failure returned `null` ("new file"), silently dropping files from the red-proof reverted snapshot. Only absent-blob errors return `null` now; other failures propagate and skip the reverted run.
- **Signal-killed test commands reported exit 0**: `exitCode ?? (timedOut ? 1 : 0)` mapped a signal death to success. Now `exitCode ?? 1`.
- **Timed-out executions unmarked in the prompt**: staged/reverted evidence lines now carry ` (timed out)` so the reviewer does not read a killed run as a clean pass/fail.
- **Staged executable bit lost in snapshots**: `materialize` now `chmod 0o755`s files staged with mode `100755` (POSIX; no-op on Windows), so test commands that exec staged scripts behave like the real index.
- **Snapshot dirs leaked on SIGINT/SIGTERM**: the signal guard exited before the `finally` cleanup ran. It now accepts a `cleanup` callback raced with the telemetry timeout; the workflow service registers live snapshot dirs for removal.

## [0.11.4] - 2026-09-18

### Fixed
- **Diff path extraction rewritten**: paths now come from each block's `rename from/to`, `copy from/to`, and `---`/`+++` lines (single-path, unambiguous), with the `diff --git` header as last resort for mode-only blocks. The previous header split corrupted paths containing spaces or the literal ` b/` substring.

## [0.11.3] - 2026-09-18

### Fixed
- **Space-containing paths in diff headers**: `diff --git a/<old> b/<new>` headers are now split on the first ` b/` boundary instead of whitespace tokens, so staged paths with spaces no longer corrupt `changed-files.txt`, the dispatcher path list, and the red-proof reverted snapshot.
- **Quota-stall log poller disabled by any stdout**: the poller skipped every tick once the child printed anything, so a mid-run provider 429 (logged only to the child OMP log) after a banner left the commit hook hanging forever. The poller now stays live and only defers while stdout was seen within the last `quotaStallMs` window.
- **`OMP_REVIEW_KIT_EXECUTE_TIMEOUT_MS` parsing**: `Number(...) || 600000` mapped `0`/invalid to the 10-minute default and let negatives arm an unbounded run. Now uses `configuredInteger(..., 0)`: `0` disables, negatives/invalid fall back to 600000.

## [0.11.2] - 2026-09-18

### Fixed
- **Truncated task report recovery**: when the reviewer-kit task result is truncated and its `agent://` URI is unreadable (headless `omp -p` sessions have no artifacts directory), the dispatcher now reads the durable copy the orchestrator writes to `<snapshot>/.review/report.md` before yielding, instead of emitting a review_failure BLOCK on a completed review.

## [0.11.1] - 2026-09-18

### Fixed
- **Chained hook root resolution**: the deployed `.githooks/pre-commit.d/00-omp-reviewer-kit.chain` resolved the repo root as `$hook_dir/..` (= `.githooks`), so `node $root/.omp/review-kit/run-review.mjs` failed with MODULE_NOT_FOUND and fail-closed blocked every commit on adopted repos. Now resolves `$hook_dir/../..`. Covered by a functional test that executes the deployed chain script under a real POSIX shell.

## [0.11.0] - 2026-09-18

### Added
- **Chained pre-commit hook adoption**: when `.githooks/pre-commit` is a foreign hook that invokes the owned entry `.githooks/pre-commit.d/00-omp-reviewer-kit.chain` (literal call or `for`-loop over `pre-commit.d/*`), the installer no longer reports a conflict. It deploys the owned chain entry (execs the review runner) and repairs it on drift, leaving the foreign hook byte-identical. Foreign hooks calling a different entry name or lacking the marker still fail closed as `conflict`. Status reports `hookChained`/`chainedHookPresent`/`chainedHookCurrent`/`chainedHookExecutable` and the status command shows `OK (chained)` only when the entry is present and current.
- **Quota-stall watchdog with outer-chain retry**: when a provider refusal appears in child stderr or the child OMP log tail and no stdout follows within `OMP_REVIEW_KIT_QUOTA_STALL_MS` (default 300000, `0` disables), the runner kills the tree and the attempt classifies as provider failure, so the outer chain starts a fresh session on the next model. stdout progress cancels the watchdog; probes and re-emit passes never arm it. Mid-run 429s (which OMP logs but does not print) are caught via the pid-keyed log tail; the stall marker alone classifies even when accumulated output carries no refusal text.
- **Opt-in child-side review bound via `omp --max-time`**: `OMP_REVIEW_KIT_MAX_TIME` (default off) is forwarded to every full review attempt as a backstop for non-quota stalls. Expiry surfaces as exit-0-with-empty-stdout and flows through the existing missing-marker path fail-closed. The pinned no-runner-timeout contract is intact: with both knobs at defaults the plugin never kills a working child.
- **`stalledOnQuota` / `timedOut` attempt telemetry**: stall kills and max-time hits are flagged in `review_attempt_finished`, and the effective bounds are recorded in `review_chain`, so quota stalls are distinguishable from model-returned-empty.

## [0.10.0] - 2026-09-15

### Added
- **`skill://slop` vendored doctrine**: adversarial architecture, code, and specification audit skill covering parasitic meta-infrastructure detection, spec slop and integrity review, a standalone `VERDICT` report format, and a hook scoping guard restricting the standalone `VERDICT` format to standalone audits (hook reviews keep the `REVIEW_RESULT` contract).

### Fixed
- **Rejection-envelope validator misclassified reviewer failure envelopes**: `scripts/run-review.mjs` required `failure.message` to equal the canned `FAILURE_MESSAGES` string, while the dispatcher contract (`src/domain/review-prompt.mjs`, `agents/reviewer-kit.md`) specifies a non-empty diagnostic. Reviewer-emitted `review_failure` envelopes with descriptive messages were normalized to `malformed_rejection_envelope`, hiding the real failure. The runner now accepts any non-empty message, matching `src/domain/review-rejection-envelope.mjs`.
- **Verdict-marker line splitting tolerated fewer line terminators than the verdict regex**: `ReviewVerdict.fromOutput` accepts `REVIEW_RESULT=BLOCK` followed by a bare `\r` (or U+2028/U+2029), but the envelope evaluator split only on `\r?\n`, so a CR-terminated marker was never found and a valid envelope was reported as malformed. Both copies now split on `/\r\n|[\n\r\u2028\u2029]/`.
- **Live E2E matrix environment**: isolated test profiles now relax `artifactSpillThreshold` and route the review through a session-persistent OMP wrapper (`OMP_REVIEW_KIT_OMP` shim stripping `--no-session`), so `agent://` handles for truncated task-result previews resolve instead of collapsing into fallback `review_failure` envelopes. The default evidence-wording regex also accepts equivalent failure-semantics phrasings (`true by construction`, `red_proof`, `cannot fail`, `vacuous`, `unexercised`, `no test coverage`, `not product`).

## [0.9.0] - 2026-09-15

### Added
- **Anti-neuroslop review contracts**: hardened review prompts and agent contracts based on adversarial review methodology:
  - Six neuroslop forms codified in `skill://reality-first-review` and `skill://multi-stage-review`.
  - The "red question" ("what would have to break for this check to fail?") and vacuum checklist for every staged assertion.
  - The "self-tool rule": queries with zero matches prove nothing without positive controls.
  - `review-context-scout` extracts verifiable `claims` and `declared_checks` from staged content.
  - `review-risk-hunter` performs a mandatory Neuroslop Pass on the correctness lane, producing a `red_proof` candidate field.
  - `review-finding-verifier` adds Neuroslop confirmation, Self-tool audit, and `triage` classification (`lie`, `stale_record`, `disclosed_gap`).
  - `### Notes` report section for non-blocking observations that never interfere with `PASS`.
  - Measurable `### Verified-OK` section requiring concrete counts, paths, and positive controls (bare "looks correct" prohibited).
- **Deterministic suspicion map**: automatically computed from the staged diff by analyzing assert line deltas, deleted test files, and removed test declarations in test files (`src/domain/suspicion-map.mjs`).
- **Opt-in test execution evidence**: optional pre-review check execution (`OMP_REVIEW_KIT_EXECUTE=1`) and red-proof reverted snapshot execution (`OMP_REVIEW_KIT_RED_PROOF=1`) with 2×2 interpretation matrix passed to review agents.
- **Commit-range audit CLI**: `node scripts/audit-range.mjs <base>..<head>` for auditing entire commit ranges for stealth test weakening, deleted assertions, and vacuous checks, with optional LLM exploration via new agent `review-range-auditor` and `skill://range-audit`.

### Changed
- Dispatcher prompt now carries the deterministic suspicion map and optional execution evidence.
- Environment variables added: `OMP_REVIEW_KIT_ASSERT_PATTERNS`, `OMP_REVIEW_KIT_TEST_PATH_PATTERNS`, `OMP_REVIEW_KIT_EXECUTE`, `OMP_REVIEW_KIT_EXECUTE_COMMAND`, `OMP_REVIEW_KIT_EXECUTE_TIMEOUT_MS`, `OMP_REVIEW_KIT_EXECUTE_LINK_DIRS`, `OMP_REVIEW_KIT_RED_PROOF`.
- Extension status bar reflects the `executing: 'running project checks'` lifecycle phase.

## [0.8.0] - 2026-09-15

### Added
- **Verbatim re-emit recovery on missing marker**: when the reviewer output ends without a verdict marker, the adapter issues one bounded no-tools re-prompt asking the model to re-emit its previous answer verbatim, then re-evaluates the full envelope on the recovered output. `OMP_REVIEW_KIT_REEMIT=0` disables the recovery pass.
- **Run signal guard**: `RunSignalGuard` (`src/infra/run-signal-guard.mjs`) records `run_failed`/`interrupted` telemetry when the review process is terminated by a signal, so interrupted runs no longer vanish silently from `runs.jsonl`/`last-run.json`.
- **Stale-reviewing liveness reconcile in status**: `/reviewer-kit:status` reconciles a persisted `reviewing` state against the live child PID and reports it as stale when the recorded process is gone.
- **Dispatcher prompt hardening**: the dispatcher prompt now explicitly forbids wrapping the verdict in JSON and states that the verdict contract takes precedence over conflicting output instructions.

### Fixed
- **stderr `Working...` progress noise**: spinner/progress lines emitted on stderr are stripped from combined output and from stored audit reports instead of leaking into parsed review text.
- **CRLF normalization**: reviewer output is normalized to LF before marker/envelope parsing so Windows line endings no longer corrupt verdict detection.

## [0.7.1] - 2026-09-13

### Fixed
- **Telemetry `effortOverride` honesty**: `review_chain.effortOverride` now records the effective default (`"low"`) when `OMP_REVIEW_KIT_EFFORT` is unset, instead of `null`. Previously the chain-level field reported "no override" even though `applyEffortOverride` applied `low` and the attempt-level resolved model carried `:low` — the field lied about the actual effort used. Verified end-to-end: a seeded-defect run (3 known bugs in a 473-byte diff) found all 3 confirmed findings in 1.8 min on `gemini-3.8-flash:low`, with `effortOverride: "low"` in telemetry.

## [0.7.0] - 2026-09-13

### Changed
- **Default effort is now `low`**: `OMP_REVIEW_KIT_EFFORT` defaults to `low` instead of preserving the configured effort suffix. This halves thinking-block latency on gemini-flash (30–60s → ~15–30s per response). Set `OMP_REVIEW_KIT_EFFORT=high` or `=max` for complex diffs requiring deeper analysis.
- **Scout receives changed paths in prompt**: `ReviewPrompt.forDiff` now inlines `diff.changedPaths` into the dispatcher prompt, and the orchestrator passes them to the scout's task text. The scout no longer reads `.review/changed-files.txt` separately when paths are provided — eliminating redundant inventory tool calls (~3–6 min → ~2 min scout stage).
- **Adaptive hunter budget**: the orchestrator reads scout output and sets the hunter tool-call budget adaptively — ≤5 changed paths and ≤3 relevant consumers → ~15 calls, otherwise ~30. Hunters receive the budget in their task text instead of a fixed ~30.
- **Scout decoupled from `--smol` pin**: the CLI no longer passes `--smol` to pin the smol role to the selected reviewer model. The scout (`model: "@smol"`) resolves to the user's configured `@smol` role (e.g. antigravity) independently of `OMP_REVIEW_KIT_MODEL`, so when the reviewer runs on `@task`→swe-2, the scout still rides the fast `@smol` model.

### Fixed
- `applyEffortOverride` now applies a default `low` effort even when `OMP_REVIEW_KIT_EFFORT` is unset, ensuring consistent effort across probes and attempts without requiring explicit configuration.

## [0.6.0] - 2026-09-13

### Added
- **Review Run Telemetry**: `TelemetryPort`/`FileSystemTelemetryAdapter` persists append-only `audit-reports/commit-reviews/runs.jsonl` events (`review-run-event@1`) — run start/skip/finish, diff identity, snapshot size, per-attempt and per-probe model/PID/status/duration/provider-failure, verdict, report path, and OMP log hints — plus a throttled `last-run.json` live-state channel (`review-last-run@1`) updated during active reviews. `OMP_REVIEW_KIT_TELEMETRY=0` disables writes; telemetry failures never change the verdict.
- **Run Analyzer**: `scripts/analyze-review-run.mjs` (`npm run analyze-review`) correlates a run with `~/.omp/logs/omp.<date>.<pid>.log` by child PID (or time window for `.cmd` wrappers) and reports request counts, models used, context growth, per-stage subagent timing, and provider-error classes.
- **Incident Playbook**: `.devin/skills/omp-review-incidents/SKILL.md` documents telemetry/log locations, PID and time-window correlation, failure signatures, and reporting hygiene.
- **Live Status Fallback**: the extension polls `last-run.json` while a `git commit` tool call is active, and `/reviewer-kit:status` reports persisted run telemetry via `installer.status().lastRun`.
- **Materialized Review Inputs**: the staged snapshot now carries `.review/diff.patch` (the complete staged diff, byte-exact) and `.review/changed-files.txt` (the changed-file manifest parsed from `diff --git` headers). The dispatcher prompt names both artifacts and every agent contract instructs reading the diff as a file instead of re-deriving it with `git diff`/`git show` — measured runs showed ~76% of hunter tool calls were diff/staging plumbing.
- **`OMP_REVIEW_KIT_EFFORT`**: rewrites the `:effort` suffix of every resolved `provider/model[:effort]` selector (appends when absent), applied consistently to availability probes and review attempts and recorded as `effortOverride` in the `review_chain` telemetry event.
- **Soft tool-call budgets** in agent contracts: scout ~20, risk-hunter ~30 per lane, verifier ~20 calls — focuses verification on diff-touched symbols and deciding callers.
- A staged path under `.review/` fails loudly as a reserved snapshot-artifacts directory collision.

### Changed
- **Default model chain is now `@smol → @task`**: the primary model defaults to the `@smol` role instead of `@slow`, and the only default fallback is the `@task` role. `OMP_REVIEW_KIT_MODEL`/`OMP_REVIEW_KIT_FALLBACK_MODELS`/`OMP_REVIEW_KIT_MAX_FALLBACKS` still override. Automatic `omp models --json` catalog probing is removed from the default path.
- `review-context-scout` now declares `model: "@smol"` so it rides the same pinned reviewer model as the rest of the fleet; previously `@task` bypassed the `--slow`/`--smol` role pinning.

### Fixed
- A total provider outage now emits an actionable infrastructure-failure message (models attempted, how to repoint `modelRoles.smol`/`modelRoles.task`, telemetry location) instead of a bare report path.
- **Verdict-emission contract failures** (7 of 16 historical reports ended `review_failure` without findings): all four agents now must return their complete result through the `yield` tool's data payload — never an empty `yield` or a bare closing message (OMP drops those results with `yield with null data`). The dispatcher prompt gains a deterministic fallback: when the task fails, returns empty, or its `agent://` URI is unreadable, it emits a `review_failure` envelope naming the observed error instead of summarizing — so the audit report keeps the real diagnostic instead of a bare `missing_verdict_marker`. The orchestrator contract also states the rejection envelope is exactly one JSON object, never YAML/prose (recurring `malformed_rejection_envelope` mode).
- **Multi-envelope output resilience**: `ReviewRejectionEnvelope.evaluate` no longer rejects a BLOCK verdict when an earlier `<task-result>` embeds its own envelope pair — the marker-adjacent pair is parsed and validated, and only a marker-adjacent malformed payload falls back to `malformed_rejection_envelope`. `failure.message` also accepts any non-empty diagnostic (previously it had to equal the canonical text exactly, which misclassified the dispatcher's named-error fallback as malformed on v0.4.0 runners).
- **Non-ASCII path handling**: `DiffIdentity.changedPaths` now decodes Git's octal-escaped quoted paths (`core.quotepath` default) instead of using `JSON.parse`, which threw `SyntaxError` on non-ASCII filenames (e.g. `café.js`, `руководство.md`) and permanently blocked commits.
- **Submodule gitlink safety**: `SubprocessGitAdapter.getSnapshot` now skips gitlink index entries (mode 160000) instead of running `git cat-file blob` on a commit SHA, which exited 128 and blocked all commits in repositories containing submodules.
- **Case-insensitive `.review` collision**: `FileSystemSnapshotAdapter.materialize` now normalizes staged paths (lowercase + backslash-to-slash) before checking the reserved `.review/` directory, preventing case-variant collisions (`.Review`) from bypassing the check on Windows/macOS.

## [0.5.0] - 2026-09-10

### Added
- **Staged Index Snapshot**: Materializes the exact staged file bytes into a temporary read-only review source, keeping the real repository available for Git metadata and OMP discovery.
- **Two-Lane Correctness Guidance**: Requires correctness and security risk lanes, focused test evidence, and bounded YAGNI checks without adding a new rejection category.
- **Verified-OK Report Section**: Records paths, tests, caller checks, and invariants actually verified during the review.

### Fixed
- Snapshot materialization no longer adds generated metadata or allows unstaged worktree content to replace staged files.

## [0.4.0] - 2026-09-07

### Added
- **Anti-Parasitic Correctness Gate**: The existing correctness hunter now blocks duplicated control infrastructure only when both an available native mechanism and zero product capability are proven; justified Port/Adapter, Template Method, public CLI, and remote-trust cryptography remain allowed.
- **Live Architecture Matrix**: Real named-profile OMP commits cover five parasitic designs and three justified OOP/DDD controls.
- **Immutable Release Pipeline**: Tagged archives, checksums, release identity, and GitHub provenance attestations are verified before publication and on idempotent reruns.

### Fixed
- Strict rejection parsing now rejects prototype-key extras at every envelope depth.
- Automatic setup refuses to activate unrelated Git hooks already stored in `.githooks`.
- Headless dispatch uses the native task schema without unsupported model/schema overrides and retrieves truncated task artifacts before relaying a complete rejection envelope.
- Auto-installed hooks derive the repository from their own trusted path instead of executing a working-directory-resolved Git binary.
- Public review results preserve concrete failure details for caller-owned repair.
- POSIX catalog and availability-probe timeouts escalate from `SIGTERM` to `SIGKILL` and observe process exit.
- Strict rejection parsing requires the envelope end immediately before the solitary BLOCK verdict.
- Existing-release reruns require the exact three-asset set and compare persisted commit, package-tree, and archive identity.
- Large staged diffs no longer fail the hook with ENOBUFS: the Git runner streams `git diff` via async `spawn` instead of buffer-capped `spawnSync`.
- Hook infrastructure failures now report `reviewer-kit INFRA_ERROR` instead of masquerading as a verdict `BLOCK`, while remaining fail-closed.
- POSIX escalation test records the fake reviewer PID with `$$` (a lone `$` followed by a double-quote expands to a literal dollar in POSIX sh, yielding NaN).

## [0.3.0] - 2026-09-06

### Added
- **Caller-Owned Rejection Envelope**: BLOCK reports now carry a strict `review-rejection-envelope@1` with validated diff identity, P1/P2 findings, fixed failure codes, and one report pointer.
- **Automatic Hook Setup**: Session startup configures the repository hook in the background while retaining the manual setup command as a fallback.
- **Provider Model Fallback**: Review execution now retries quota, rate-limit, authentication, and model-capacity failures with models that pass a short no-tools availability probe from explicit configuration or the installed OMP catalog, while preserving fail-closed behavior for real verdicts, timeouts, and an exhausted model list.
- **Fallback Evidence**: Audit reports and execution results record the reviewer models attempted.
- **Live Commit Review Progress**: The Git hook emits observable progress and model-response states in the OMP status bar and streamed command output without starting another agent turn.

### Changed
- **Review Time Budgets**: Full reviews have no timeout and are never cancelled by this plugin. Availability probes remain bounded at 60 seconds by default.
- **BLOCK Output Boundary**: After progress lines, rejected commits end with only the report path and `REVIEW_REJECTION_REPORT` pointer; raw model output remains in the audit report.

## [0.2.0] - 2026-09-04

### Added
- **Multi-Stage Orchestrator**: Transformed `reviewer-kit` into a multi-stage review orchestrator coordinating context discovery, parallel risk hunting, adversarial verification, and local synthesis.
- **Specialist Subagents**:
  - `review-context-scout` (`@task`, `blocking: true`): Discovers diff blast radius, touched files, callers/consumers via LSP/grep, invariants, and existing test coverage without judging code.
  - `review-risk-hunter` (`@slow`, `blocking: true`): Evaluates staged diffs in parallel `correctness` and `security` lanes under strict anti-noise prohibitions (no comments, formatting, or ungrounded advice).
  - `review-finding-verifier` (`@slow`, `blocking: true`): Adversarial defense lawyer agent challenging candidate defects against upstream caller protections, framework middleware, and reachability.
- **Review Protocol Skill**: Added `skills/multi-stage-review/SKILL.md` specifying stage ordering, candidate finding schemas, anti-noise rules, and report synthesis contracts.
- **Adversarial Noise Filter**: Eliminated false-positive suggestions by requiring concrete reachability and rejecting pre-existing defects, stylistic nitpicks, and ungrounded advice.
- **Fail-Closed Stage Protection**: Any missing, failed, timed-out, or unparseable mandatory stage fails closed with a stage-specific diagnostic and `REVIEW_RESULT=BLOCK`.
- **Extended Review Timeout**: Increased default timeout to 10 minutes (`600_000ms`) to accommodate multi-stage agent workflows.
- **Dependency-Free Mutation Testing**: Added `scripts/run-mutation-tests.mjs` providing a zero-dependency mutation gate verifying safety invariants across modular and distributable runners.
- **Opt-in Real OMP E2E Verification**: Added portable real-model E2E test suite (`tests/live-e2e-omp.test.mjs`) testing clean and violating diff fixtures with native OMP CLI.

### Changed
- **`skills/reality-first-review/SKILL.md`**: Delegated execution stage sequencing to `multi-stage-review` while preserving all 16 review rules and dynamic project skill discovery.
- **`src/domain/review-prompt.mjs`**: Updated dispatch prompt to require the multi-stage review protocol and removed obsolete prohibition on child subagents.
- **Layout Validator**: Updated `scripts/check-layout.mjs` to enforce presence of all 4 agent definitions and both review skills.
- **Package Metadata**: Bumped version to `0.2.0` across `package.json` and `.omp-plugin/marketplace.json`.

## [0.1.0] - 2026-09-04

### Added
- **Core Agent**: Introduced headless OMP review task-agent `reviewer-kit` running on `@slow` model with strictly read-only capabilities (`read, grep, glob, lsp, bash`).
- **Methodology Skill**: Defined `reality-first-review` skill codifying 16 reality-first engineering principles, structured finding classification (P1/P2/P3), and dynamic project skill discovery.
- **Domain Architecture (DDD / OOP)**:
  - `DiffIdentity`: Value object providing deterministic SHA-256 diff hashing and staged change isolation.
  - `ReviewVerdict`: Value object enforcing binary `PASS` vs `BLOCK` verdict parsing and fail-closed handling of malformed or multiple markers.
  - `ReviewPrompt`: Domain specification for headless dispatcher instructions.
  - `ReviewReport`: Domain entity formatting immutable markdown audit reports under `audit-reports/commit-reviews/`.
  - `ReviewExecutionResult`: Value object representing the outcome of review executions.
- **Application & Ports (SOLID)**:
  - `ReviewWorkflowService`: Decoupled orchestrator coordinating Git, reviewer, and report storage ports.
  - `SubprocessGitAdapter`, `OmpCliReviewerAdapter`, `FileSystemReportStoreAdapter`: Concrete infrastructure adapters.
- **Pre-commit Runner**: Zero-dependency runner script `scripts/run-review.mjs` synchronized with self-hosted copy `.omp/review-kit/run-review.mjs`.
- **Cross-Platform Installers**:
  - `scripts/install-hook.sh`: POSIX shell installer for Linux and macOS.
  - `scripts/install-hook.ps1`: PowerShell installer for Windows.
- **Testing & Verification**:
  - Unit and integration tests covering diff hashing, verdict parsing, and report writing.
  - BDD scenario suite (`tests/bdd-scenarios.test.mjs`) testing all observable review outcomes.
  - Real Git pre-commit hook E2E suite (`tests/e2e-git-hook.test.mjs`) exercising actual `git commit` invocations.
- **Governance & Documentation**:
  - Repository Guidelines in `AGENTS.md`.
  - Engineering Roadmap across 5 phases in `ROADMAP.md`.
  - Marketplace metadata in `.omp-plugin/marketplace.json`.
