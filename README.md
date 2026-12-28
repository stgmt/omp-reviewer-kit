# omp-reviewer-kit

[![review-kit](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fstgmt%2Fomp-reviewer-kit%2Fmain%2Faudit-reports%2Freview-badge.json)](audit-reports/review-badge.full.json)

Native Oh My Pi plugin for multi-stage, evidence-first code review of staged Git changes.

**Requirements:** Git; Bun 1.4.1 (the review runs on Bun); Node.js 22 or 24 (CI tests both); and the pinned OMP library `@oh-my-pi/pi-coding-agent` 18.12.5. If the library is not already installed alongside the plugin, the launcher prepares its locked dependencies automatically as described below. The review uses your own OMP configuration. The kit does not choose models.

## Names

- GitHub and plugin: `omp-reviewer-kit`
- Orchestrator agent: `reviewer-kit`
- Specialist agents: `review-context-scout`, `review-risk-hunter`, `review-finding-verifier`
- Review skills: `reality-first-review`, `multi-stage-review`
- Consumer skill: `using-reviewer-kit` (how an agent runs and reads the review before committing)
- OMP extension: `src/extension.mjs`

## What It Does

`omp-reviewer-kit` provides a fail-closed Git pre-commit hook. The review runs four stages, one native OMP task per stage, driven by the kit host: the host decides what runs, what is reused from the journal, and in which order. OMP still resolves every model.

```
Staged change (frozen Git base and index trees)
                    │
                    ▼
[Stage 1: Context Scout] (review-context-scout)
  - Maps blast radius, touched files, callers/consumers via LSP/grep, invariants, and tests.
  - Produces structured context and a coverage map. It does not emit findings.
                    │
                    ▼
[Stage 2: Risk Hunting] (review-risk-hunter, one per lane)
  - Profile `full`: correctness lane by default; add the security lane with OMP_REVIEW_KIT_LANES=correctness,security.
  - Profile `spec-docs`: content-risk lane only (secrets in text, doc-vs-code contradictions, dead links/steps).
  - Strict anti-noise rules: no comments, formatting, naming, or ungrounded advice.
                    │
                    ▼
[Stage 3: Adversarial Verification] (review-finding-verifier)
  - Defense attorney: assumes the author is correct until repository evidence disproves it.
  - Checks upstream protections, caller constraints and reachability; confirms or rejects each candidate.
                    │
                    ▼
[Stage 4: Synthesis] (reviewer-kit)
  - Reads the stage results the host supplies; writes coverage, confirmed findings and rejected summaries.
  - Ends the report with the verdict marker. It spawns nothing and re-runs nothing.
```

The hook lets the commit proceed only when the native host exits 0 and prints `review: PASS`. The reviewer's report must also end with exactly one solitary `REVIEW_RESULT=PASS` line. Any confirmed finding, a blocking coverage gap when the scout reports a runnable test harness, a missing or failed stage, an aborted task, a malformed marker, or an infrastructure error blocks the commit (exit 1). Each task has a wall-clock deadline (20 minutes by default); this is not a deadline for the whole review.

A coverage gap blocks only when it carries `severity: "blocking"` with a concrete reachable `impact`, its file class is not `test`, its per-entry `test_harness` is `present`, and the scout reports a runnable harness. Advisory gaps, `test`-class files, harness-mismatched items and impact-free gaps are recorded under `### Notes` and never block. The verdict applies this filter deterministically from the staged file-class manifest, not only from the prompt.

### Commit a staged change

Stage only intended files. Use `node .omp/review-kit/run-review.mjs [--repo <root>] <command>` from the repository root, `node scripts/run-review.mjs` in this kit, or the optional `review-kit` package bin. All three take the same arguments. Author commands return JSON by default. With no command the launcher runs the hook review, not a commit.

```sh
node .omp/review-kit/run-review.mjs commit --context author.json -m "Reject empty names"
# If output is lost: recover the latest delivery in this worktree, or give its D-… ID.
node .omp/review-kit/run-review.mjs resume
# After BLOCK: fix, test and stage your correction, then confirm unchanged intent:
node .omp/review-kit/run-review.mjs continue
```

Example author input (replace the decision and source with the real agreement):

```json
{"delivery":"complete","intent":{"status":"known","checks":[{"kind":"requirement","text":"Reject empty names","source":"owner request"}]}}
```

`commit --context <file|-> -m <message>` reads JSON from a file or stdin (`-`), checks readiness and invokes Git through the normal pre-commit hook. It does not stage files. Run it in the background. Progress goes to stderr. Only `COMMITTED` with the Git SHA proves the branch was updated; a review PASS does not.

After a fix, use `continue [deliveryId] [--context <file|->] [-m <message>]`. Reuse the task and message only if still accurate. Supply fresh context when intent, focus, evidence or scope changes. Use an explicit delivery ID when switching between deliveries, for example after a separate evidence commit. Do not retry unchanged findings.

A correction answer includes a delta and the complete `checklist`. `status <deliveryId> --all` includes unchanged findings. Collect all disputes **before** editing the index. RECEIVED means pending, not accepted. An overturned finding is not a repair. Conflicting checks require a targeted recheck, not a code edit. Neither a receipt, ESCALATE nor FULL_REVIEW authorizes a paid attempt. Stop after the agreed number of starts.

Check `preflight` through the repository's own launcher before relying on new commands. An older installation may not support `close` or `cancel`. `cancel <deliveryId> <attempt>` competes with the final Git authorization; it does not guarantee that a provider stopped. After a late refusal check Git. The optional protected embedding requires a trusted owner to consume an operation fingerprint once under its current generation. It is not a global budget limit: older executors, unguarded entry points and independent Git clients are outside that boundary. Do not mix writers or downgrade during a delivery.

### Limit starts from a trusted integration

For `authorDelivery` calls, the owner can use `ownerBudget` from `src/infra/owner-budget.mjs`. Give it one existing private local directory outside the checkout for the entire allowance, including replacement deliveries. The integration, not the agent, controls that directory and the grant list. Do not initialize a missing ledger automatically.

1. Inspect with `authorization: { inspect: true, deliveryId, generation, executor, allowedMode: 'fix' }`. Use a fresh generation for each policy change. Choose `full` for full review or `either` only if either cost is acceptable. A mode mismatch stops before model execution, without refund.
2. After owner approval, call `budget.configure(previousGeneration, { generation, executor, limit, approved: [operation.fingerprint] })`. Use `null` only for first setup. The limit counts total starts, not tokens or money. Changing generation invalidates outstanding grants but preserves charges.
3. Execute with the same authorization fields, `inspect: false`, the approved `fingerprint` and `consume: budget.consume`. Use `budget.status()` to reconcile `spent` attempts with delivery records. Never repeat automatically. A crash can leave `writer.lock`; stop writers and reconcile missing or ambiguous attempts before manual recovery. No provider refund is implied by cancellation. A running host requests cancellation of both active tasks on its next successful observation of the stop request.

The trusted Node launcher can call `main(argv, owner)` from `scripts/review-application.mjs` directly for `commit` or `continue`. Supply `directory`, `executor`, `generation`, `deliveryId`, `allowedMode` and `inspect: true` in `owner`. Read the fingerprint from stdout, approve it through the separate owner ledger, then run in a fresh process with `inspect: false` and `fingerprint`. Context, input manifests and size checks run before reservation; the host checks the approved kit version and agent instructions again before running tasks and allowing Git. The ordinary CLI does not grant itself permissions. This integration is not a machine-wide limit.

### When a review stops

`state` describes delivery, not blame. On a blocked delivery, check `reviewState` and the complete `plan` before acting:

- `REVIEW_INCOMPLETE`: the check did not finish. A timeout is not a request to change code. Inspect independent findings and run `evidence check --delivery <id>` for missing measurements.
- `REVIEW_STALLED`: the same stage hit its deadline in successive attempts on the same submission. `continue` stops before spending another permission. A separate evidence commit does not reset a stalled code check. Ask the owner to investigate; do not make a cosmetic edit or open a replacement delivery to retry.
- `EVIDENCE_GAP`: check the named measurements locally. `EXPLANATION_ONLY` is a hint to compare the wording with the source, not a verdict or permission to skip review.
- `CODE_DEFECT`: inspect each substantive claim and fix or dispute it. `sharedSites` groups IDs to inspect together without assuming all claims on one line are identical.

### Prepare a change without running a model

Use these optional checks independently. `requirements` lists applicable rules; `prepare` returns the frozen request, an advisory coverage plan and the review unit. `evidence init` prepares evidence files; `evidence preview [--paths a.mjs,b.mjs]` checks base coverage; `evidence check --delivery <id>` verifies working-tree record rows against the last answer without a model.

The review unit (`OMP_REVIEW_KIT_MAX_UNIT`, default `10/200/40` paths/KB/assertion sites) names the measured size of a review that finishes well. When a change is over it, the kit prints the measured load and one rule: split only along a contract boundary, keeping implementation, consumers, readers, tests and required migration together. It prints no commit plan. It is advisory; `OMP_REVIEW_KIT_ENFORCE_UNIT=1` makes it refuse with `review-unit-too-large`, without a split list.

```sh
node .omp/review-kit/run-review.mjs requirements
node .omp/review-kit/run-review.mjs evidence preview
node .omp/review-kit/run-review.mjs prepare
node .omp/review-kit/run-review.mjs preflight --context author.json
node .omp/review-kit/run-review.mjs evidence check --delivery <deliveryId>
```

Read `actions`, `notChecked` and `ok`. `preflight [--context <file|->]` checks readiness, not approval. Recheck byte limits after splitting.

**Optional model work:** `preview-coverage --context <file|->` can spend model calls on the Scout and required evidence work. The hook can reuse those completed stages if their inputs still match. Only the hook can admit the commit.

Evidence is tiered: **external-provider** observations must be committed in the base revision before the change; **internal-test** and **deployment-execution** rows may be staged together with the code when the staged manifest and records match by scope and sha256. Staged external-provider sections and staged owner waivers are refused. The preview names the base records hash, section IDs and scope matches (`*` stays in one segment; a whole `**` crosses directories). Optional `evidence_ids` in context identify available sections (base external or staged internal/deployment), not exemptions. Compare the same scenario, field, type and unit: an internal test needs its outcome and assertions, a deployment needs fake execution and effect, an external observation needs the named live service. An admission that an observation is missing is not a contradictory measurement.

Each JSONL observation is one object on one line. The canonical shape is:

| Field | Rule |
|---|---|
| `scenario`, `test_name` | Required for `internal-test`; the test name must match the base run. |
| `outcome` | Top-level only `PASS` or `FAIL`. If the assertion itself is named `outcome`, put its value under `assertions.outcome`. |
| `assertions` | An object of measured values; `ok`, `error`, `outcome` and every other asserted field belong here, never at top level. |
| `unit` | A real dimension (`calls`, `rows`, `tokens`, `ms`) or the dimensionless sentinel `1`. A test path or `test.mjs:42` is a test locator, not a measurement dimension; the host treats it as `1` for `internal-test`. |
| `value_type` | `number`, `boolean`, `string`, `array` or `json`. Arrays are compared structurally (the same elements in the same order), not by a joined string. |
| `provider`, `live`, `http_status` | Required shape for `external-provider`; `fake`, `executed`, `effect` for `deployment-execution`. |

Do not append a second row for the same scenario, unit and test name with a different value: replace or remove the stale row. `evidence check` and `evidence preview` report reserved/misplaced keys and conflicting duplicates locally. `evidence check` prints a template only when adding that exact row would prove the obligation (a missing extra field can make a template impossible). For example, if the test actually measured a dimensionless forecast of zero, the relevant section of the base records can contain:

```text
## Forecast
Behavior: internal-test
Covers: src/forecast.go
{"scenario":"cold","test_name":"TestForecast","outcome":"PASS","unit":"1","assertions":{"forecast":0}}
```

Use the section ID returned by preview, rather than copying an example ID. The zero above measures the program's prediction. It says nothing about the remote cache. For a live request, record the provider, live provenance, response status and actual measured value instead. A 401 does not prove a cache value.

### Attach task context

Use `prepare` to inspect the staged request if needed. Pass your answer directly to `commit --context <file|-> -m <message>`.
The JSON contains `delivery` (`complete`, `partial`, or `unknown`) and an `intent` object. Use
`{"status":"known","checks":[{"kind":"requirement","text":"…","source":"…"}]}` for sourced decisions
(`prohibition` for an explicit must-not), or `{"status":"unknown","reason":"…"}` when the original
agreement is unavailable. Optional `focus` rows (`path`, `scenario`) and `unknowns` surface open risks.
The submitting agent reads its available task context; the kit does not collect conversations.

If plain `git commit` stops at `CONTEXT_REQUIRED`, review has not started. Use `commit --context <file|-> -m <message>` with your intended message: the pre-commit hook cannot recover it. Check the index first, especially after a partial commit attempt. Context is not approval and does not change the review scope.
If the staged tree, HEAD, merge parent, or attachment changed before final admission, the hook reports
`CONTEXT_CHANGED` instead of allowing the commit. The report treats a task check as unproven
without a verifier citation to an existing line of text in the staged tree.

### Finish a merge

Existing installations get `pre-merge-commit` automatically at OMP or Claude Code session
start, before a guarded merge, or on the next author `commit` or `continue`. No repeat setup
is needed. In a plain shell before the first automatic refresh, use `git merge --no-commit`
to leave the merge pending for review. Git calls `pre-merge-commit` before
publishing `MERGE_HEAD`, so it stops automatic merge commits with `MERGE_PENDING`. Git keeps
the merge pending. Check `git status`, resolve and stage conflicts, then run:

```sh
node .omp/review-kit/run-review.mjs commit --context task.json
```

Omit `-m` to keep Git's merge message, or supply your own. The same command works after
`git merge --no-commit`. The review covers the staged result against the first parent, not
only conflict resolutions. Normal evidence and size limits apply. After BLOCK use `continue`;
`resume` checks a lost attempt. A different merge parent needs a new context and delivery.
`COMMITTED` requires the reviewed tree, branch and both parents in order.

For `NO_REVIEWABLE_CHANGES`, inspect the index and finish with `git commit --no-edit`;
the hook reports `SKIPPED` for an empty diff, not a review PASS. Fast-forwards create no
commit. Octopus merges are refused; merge one branch at a time.

### Read the outcome and challenge a finding

Check `status [deliveryId]`, wait with `follow <runId> [--timeout <seconds>]`, and inspect `result <runId>` for blockers and unresolved work, even if the primary class is PROCEDURAL. `plan <deliveryId>` turns the same answer into an ordered checklist: fix code, add tests, add record rows (with the local verify command), then late advisories. Recover lost output with `resume [deliveryId]`. Wait for a live executor; resolve any interruption before continuing. Use `continue` to link a staged correction. Stop automatic retries on ESCALATE.

An obligation the review raises **after** the same delivery already reviewed identical test bytes is advisory: it appears under `late` in the answer, in `plan` and in the report notes, but it never blocks and never reopens work already accepted. Changed test bytes keep it blocking.

On a repository with no delivery yet, `status`, `plan` and `resume` answer `state: "NONE"` with `next: "commit …"` and exit 0 — an empty state, not a refusal. A session that still sends a retired flag gets `INVALID_COMMAND` plus a one-line mapping (`next: "use: continue <deliveryId>"`, `migratedFrom`); the old form is refused and never executed.

A linked correction of a blocked delivery runs as a **fix round** when the difference from the last reviewed tree is small and self-contained (at most 8 paths and 300 KB, no evidence path, no test change while evidence is active, no open evidence blockers or unresolved causes). A fix round reviews only that difference and can never PASS: a clean one answers `BLOCK` with `fixRoundScope.requiresFullReview: true` and `action: "FULL_REVIEW"`; the next `continue` on the same staged tree runs the full review, which is the only source of PASS. Set `OMP_REVIEW_KIT_FIX_ROUND=off` to always run full rounds.

Evidence blockers are grouped by cause in `status`/`plan` (`evidenceCauses`: `no-recheck`, `no-section-match`, `no-matching-row`, `measured-differs`), and a carried evidence obligation the model does not re-answer is rechecked deterministically against the base rows before it can block again — the kit's own dimensionless unit sentinel (`"1"`) no longer defeats a row that carries a real unit locator. `close <deliveryId>` abandons a stuck delivery so a fresh commit can start; it only retires the record and never authorizes a commit.

To challenge a finding on the same frozen snapshot, use `dispute <deliveryId> <findingId> --evidence <file|->` with this JSON:

```json
{"observation":"The entry invokes the registrar.","counterfact":"Removing registration breaks the boot test.","evidence":[{"path":"src/main.go","line":17,"quote":"register(app)"}]}
```

Include a quoted token of at least three letters or digits. Keep the receipt and run `continue <deliveryId>`. Check that the verifier answered the matching ID and hash with a checked fact, rationale and cited line. A missing, duplicate, stale or unsettled answer blocks. Upholding keeps the finding; overturning one never clears an independent blocker. Private results and objections live outside the repository, separately from run telemetry. `analytics` groups retained records by profile, reuse and follow-up. The toPass medians use complete, explicitly linked series ending in a non-replayed PASS; review time excludes the time between runs.

### Review Profiles & Risk Lanes

- **`full` profile** (the diff contains executable code or tests): the complete 4-stage pipeline with test coverage mapping. Stage 2 runs the `correctness` lane by default; `OMP_REVIEW_KIT_LANES=correctness,security` adds the security lane.
- **`spec-docs` profile** (only documentation, specifications, agent or skill prompts, or configuration): a reduced review focused on the `content-risk` lane.
- `OMP_REVIEW_KIT_LANES` is a comma-separated allowlist over `correctness`, `security` and `content-risk`. An unknown token fails the review closed.

For maintainability, the host compares declarations and consumers to the pinned base before sending candidates to review. Proven unchanged or improved groups do not become new debt because an unrelated line moved. A new consumer, changed responsibility or incomplete baseline still needs inspection.

### Journal: reuse and resume

Every review is journaled under `<home>/.omp/review-kit-journal/<key>/` (`OMP_REVIEW_KIT_JOURNAL_DIR` overrides). The key includes the repository identity, index tree (`git write-tree`), diff hash, kit version, digest of `agents/*.md`, stage configuration, and the bound request and context digest. The key also binds the base revision, policy, evidence, linked findings and objection receipts. A changed attachment cannot reuse an old verdict for the same code. A resumed verifier checks its upstream results again if a Hunter returned new leads.

- A finished verdict for the same key answers the next review in milliseconds: the model is not called and the stored report is reused.
- Each finished stage is written the moment it exists. A review killed by the caller's timeout continues from the first stage without a valid entry instead of starting over; the hook log says `review: stage <id> reused (journal)`.
- Prepared commits always use the journal. The diagnostic override applies only to unprepared calls. The journal never decides a verdict by itself: it replays what a review of these exact bytes already decided.

## Standard Installation (Recommended)

Install the plugin using the official Oh My Pi plugin manager:

### Option A: From GitHub directly

```bash
omp plugin install github:stgmt/omp-reviewer-kit
```

### Option B: Via OMP Marketplace

```bash
# Add the marketplace
omp plugin marketplace add stgmt/omp-reviewer-kit

# Install in project scope
omp plugin install omp-reviewer-kit@omp-reviewer-kit --scope project

# Or install globally in user scope
omp plugin install omp-reviewer-kit@omp-reviewer-kit --scope user
```

### Structural search during review

Install or update the plugin once. All six native review roles get OMP's built-in `ast_grep` in every repository using that installation. The extension also enables it for the four `/slop` and range audit agents in their own OMP child sessions. No per-repository search settings are needed. The kit keeps this change in memory, even when your regular OMP sessions have structural search disabled.

For a Go declaration in a mixed tree, search a file or pass `api/**/*.go` as the `ast_grep` path. Choosing a grammar alone can send SQL and Markdown to the Go parser. Scope each syntax query independently and include other relevant extensions such as `.ts` and `.tsx` in their own searches.

To trace a contract, use `grep` across the assigned snapshot or audit scope without that language filter. Search for public names such as JSON fields or routes and read the matching consumers, including configuration and SQL. A `.feature` scenario may use only business language. Follow its step text to the implementation, or trace a parameterized step definition back to the scenarios. Follow file pages with `skip` and narrow an incomplete search before drawing conclusions. A syntax miss alone cannot rule out callers.

These are reviewer instructions. They leave the tools, repository settings and review boundaries unchanged.

### Locked review dependencies

When the pinned OMP library is not already available, the first review uses Bun to install the plugin's locked dependencies into `~/.omp/review-kit-runtime/`, outside the reviewed repository. Installation scripts are disabled. Registry access is needed for the first installation; subsequent reviews reuse the completed cache without network access. If preparation fails, the review blocks instead of allowing the commit.

Developers working on a checkout can instead run `bun install --frozen-lockfile` in that checkout. `/omp-reviewer-kit:doctor` in Claude Code checks Bun and the library next to the plugin. If it cannot verify the library there, it warns rather than claiming the hoisted installation or runtime cache is ready; the review itself verifies or prepares the runtime.

### OpenCode

The OpenCode installer registers the GitHub release matching the installer's version and installs the OpenCode-specific agents, skills, and commands into the user configuration directory. Each release has a distinct cache key, so an upgrade cannot silently reuse the previous package. Use a published release checkout:

```sh
git clone https://github.com/stgmt/omp-reviewer-kit.git
node omp-reviewer-kit/scripts/host-install.mjs --host opencode --apply
```

Restart OpenCode after installation. `/review` invokes the same staged-change review used by the commit hook; `/setup` installs the hook in the current repository. `/doctor` checks the installation. `/audit-range` and `/slop` are read-only diagnostics, not commit gates. The review agents cannot run a shell or edit files; their bounded `review_git` tool reads the index and Git history.

The installer refuses to replace user-owned or edited files. A conflict is reported before the plugin configuration is changed; resolve the named paths and retry. To remove the installation without deleting edited files, run `node omp-reviewer-kit/scripts/host-install.mjs --host opencode --remove --apply`.

## Configuring the Hook via OMP Slash Commands

Once installed, manage the review hook inside your OMP session:

- `/reviewer-kit:setup`: configures the pre-commit review hook in the active Git repository (`core.hooksPath .githooks`).
- `/reviewer-kit:status`: shows the hook configuration, the effective hook that git runs, and runner integrity.
- `/reviewer-kit:doctor`: checks Node.js, Git, Bun, the OMP CLI and library versions, and hook integrity. It also lists registered repositories whose commits would go unreviewed.
- `/slop`: runs the standalone slop audit. It is not part of the commit gate.

The plugin also observes `session_start`: opening any Git repository in OMP installs the review hook in the background (manual `/reviewer-kit:setup` remains as fallback) and updates the OMP status bar (`reviewer-kit: active` or `reviewer-kit: unconfigured`).

In a repository where the hook is active, every agent receives the same short contract before it acts: the review runs inside `git commit`, so the commit is started in the background (or with a timeout above the review's per-stage deadline) and its output is the verdict; a killed or output-less call is "unknown" and is answered from the durable run record in `~/.omp/review-kit-runs/`, never guessed; a retry resumes from the first unfinished stage; and a finding is never bypassed with `--no-verify`. OMP injects it into the system prompt of each request; Claude Code receives it as SessionStart context. The full procedure is the `using-reviewer-kit` skill. This exists because a commit that outlives the caller's tool timeout takes the hook's output with it, and an agent with no verdict must not invent one.

### Coexisting with an existing `.githooks/pre-commit`

The installer never overwrites a foreign hook. If your repository already ships a `.githooks/pre-commit`, adopt the review stage by adding one bare invocation line to that hook:

```sh
"$hook_dir/pre-commit.d/00-omp-reviewer-kit.chain"
```

The line must invoke exactly that entry name, with no arguments, no `&&`/`;` chaining, and no other `*.chain` basename. A hook that enumerates the directory (`for h in "$hook_dir/pre-commit.d"/*.chain; do "$h"; done`) is also adopted, since it picks up the entry once deployed.

When `session_start` or `/reviewer-kit:setup` sees either shape, it deploys the owned chain entry `.githooks/pre-commit.d/00-omp-reviewer-kit.chain` (which runs the review runner) and repairs it on drift. The foreign hook file stays byte-identical. A foreign hook that calls a different entry name, or has no chain marker at all, still reports `conflict` and is left untouched.

### Coexisting with husky, simple-git-hooks, lefthook and other generated hooks

A hook manager owns the one `pre-commit` file git runs, so the kit does not take `core.hooksPath` away from it. When that file is a regular, untracked hook whose shell survives to the end, the kit inserts a marked block after its shebang: an `EXIT` trap that runs the review once the host hook has finished, with the host's exit code preserved. The host's own lines are never rewritten, and the block is the only part the kit replaces.

That covers the layouts the common managers generate:

- husky v9 (`core.hooksPath=.husky/_`): the generated `pre-commit` only sources its sibling `h`, and `h` runs the user's hook and exits with its status, so a block appended after it would be dead code. The trap still runs.
- simple-git-hooks and lefthook: their generated hooks in `.git/hooks/pre-commit` return normally, so the review runs after them and `core.hooksPath` stays unset.
- an untracked hand-written hook in the hooks directory git uses.

A hook manager rewrites its generated hook on the next install, which erases the block; it is reported as stale and restored on the next session or commit (the vendored runner next to the checkout proves the kit was installed there).

These stay `conflict`, with the file left byte-identical and a message naming the fix:

- a hook that replaces the shell with `exec` (pre-commit's generated hook) or installs its own shell trap, because the `EXIT` trap placed before it would never run or would be replaced;
- a hook for another interpreter (python, node, ruby) or a file that is not UTF-8 text, because the review block is POSIX shell and the kit never rewrites bytes it cannot interpret;
- a tracked hook (including husky v8's tracked `.husky/pre-commit`) — the repository's own file is never edited;
- a symlink, or a hooks directory outside the checkout (a global `~/.git/hooks`, a nix store) — never written through;
- a block someone edited under its marker.

## Standalone / CI Installation (Fallback)

For CI environments or machines without an interactive OMP shell, standalone scripts remain available:

```powershell
pwsh ./scripts/install-hook.ps1 -Repository E:/repos/your-project
```

Or on POSIX systems:

```sh
./scripts/install-hook.sh /path/to/your-project
```

## Reports

Every review writes an immutable report outside the repository, in your Documents folder:

```text
~/Documents/omp-reviewer-kit/<repository folder name>/<timestamp>-<diff-hash>.md
```

The repository folder name is the directory name plus a 12-character hash of the absolute path, so checkouts that share a directory name never share a folder. `OMP_REVIEW_KIT_REPORTS_DIR` moves the root. The host prints the path on its own line as `review: report <path>`.

The report starts with `# reviewer-kit review: PASS` or `# reviewer-kit review: BLOCK` and records:

- The staged diff hash and the review timestamp
- Review coverage, the confirmed findings, the required test coverage, and the unproven or rejected candidates with their defense
- Notes and the verified-OK items
- The machine-readable verdict marker (`REVIEW_RESULT=PASS` or `REVIEW_RESULT=BLOCK`)

## How the Review Runs

The Node launcher (`scripts/run-review.mjs`) checks that Bun and the pinned library are present, then starts the Bun host (`src/native/native-host.mjs`) on the staged repository. The host:

1. Exports the staged index into a temporary snapshot and writes the review inputs (`.review/diff.patch`, `.review/changed-files.txt`, `.review/file-classes.json`). Agents read the diff from there, never through `git diff`.
2. Calls OMP’s native `TaskTool` once per required uncached stage and once for synthesis (`agent: reviewer-kit`). OMP resolves the agent, its `task` model role, the owner's overrides, credentials, effort, eligibility and fallback.
3. Accepts the review only when the reviewer task completed successfully, yielded one Markdown report, and every mandatory stage completed. They include the Scout, a Hunter per lane, the verifier for full reviews and whenever planned for docs, and applicable evidence and maintainability stages.
4. Writes the report and exits 0 for PASS or 1 for BLOCK. A missing or ambiguous native result is BLOCK.

At most two independent tasks overlap in separate sessions. A Hunter depends on Scout; Maintainability can inspect the frozen candidate file independently. Missing required paths make a native Scout result incomplete, including on a journal read. On a linked correction the host can reuse bounded literal-reference facts after checking the base, policy, evidence, objections and the changed Git blobs, including new consumers of an earlier negative search. These are leads, not proof of completeness. `fixRound.search` counts logical search paths, not file reads or seconds. `missed_previous_round` requires a verifier explanation grounded in both trees; `new_scope` names an added review path. Neither label dismisses a finding.

There is no model-routing preflight, dispatcher, re-emit or whole-review retry. The reviewer's `yield` is the only way the report leaves the agent.

## Claude Code Plugin and Target Sync

The Claude Code plugin is a thin shell over the OMP plugin (the review always runs on OMP): `/plugin marketplace add stgmt/omp-reviewer-kit`, `/plugin install omp-reviewer-kit`, then `/omp-reviewer-kit:install-omp` (checks what is installed, shows the plan, and installs OMP and the OMP plugin only after your confirmation), `/omp-reviewer-kit:setup` for the current repository, and optionally `/omp-reviewer-kit:review` for a standalone hook check. The bridge invokes only the installed plugin’s `scripts/run-review.mjs` without a command. It never executes a checkout runner for that check. `/omp-reviewer-kit:doctor` diagnoses the setup. Exit codes of `/review`: 0 PASS, 1 BLOCK or review failure, 2 when OMP or the OMP plugin is missing. Installing the OMP plugin does not install the Claude plugin; removing the Claude plugin does not remove a repository's hook. A CLI install enables the plugin; an update keeps a previously disabled plugin disabled, so after `claude plugin update` run `claude plugin enable omp-reviewer-kit@omp-reviewer-kit --scope user`. The command exits 1 with `already enabled` when the plugin is already on; that is success.

## Codex and Antigravity

Codex installs the kit as a Git marketplace plugin (skills plus a `PreToolUse` guard on Bash commits, over the same OMP runtime):

```bash
codex plugin marketplace add stgmt/omp-reviewer-kit
codex plugin add omp-reviewer-kit@omp-reviewer-kit
```

For automatic updates, set `auto_update = true` under `[marketplaces.omp-reviewer-kit]` in `~/.codex/config.toml` (one line; `node scripts/deliver.mjs` on a maintainer machine does this and runs `codex plugin marketplace upgrade omp-reviewer-kit`, which refreshes the snapshot and reinstalls the plugin at the new version). Manual refresh is the same upgrade command.

Antigravity needs no plugin: its agent commits in the terminal like any other agent, so the repository git hook is the gate and its errors come back through the commit. What it needs natively is the protocol skills in its global skills directory (`~/.gemini/config/skills/`, read by the App and the CLI): copy `using-reviewer-kit`, `multi-stage-review`, `reality-first-review`, `range-audit` and `slop` from a release checkout (or run `node scripts/deliver.mjs` on a machine with `agy`, which syncs exactly those five and verifies them). Install the git hook in the repository as in the setup sections above; no Antigravity-specific configuration is required.

A repository has exactly one git hook and one vendored runner (`.omp/review-kit/run-review.mjs`). The vendored runner is a thin stub: the same few lines in every repository, never edited. It finds the installed OMP plugin (`OMP_REVIEW_KIT_PLUGIN_DIR`, else `~/.omp/plugins/node_modules/omp-reviewer-kit`), runs that plugin's `scripts/run-review.mjs` with the same arguments, and forwards the exit code. Without a plugin it fails closed with `reviewer-kit INFRA_ERROR`. The review algorithm therefore lives only in the installed plugin, so a plugin update changes every repository's review without touching a repository file. The hook and the stub are written only by the OMP plugin's installer, and an installed runner whose version marker is newer than the installer's is never replaced. To roll a new runner out to several repositories, run `node scripts/sync-targets.mjs` (dry run) or with `--apply`, then commit each repository through its own hook.

When the staged `.omp/review-kit/run-review.mjs` is byte-identical (line endings aside) to the plugin's `templates/review-kit/run-review.mjs`, or the staged `.githooks/pre-commit` to the plugin's `templates/githooks/pre-commit`, the review leaves that file out of the reviewed diff. A commit whose only staged changes are such files is skipped (`review: SKIPPED (no staged changes)`). A hand-edited copy, a runner that still holds an older algorithm, or any doubt (no installed plugin, unreadable blob) keeps the file in review.

**Hook ownership.** The hook template's second line carries a marker, `# omp-reviewer-kit hook-format v1 body-sha256:<digest>`, whose digest covers every other line. A hook whose body still matches its marker is the kit's own, whatever release wrote it, so a plugin update replaces an older kit hook without anyone listing past versions. A hook whose body was edited under an unchanged marker is a conflict and is left alone. A hook from a newer release is never downgraded. Maintainers run `node scripts/stamp-hook.mjs` after every edit of `templates/githooks/pre-commit`; `npm run check` fails until the marker matches the body and the hook format. In the kit repository itself the hook runs `scripts/run-review.mjs` directly.

**Automatic propagation.** Setting up the hook remembers the repository as a small file in `~/.omp/review-kit-targets.json.d/`, next to the owner-edited `~/.omp/review-kit-targets.json` (`OMP_REVIEW_KIT_TARGETS` overrides the path; both are read, so a hand-written list of repositories works too). OMP and Claude Code sessions repair stale installations in the current repository and check other registered repositories within a startup time budget. A missing merge gate is installed without rewriting a healthy pre-commit hook or staging files. Conflicting hooks and newer runners are not overwritten. `tp-*` and the release checkout are never registered. `OMP_REVIEW_KIT_AUTO_SYNC=0` switches automatic repair off.

**Commits that skip the review.** `.githooks` protects a checkout only while git runs it, and another tool can silently point `core.hooksPath` somewhere else. Claude Code Agent Teams writes `<repo>/.git/hooks` into the shared config when it creates a worktree, after which `git commit` runs no review at all. The kit defends against that in four ways:

- A `core.hooksPath` that names git's own default hooks directory, while that directory holds no real hook, is treated as a stray value rather than another tool's choice. Setup, the session start and `sync-targets --apply` put `.githooks` back (in `config.worktree` when the value lives there). Real hooks in that directory stay a conflict when the kit cannot chain into them (see above: a hook that `exec`s, a tracked hook, or a directory outside the checkout); a generated, returning hook such as husky v9's, simple-git-hooks' or lefthook's is chained instead, and the directory is left exactly as that tool made it.
- Setup stores a small shim in `<git common dir>/hooks/pre-commit` that runs the checkout's own `.githooks/pre-commit`, so even a stray value still reaches the review. The shim never replaces another tool's hook, is not written through a symlinked hooks directory, and its marker versions the shim format, not the release.
- Before an agent runs `git commit` (OMP extension `tool_call`, Claude Code PreToolUse hook on Bash), the guard checks which hook git would run. If it is the kit's, nothing happens. If not, it repairs the checkout and says so, or refuses the commit with the reason and the one-line fix. `OMP_REVIEW_KIT_AUTO_SYNC=0` turns the repair off (the guard then only refuses); `OMP_REVIEW_KIT_GUARD=0` turns the guard off. Only repositories that carry the kit's own `.githooks/pre-commit` are guarded.
- `/reviewer-kit:status` prints the effective hook, `/reviewer-kit:doctor` fails when commits here are not reviewed and lists registered repositories that would commit unreviewed, `sync-targets` marks them `NOT-REVIEWED`, and a Claude Code session start warns.

## Models

OMP owns model choice. Configure the `task` role, its fallbacks, and any `task.agentModelOverrides` in `~/.omp/agent/config.yml`. The kit does not read those settings to plan a route, does not pin a model, and does not copy `task` into another role. Its own review agents declare `model: "@task"`, so they use whatever the `task` role resolves to. Note that `agentModelOverrides` silently override an agent's `model:` frontmatter. Provider retry, cooldown and fallback are OMP's; the kit does not add a retry layer.

## Run Records and Live Progress

A review writes one machine-readable record per run outside every repository: `<home>/.omp/review-kit-runs/<runId>.json` (`OMP_REVIEW_KIT_RUNS_DIR` overrides the folder). The record carries the start and finish time, the wall-clock duration, the phases (snapshot, native task, verdict, report), the settled verdict and one entry per stage with its duration, tokens, requests, resolved model and the counts of what it reported. It never carries the reviewer's report, a prompt, a file body or a finding's text, and nothing in it can change a verdict or an exit code: a record that cannot be written is reported once and ignored.

The hook prints the same observation as it happens. `review: run <id> started` comes first, a `review: stage <agent> … <status> (<duration>, <tokens> tok, <requests> req)` line follows every finished stage, and `review: run <id> <state> <duration>` closes the review. `OMP_REVIEW_KIT_PROGRESS=0` silences the live stage lines, so CI logs stay small; the start and summary lines remain.

```sh
node scripts/review-runs.mjs                 # the last 10 runs of this machine
node scripts/review-runs.mjs --all --json
node scripts/review-runs.mjs --repo . --last
node scripts/review-runs.mjs --run <runId>   # one record in full
node scripts/review-runs.mjs --follow <runId>  # watch a running review until it settles
```

The command is read-only: it never writes a record, never stops a review and exits 1 when nothing matches. Inside OMP, `/reviewer-kit:runs` lists the runs of the current repository, and `/reviewer-kit:status` adds the last run's verdict and duration. Records are pruned on the next run: the newest 2000 and anything from the last 90 days stay, a run that is still alive is never deleted, and a record of another schema is ignored rather than migrated.

## Removed in 0.22.0

The native rewrite removed the earlier pipeline and its settings. Do not expect these:

- The model dispatcher, the model preflight, the `task`-to-`default` chain overlay and its reader, the model re-emit, and provider-driven whole-review reruns.
- `OMP_REVIEW_KIT_MODEL`, `OMP_REVIEW_KIT_FALLBACK_MODELS`, `OMP_REVIEW_KIT_MAX_FALLBACKS`, `OMP_REVIEW_KIT_TASK_CHAIN`, `OMP_REVIEW_KIT_PREFLIGHT_TIMEOUT_MS`, `OMP_REVIEW_KIT_REEMIT`, `OMP_REVIEW_KIT_EFFORT`, `OMP_REVIEW_KIT_MAX_TIME` and the other model and chain settings (`audit-range --llm` is the one exception; see below).
- The verdict cache, delta rounds, the context pack, hunter shards, scout baseline and the scout scope planner, the batch gate and its retries, the rejection envelope, the superseded-run stop, and pre-review check execution (`OMP_REVIEW_KIT_EXECUTE`, `OMP_REVIEW_KIT_RED_PROOF`). The old run telemetry and its progress commands went with the pipeline; the native review now keeps its own much smaller record (see Run Records and Live Progress).
- `OMP_REVIEW_KIT_CACHE`, `OMP_REVIEW_KIT_ROUNDS`, `OMP_REVIEW_KIT_SHARD_BYTES`, `OMP_REVIEW_KIT_SCOUT_MAX_FILES`, `OMP_REVIEW_KIT_SCOUT_MAX_BYTES`, `OMP_REVIEW_KIT_TELEMETRY`, `OMP_REVIEW_KIT_SKILLS` and the others that configured them.

Node 18 and 20 are no longer in CI, because the suite now loads the Bun library.

## Environment

| Variable | Effect |
|---|---|
| `OMP_REVIEW_KIT_BUN` | Explicit Bun executable used by the launcher. Otherwise it searches `PATH`, then on Windows tries `%USERPROFILE%\.bun\bin\bun.exe` if Bun is not found. |
| `OMP_REVIEW_KIT_JOURNAL` | `off` disables reuse only for unprepared calls. Prepared reviews use `read-write`. |
| `OMP_REVIEW_KIT_JOURNAL_DIR` | Where journals live (default `<home>/.omp/review-kit-journal`). |
| `OMP_REVIEW_KIT_OMP` | The OMP executable used by the installer and the Claude shell (default `omp`). |
| `OMP_REVIEW_KIT_PLUGIN_DIR` | The installed plugin directory the vendored stub runs. |
| `OMP_REVIEW_KIT_PLUGIN_SPEC` | The plugin specifier the Claude shell installs (default `github:stgmt/omp-reviewer-kit#v<version>`). |
| `OMP_REVIEW_KIT_REPORTS_DIR` | The report root (default `~/Documents/omp-reviewer-kit`). |
| `OMP_REVIEW_KIT_RUNS_DIR` | The run-record root (default `~/.omp/review-kit-runs`). |
| `OMP_REVIEW_KIT_PROGRESS=0` | Silences the live stage lines of the hook; the start and summary lines stay. |
| `OMP_REVIEW_KIT_LANES` | The risk-lane allowlist for stage 2 (see Review Profiles). |
| `OMP_REVIEW_KIT_TARGETS` | The owner-edited target registry file. |
| `OMP_REVIEW_KIT_AUTO_SYNC=0` | Turns off the automatic repair of registered repositories. |
| `OMP_REVIEW_KIT_GUARD=0` | Turns off the commit-time hook guard. |

## Commit-Range Audit CLI

Audit an entire commit range for stealth test weakening, deleted assertions, vacuous checks and neuroslop:

```sh
node scripts/audit-range.mjs <base>..<head>
node scripts/audit-range.mjs <base>..<head> --json
node scripts/audit-range.mjs <base>..<head> --out report.md
node scripts/audit-range.mjs <base>..<head> --llm
```

The CLI runs a deterministic pass across each commit using `SuspicionMap`, aggregates net assert deltas and deleted test files, and optionally invokes the native `review-range-auditor` agent (`--llm`) to adversarially challenge the change history under `skill://range-audit`. The `--llm` run passes no model flag and runs on OMP's default role; the review gate's child runs on the `@task` role.

## Development & Testing

```sh
bun install --frozen-lockfile   # the pinned OMP library
npm test                        # node:test suites under tests/
npm run test:mutation           # the safety mutation gate (every curated mutant must be killed)
npm run check                   # layout integrity and runner drift
```

### Mutation gate execution

The development mutation gate requires Node 22 or newer. It uses four asynchronous workers by default (`OMP_MUTATION_WORKERS` overrides the count for diagnostics). Each worker owns one reusable project copy; the runner restores and verifies every file, mode and path before reuse. Timing-sensitive and process-tree suites run exclusively after the parallel jobs drain.

`scripts/mutation-selectors.json` maps every curated mutant to a calibrated deciding test. An ordinary run verifies its green baseline and then requires an assertion failure from the selected test. A timeout, a process, import or reporter failure, a missing test, or an incomplete catalog blocks the gate rather than counting as a kill. `node scripts/run-mutation-tests.mjs --calibrate-stale` recalibrates only the mutants whose selector no longer fits, keeps proven selectors when part of a run fails, and then runs the ordinary gate over every mutant. Its exit code is always the verdict of the full gate.

### Contract reconciliation

Before any model reads the diff, the review settles the producer/consumer pairs the changed modules contain: an exported `write*/serialize*/encode*/toJSON*` function is called with the arguments its own signature requires (parameters with defaults are left to the writer), and the record it produces is handed to the exported `read*/parse*/decode*/fromJSON*/validate*` function in a child process. A reader that throws on that record blocks the commit and names the file, both functions, the thrown error and the record. Everything else is reported as unproven: `no-pairs` when the diff holds no such pair, `partial` when a pair could not be called (an unknown parameter domain, a reader that needs context, an unparsable module, a path beyond the scan budget), `failed` when the probe itself broke. `OMP_REVIEW_KIT_CONTRACT=off|advisory|block` — default `advisory`: the throw is always reported, and blocking is opted into.

### Delivering an update

Update the marketplace hosts with `node scripts/deliver.mjs`. It installs the released OMP plugin from GitHub (never `omp plugin upgrade`: the marketplace entry can lag the release and move the plugin backwards), updates the Claude Code plugin, and reports whether the shipped hook still names only the hook *format*.

For DSH Desktop, first verify the GitHub archive checksum, release identity and attestations. Extract the archive and point the command at the directory containing the package manifest. The installer checks the contents, **not** archive provenance. Review the preview before applying.

```sh
node scripts/deliver.mjs --target dsh --release-root <extracted-root> --preview
node scripts/deliver.mjs --target dsh --release-root <extracted-root> --apply
node scripts/deliver.mjs --target dsh --release-root <extracted-root> --verify
```

This installs five skills in `~/.agents/skills`, not a second review engine. Existing unknown edits, extra files and links stop the update. Backups and ownership receipts live in `~/.agents/omp-reviewer-kit-dsh`. Use `--home <isolated-profile>` for a rehearsal. Load `using-reviewer-kit` in a fresh session to check discovery.

Repositories are not part of it on purpose. Their `.githooks/pre-commit` carries `hook-format v1` and the digest of its own body — never the release version — so a new release leaves the file byte-identical and no repository is rewritten. The review itself always runs from the installed plugin, which is what the release actually replaces. `scripts/sync-targets.mjs` therefore writes a hook once, for a repository that has none or one from before formats existed, and has nothing to do afterwards.

### When the gate runs

To see what is pending without invoking tests, models or mutations, use `node scripts/release-preflight.mjs --status --json [--review <runId>]` in the originating checkout. Exit 2 means work remains (freeze, review or proof), 1 means an error or confirmed BLOCK, and 0 means the supplied review and certificate match. This observation is **not** release approval: tests are NOT_RUN and release.ready is false. Do not copy private review records into a separate export.

The gate proves the catalog for one state of the bytes, so it runs once per release, on the frozen diff, after the review passed — `node scripts/release-preflight.mjs --require-frozen --recalibrate`. A review round with open findings is not a reason to recalibrate: the diff is about to change.

A passed run stores a certificate in `<home>/.omp/review-kit-mutation/<digest>.json` (`OMP_REVIEW_KIT_MUTATION_CERT_DIR` overrides), keyed by a content hash of the whole working tree plus the gate fingerprint (targets, deciding tests, catalog and the curated definitions), and scoped to the Node version and platform it was measured on. A second preflight on the same bytes prints `mutation certificate - N/N mutants proved …` and runs nothing; any edit anywhere changes the digest and the gate runs again. The certificate only ever skips a repeat run: it cannot turn a failure into a pass, and a failed write leaves the next preflight to run the gate.

The gate is local-only. GitHub Actions does not run it, because a runner cannot see the local certificate and would repeat the whole catalog.

### Live check

The live case of the hook suite runs a real `git commit` through the installed hook with the owner's OMP configuration and spends model budget. It is opt-in:

```sh
OMP_REVIEW_KIT_LIVE_E2E=1 node --test --test-reporter=spec tests/e2e-native-hook.test.mjs > live-e2e.log 2>&1
```
