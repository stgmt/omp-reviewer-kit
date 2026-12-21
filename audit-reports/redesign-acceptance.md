# Review redesign — verification log

## P0: inputs, not release claims

All trees below are local Git objects. The isolated integration worktree is based on `ebb00fe9857f4aec67a7bca38707db5759e1c193`; the user's two indexes and interrupted delivery were not used as test repositories.

| Source | Contract retained | Verification boundary |
|---|---|---|
| Common parent `29753915d8e823c83d891f00f1af7b9dff1434eb` → `ebb00fe` | Evidence identity, stored obligations, measurement index, immutable staged inputs and base | Keep the local evidence input in CLI admission; do not revert to HEAD-only checks |
| Prepared T0 tree `2e10d8960aaec0f720772f3495ded14ae837716a` | Codes, stage diagnostics, journal retention and telemetry | 65 tests across journal, store, summary and recorder passed in a separate export |
| Merge HEAD `3d4c6f84a8de827605d5a6aa7b49266cc4c32ddf`, index `c875aa6a642d45d3bcb9ac3c09979133e9e55a5c` | Ordered parents in snapshot, context, objections, delivery, Git, hook and instructions | Integrated the indexed series once, not the separate unfinished merge edits. The second part is not a released commit |
| Combined control tree `ee873a0eddc6700216d6c227354df1959c2615a7` | CLI uses checked context **and** staged evidence. Merge identity and T0 use the same host | Layout: 144 files. Conflicting telemetry selector has no valid proof on combined bytes. Keep stale until release calibration, never edit its hash to imply a proof |

The combined export ran 152 tests across merge, CLI, evidence, session, objections, delivery, response, telemetry and native rounds: 151 passed; one POSIX-only inactive-hook check skipped on Windows. The separate `node scripts/run-tests.mjs tests/redesign-baseline.test.mjs` failed at all five intended assertions before changes: only line 76 survived; 5/7 plan items; two invalid harness values passed; duplicate h-1 hid absent h-2; bare fix scope and `RESUME` disagreed with the full-review handoff. These are constructed counterexamples, not new production incidents.

`tests/fixtures/round-baseline.json` preserves equality relationships and relative clocks, not private records. The two deliveries total 20 completed attempts (61,508,310 ms), plus one interruption. The committed delivery took 13 attempts (44,891,220 ms), not just its eight semantic ancestors including PASS (21,750,013 ms). Five attempts on the same fix cost 6,402,813 ms. These are past durations, not predicted savings. Correction to the initial plan: the 46 invocations include **one plan command**; INTERRUPTED was a status outcome, not a separate command. Reported zeros do not establish free calls.

## Candidate and decision changes

Control → first clean export `06934d4b3d49270ebeff072b5caabefa49bf2579` → corrected export `c030e7fce97c08bcdc59d5237bd684ab000792a0`. These are **trees**, not releases. First export: Windows, Node 24.17.0, Bun 1.4.1, frozen install; layout 146 files, 1,815 passed / 7 failed / 12 skipped. Two disputes used incomplete test deliveries; two replay seeds were on the wrong Scout protocol; four stale anchors, stale selectors and the preflight assertion accounted for the other three failures. Do not equate an offline suite with a host review or a mutation certificate.

| Input | Control | Candidate | Owning layer / test |
|---|---|---|---|
| Same wording, distinct required tests; seven blockers | Surviving last row / five shown | Both addresses and all seven; unchanged severity | response, projections: redesign-baseline, dispute-address, author-display |
| `present ` or `?` instead of a harness enum | PASS | Incomplete, no PASS. Exact absent does not make an advisory blocking | Scout and verdict: scout-inspection, native-verdict |
| Two replies to h-1, none to h-2 | Unobserved | Missing and duplicate tracked; requiring every reply is **shadow**. A positive ambiguous native ID is not a negative answer | verifier-questions |
| Clean fix with either marker | Mismatched mode and RESUME | BLOCK with FULL_REVIEW; only a separate full review can admit | fix-transition |
| One reworded confirmation of A | Two blockers | One A. Verified disproof is not a repair; independent B remains. Contradictory status is procedural | native-round, author-delivery |
| Record corrected only in working files | Local check could be mistaken for admission | Separate local and admitted results. External observations still come from base | evidence-package |

Six independent negative exports of the corrected tree each produced the intended **assertion failure**: truncate the list to five; treat arbitrary nonempty harness as known; drop fix mode; treat missing as rejected; match coverage on site alone; ignore a positive ambiguous ID. These probes are not selector calibration.

Corrected export: `bun install --frozen-lockfile`, `npm run check` (146 files) and `npm test` (1,837 total, 1,823 passed, 12 skipped, **2 failed**, 719,271 ms). Both failures are release checks: `mutation-catalog` and `release-preflight-cli`. Preflight independently identified **11 stale selectors**, with all 583 original anchors unique. No digest or assertion was overridden. Do not calibrate before an approved review on frozen bytes.

After the full run, tree `6fd46fdf3bd444bcfb8b5c4aa60421f40a38debb` adds only tests in three files; the report itself is excluded from that delta. Focused controls passed: five different authorizations on one tree, a simultaneous duplicate continue (one BUSY, one new attempt), revocation and loss after consumption, warm maintainability confirmation invalidating a cold PASS then replaying without calls, and equal classification of A+B after delta vs direct full for both unchanged and edited tests. These are **not** a second full-suite result. The five-attempt test injects hook outcomes, not provider failures.

### Independent review against the combined control

- **Standards: 2 blocking findings** plus a duplication concern. A positive disposition for an ambiguous lane ID and an edited partial journal could both hide a confirmation. The host now blocks the ambiguity and rebuilds the expected verifier input before reuse. Regression coverage: verifier-questions and native-review-journal. Shadow and admission still have distinct responsibilities; they are not interchangeable counts.
- **Spec: 4 blocking findings**. Fixed the extra synthesis marker defeating the retry limit, the incomplete delivery fixtures, the missing read-only legacy view and the receipt race at bind. The last could start work on an unapproved dispute set. Tests: author-delivery, native-round and delivery-cas. These repairs do not constitute an independent approval of the revised tree.

## §9 verification map

Test names below denote `tests/<name>.test.mjs`. A test covering one boundary does not certify every permutation of the scenario.

| Cases | Owner and executable evidence | Residual risk |
|---|---|---|
| 01–03 | Response: redesign-baseline, dispute-address, author-display, author-delivery | Mixed answers are tested in parts, not a live correction chain |
| 04–07 | Native gate: scout-inspection, stage-diagnostics, verifier-questions, native-verdict, fix-transition | Missing answers remain shadow, not a new veto. A provider returning schema-invalid data is simulated |
| 08–09 | History: native-round, review-response, review-objections | Similar text or a line alone cannot prove a historical dependency; incomplete historical sources are not a labelled first-pass corpus |
| 10–13 | Author, store and process: round-baseline, author-delivery, delivery-cas, native-stage-overlap | Not exhaustive crash injection; a provider may ignore cancellation. Owner must reconcile an ambiguous spend |
| 14–15 | Git and hooks: merge-identity, installer-merge, native-context-review, author-delivery | Windows coverage is not a POSIX result |
| 16, 16а–д | Objections: native-round, dispute-address, author-delivery, delivery-cas, author-preflight-diagnostics | Legacy status is read-only. No claim that an independently installed older writer obeys new locks or can resolve old twins |
| 16е–17 | Evidence: evidence-package, evidence-integrity-regressions, evidence-check-cli | Current package describes prior obligations, not what the next reviewer will discover |
| 18–20 | Native gate: maintainability-delta, fix-transition, native-review-journal, stage-diagnostics | No quality claims for a changed prompt without paired reviews |
| 21–22 | Compatibility and statistics: author-delivery, installer-merge, attempt-analytics | Managed launch and downgrade prevention across all older clients not proved |
| 23 | Scout → Hunter: coverage-handoff; Hunter → Verifier: verifier-questions | Shadow only. A cited test is not a proven test. Legacy skips on shared ranges are ambiguous |
| 24–25 | Evidence and scans: native-assertion-round, native-review-journal, native-stage-overlap | Ledger carry is not reuse of OK. Partial scans may miss items; warm scans cannot use an old key for different questions |
| 26–28 | Authorization, CAS and final acceptance: author-delivery, delivery-cas, native-cancel | No central issuer in the kit. An authorized hook decision does not prove a Git commit |
| 29 | Assignment and display: author-display, stage-facts, native-context-review | Synthetic hostile text, not an assurance of model behavior |

## Recovery and rollout boundary

The optional protected API binds the caller's generation, executor, delivery, inputs and receipts. The **owner** must atomically validate and consume the grant and retain a ledger independent of delivery writes. An ordinary unprotected CLI is not a budget controller. No old writer exclusion, provider billing guarantee or automatic retry is claimed. Cancel fences a subsequent dispatch check and the final admission; it is not a guarantee of terminating work already dispatched.

For rollback, stop new grants and rotate the owner generation first. Let active owners settle. Reconcile even consumed grants without a delivery against the owner ledger, then check delivery revision, run, snapshot, ordered parents, Git ref and reflog. Never refund a missing result automatically. Preserve receipts and answers, use compatible readers only, do not restore the old PASS namespace. If no compatible writer exists, stop new admissions and fix forward. Re-run the affected §9 cases before enabling any writer. This is a rollback procedure, not a claim of a live deployment rehearsal.

P7: see [paired offline probes](round-experiments.md). All four alternatives stay off. P8 remains gated on missing platform and installation evidence, paired pilot authorization, independent review and calibration of the frozen release candidate. No release, live model calls or local update are authorized here.
## Что меняется для автора — 18 декабря 2026 года

**Не установлено.** В отдельной копии агент получает все замечания, не должен исправлять опровергнутую претензию и видит разницу между ошибкой проверки, требованием исправить код и фактом создания коммита. Старые спорные записи доступны для чтения, но автоматически не склеиваются и не разрешают коммит.

В последующей доработке доверенный исполнитель может ограничить число запусков на всю задачу. Две доставки с одним оставшимся разрешением не могут обе его потратить. Смена поколения отменяет старые разрешения, но не восстанавливает остаток. Если разрешили только проверку исправлений, переход к полной проверке требует нового согласования. При отмене хост просит обе активные задачи остановиться. Списания за уже отправленные запросы зависят от провайдера.

После доработки: 71 из 71 проверок управления запусками, отмены и переходов прошли; отдельно 2 из 2 проверок временной установки, включая замену версии 0.42.0 и смену HEAD. Использовался установленный в тестовом репозитории запускатель, а не обновление пользовательского компьютера. Ни экономия денег, ни ускорение работы реальных моделей этим не измерены. Владелец ещё должен подключить защищённый исполнитель. Числа полного прогона ниже относятся к предыдущей сборке.
