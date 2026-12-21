# План тюнинга экономики раундов (round economics)

Дата: 2026-12-16. Статус: черновик плана, код не менялся. Основание: форензика транскриптов DSH (omp-reviewer-kit + tokenplan), количественный срез run-records/журналов за 15–16.12, верификация догфуд-отчёта «5ч правок на 4 коммита» по записям, карта швов кода (`file:line` по снимку рабочего дерева).

Связи: evidence-баги BUG-1…BUG-9 и их исправ fixes — [evidence-reconciliation-remediation-plan-2026-12-16.md](evidence-reconciliation-remediation-plan-2026-12-16.md) (в этом плане не дублируются); рычаги Phase 4b — [ROADMAP.md](../ROADMAP.md) (строки 92–103); coverage-precision — [coverage-gate-test-demand-2026-10-27.md](coverage-gate-test-demand-2026-10-27.md).

## 1. Цель, границы, инварианты

Цель: сократить wall-время и модельный объём на delivery (коммит) при неизменном качестве вердиктов — без ослабления fail-closed и без смены политики PASS.

Границы (binding, из AGENTS.md и evidence-плана):

1. Модели, роли, fallback и квоты принадлежат OMP и `~/.omp/agent/config.yml`. Kit не получает model dispatcher/pin/preflight/retry. 429/fallback — операционная проблема владельца (evidence-план, P1-H), kit со своей стороны даёт только видимость (§3, T0).
2. PASS рождается только полным раундом через `evaluateReview`. Замок anti-salami (PR #112) — три слоя: домен (`src/domain/fix-round-scope.mjs:62-78`), host (`src/native/native-review.mjs:665-671`, `:700`), промпт синтеза (`src/native/stage-tasks.mjs:395-396`). PASS-из-fix-раунда — отдельное решение владельца (§6), в этом плане не предполагается.
3. Журнал не решает вердикт один: `verdictReusable` + `replayMatches` не ослабляются (`src/domain/review-journal.mjs:189-198`, `src/native/native-review.mjs:1024-1041`). Кэши хранят evidence стадий, никогда вердикт и никогда синтез (синтез сегодня не журналится, `src/native/native-review.mjs:558`).
4. Каждый этап — за env off-switch по существующему шаблону (`OMP_REVIEW_KIT_FIX_ROUND=off`, `src/domain/fix-round-scope.mjs:30`), все записи fail-open.

## 2. Измеренная база (что чиним и почём знаем)

| Сигнал | Цифра (знаменатель) | Источник |
|---|---|---|
| Догфуд-заголовок «26 runs / 22 BLOCK / 4 PASS / 293 мин на 4 коммита» | Подтверждён ровно на кластере `tokenplan-freestealth`: 26/26 runs, 22 BLOCK, 4 PASS, 293,11 мин finished, 4 distinct taskHash — по одному initial на коммит | run-records 15–16.12 UTC |
| Окно v2 целиком | 200 runs: PASS 47 (23,5%), BLOCK 142 (71%), FINDINGS 113/142 blocked; медиана wall 503 с, blocked 655 с vs passed 375 с; профиль full медианно ~730 с | run-records (retention: только 15–16.12; ноября нет) |
| Differential (fix) раунды | mode=differential 20/200, медиана 4,96 мин (2,8–25,0); единственная наблюдаемая пара differential→full: 14,29 + 16,12 = 30,41 мин, обе BLOCK/FINDINGS (не «чистая») | run-records `fixRound.mode` |
| `action=FULL_REVIEW` | Не персистится нигде: author-event@1 поля не имеет (0/853), в run-record enum отсутствует (0/200), raw 0/494. Рождается только в неперсистируемом ответе (`src/application/author-delivery.mjs:142-143`) | author-events, runs |
| 429 / fallback | `reviewer.fallbackApplied=true` 189/200 runs; в журналах applied 53/100, во всех 53/53 ошибка «429 OpenCode Go usage limit», chainLength=6, requested `opencode-2/deepseek-v4.1-flash:low` → resolved `opencode-go/…`. Per-stage `providerError` у завершённых стадий конструктивно null (диагностика только для `!stageCompleted`, `src/native/native-review.mjs:702-712`). Задержку от fallback не измеряет никакое поле | runs, journal.json `fallback.*`, логи OMP |
| Отклонённые кандидаты | `response.decisions` по 100 журналам: всего 467 — confirmed 214, rejected 181 (38,8%), без disposition 72; rejected reuse 150, с duplicat 61; конкретный фронтенд-кейс — 12/12 rejected (не 10) | journal.json |
| Required test coverage | Секция в тексте отчёта: 39/62 BLOCK-журналов (53/100 всех) | journal.json `text` |
| Причины BLOCK в run-records | Пусты у 350/350 blocked ALL; единственный источник причин — journal.json `verdict.reasons` (evidence-семейство: 25/62 журналов BLOCK) | runs vs journal |
| Journal reuse в окне | journalHit 0/200; journalKey уникален 189/189 при 17 повторяющихся treeOid; reused stage-строк 1/632 | runs |
| Худшие delivery-войны (транскрипты) | tokenplan D-62b993…: 14 BLOCK-раундов за 241 мин, dispute после r13 не помог; D-430950…: 13 раундов до PASS за 139 мин; ночь 32 BLOCK с правкой evidence на каждой итерации | DSH session.v4 |

Вывод базы: гейт ловит реальные дефекты (догфуд-список содержателен; blocked преимущественно stage-confirmed FINDINGS), но платит за это полными раундами: медианный раунд 8,4 мин, 6–14 раундов на delivery. Evidence-война — второй по массе класс причин (25/62), но главный пожиратель — повторный полный пайплайн на каждое исправление.

## 3. Существующие швы (не плодим новое — расширяем)

Слои как практикуются: чистое доменное ядро без fs/process/model (`src/domain/review-journal.mjs`, `fix-round-scope.mjs`, `review-response.mjs`) → application-оркестрация (`src/application/author-delivery.mjs`) → infra-адаптеры сторов → native-хост (`src/native/native-review.mjs`, `stage-pipeline.mjs`) с модельным портом `runner.run(agent,name,task)` (`src/native/stage-pipeline.mjs:16`). Словарь DDD: delivery (состояния `src/application/author-delivery.mjs:209-222`), round (`src/domain/review-response.mjs:72-101`), obligation/assertion (`openAssertions`, `:52-69`), verdictClass (`src/native/verdict.mjs:33`).

Ключевые факты для дизайна:

1. **Continue** — не отдельная функция, а ветка `authorDelivery`/`attempt`: same-tree развилка (`src/application/author-delivery.mjs:276-310`) уже умеет «не линковать предыдущий запуск, чтобы не менять journal key» (`resumeInputs`, `:291-295`) — прецедент осознанной экономии ключа.
2. **Fix-раунд ≠ differential-план.** `fixScope` сужает вход снапшота до дельты (`src/native/native-review.mjs:148-170`), но гоняет полный пайплайн (`src/native/native-review.mjs:928-990`); `fixRound` (differential literal facts, `src/native/fix-round.mjs:101-154`) работает каждый раунд и уже пересекает деревья — но только буквальными фактами, никогда модельным выводом (`src/native/fix-round.mjs:1`).
3. **Предикат переиспользования стадии** — конъюнкция: валидность записи ∧ совпадение inputs-hash ∧ тот же агент ∧ полнота (`src/native/stage-pipeline.mjs:54`; `stageEntryValid` — `src/domain/review-journal.mjs:171-179`). Доступ — только по `(root, key, stageId)` внутри одного ключа (`src/infra/review-journal-store.mjs:95-102`); кросс-ключевого индекса нет.
4. **Ключ журнала между раундами одного delivery отравлен по построению**: `diffHash` (дельта vs полный), `previous.blockers/required`, `previous.verdictClass/notChecked/unresolved/fixRound.*`, новый `requestFingerprint` на каждый continue (`src/native/native-review.mjs:236-251`). Поэтому stage-cache нельзя строить на сыром inputs-hash — нужен семантический ключ вопроса без volatile-компонентов.
5. **Прецедент content-addressed кросс-ключевого кэша уже есть** — evidence reconciler: ключ `sha256([schema, inputs, repoIdentity, baseSha, recordsSha, path+content…])`, атомарная fail-open запись, валидация схемы (`src/native/evidence/cache.mjs:47-96`; потребление `src/native/native-review.mjs:420-465`). Tier 2 уже строится на нём; stage-cache ему следует.

Честное ожидание: стадии fix-раунда отвечали на дельта-вопрос, полного — на вопрос всего дерева (пути/профиль/`requiredPaths` различаются легитимно). Семантический кэш даст хиты на resume/retry после сбоев, preview→full (scout), повторных полных раундах того же дерева и evidence — но **почти не даст хитов на паре fix→full**. Дешёвый fix→full — отдельная задача политики/дизайна (T2, §6), а не следствие кэша.

## 4. Этапы

### T0. Наблюдаемость (без изменения вердиктов) — недели нет, дни

Зачем: сегодня цепочку delivery без транскриптов не восстановить — причины пусты в run-records, FULL_REVIEW не персистится, исход dispute не пишется, мисс журнала не атрибутируется. T0 делает каждый следующий этап проверяемым.

1. В run-record писать `verdictClass`, `blockKind` и `reasons` (источник уже есть в journal-записи вердикта); пустые `notes/reasons` у terminal-записей — только для running/interrupted.
2. Персистить `action` (FULL_REVIEW / FIX_CODE / ADD_TEST) в author-event и/или run-record — расширение схемы records с версионированием по образцу существующих (`review-run-record@2`).
3. В objection-файл писать исход рассмотрения dispute (ответ/verdict по findingId), а не только receipt.
4. В status-вывод раунда включать класс fallback без маршрутизации: applied + chainLength + класс ошибки (429/quota/auth) из уже существующих полей (`fallback.*` журнала). Модель kit не выбирает и не трогает.
5. Журнальный мисс: логировать/писать в record, какой компонент ключа разошёлся с ближайшим совпадением (`treeOid/diffHash/agentsDigest/configFingerprint/evidence/previous`), чтобы T1/T3 целились по данным, а не по догадкам.

Критерий выхода: по сохранённым записям одного окна воспроизводятся — пары rounds→COMMITTED, доля differential, доля fallback по классу ошибки, распределение причин мисса журнала — без обращения к транскриптам.

### T1. Stage-cache по семантическому ключу вопроса (швы №5–7 карты швов)

1. Доменное правило в `src/domain/review-journal.mjs` рядом со `stageEntryValid` (или новый модуль по образцу `fix-round-scope.mjs`): `stageCacheKey({stageId, agent, questionDigest, kitVersion, agentsDigest})`; `questionDigest` собирается в `planSteps` из фактических детерминант стадии без tmp-путей и без `previous.*/requestFingerprint`: scout — `changedPaths+diffHash+fileClasses+digest контекста/objections`; hunter — то же + lane + budget; verifier — то же + digest predecessor data; maintainability — digest candidate-файла + policy. Первый режим — delivery-scoped (repository+task в ключе, как у evidence, `src/native/evidence/cache.mjs:40-43`); глобальный шаринг — отдельным решением позже.
2. Предикат `stageCacheEntryValid` = та же конъюнкция с заменой `key` на `cacheKey` + schema-гейт кэша (образец `readEvidenceCache`, `src/native/evidence/cache.mjs:63-73`).
3. Стор по образцу evidence: атомарно, fail-open, вне репозитория; env `OMP_REVIEW_KIT_STAGE_CACHE_DIR`, выключатель `OMP_REVIEW_KIT_STAGE_CACHE=off`.
4. Подключение: pipeline-порт (`src/native/stage-pipeline.mjs:52-58`) получает fallback-чтение после journal-miss; адаптер в `stageJournal` (`src/native/native-review.mjs:374-399`) пробрасывает чтение/запись. Порядок: journal → stage-cache → модель. Синтез не кэшируется. Запись — только валидной полной стадии (как сегодня пишет pipeline, `src/native/stage-pipeline.mjs:68-71`).

Тесты: `tests/review-journal.test.mjs` (тот же вопрос при разных `previous.*` → хит; изменился predecessor data → мисс), `tests/stage-pipeline.test.mjs` (cross-key fake за тем же портом, инвалидация по predecessor), `tests/native-review-journal.test.mjs` (стадии переиспользованы при сменённом ключе раунда; вердикт при этом НЕ переигран), `tests/evidence-cache.test.mjs` как шаблон для нового стора.

Критерий приёмки (замер тем же срезом, что §2): reused-стадий на continue > 0 стабильно; медиана wall same-tree раундов ↓; ни одного случая PASS без полного `evaluateReview` этого раунда (регрессия в тестах).

### T2. Пара differential→полный: дешёвое следствие чистого fix

Факт базы: единственная наблюдаемая пара — 30,41 мин суммарно, обе стороны FINDINGS; «чистый fix» по записям не верифицируется (журнала для differential не сохранилось). Поэтому сначала T0, потом измерение на n>1.

Варианты (порядок внедрения = порядок обратимости):

- **T2a (рекомендуется первым, без смены политики):** обобщить прецедент `resumeInputs` — второй полный раунд на том же дереве после clean fix (`causes: []`, `src/domain/fix-round-scope.mjs:74`) не платит штрафом линковки: `previous.*` не входит в fingerprint именно этого перехода, а `previousResponse` для evidence-carry берётся отдельным каналом (`src/infra/review-session.mjs:27-33`). Эффект: ключ полного раунда совпадает с «чистым» ключом того же дерева → T1 даёт хиты, детерминированные анализы не повторяются. Anti-replay инвариант сохранить тестом: неизменное дерево без clean-fix промежуточности по-прежнему ESCALATE, а не новый вердикт.
- **T2b:** не повторять детерминированные пред-стадии (maintainability/reuse/compat/contract, `src/native/native-review.mjs:268-327`) на том же дереве по digest входа (они CPU, не модель; эффект мал — делать только если T0 покажет заметную долю).
- **T2c (политика, §6):** PASS из чистого fix-раунда при доказанных условиях. По умолчанию НЕ реализовывать.

Критерий: суммарное wall пары differential→full ↓ (baseline T0-замера); rounds-to-COMMITTED не растёт; доля eventual PASS на delivery не падает.

### T3. Стоимость хантеров и верификатора (ROADMAP Phase 4b, без даунгрейда моделей)

По одному рычагу за PR, каждый за своим env off-switch, эффект замеряется T0-срезом:

1. **Verifier batching** (ROADMAP:102): rejected решений 181/467 — верификатор платит запросами за кандидатов, которые могли уйти батчем. Батч независимых кандидатов в меньшее число вызовов; предикат подтверждения (`src/native/verdict.mjs:161-185`) не менять.
2. **Lane partition по file-class** (ROADMAP:101): correctness-хантер — медиана 316 с, 43% stage-времени окна. Разрезать лейн по классам файлов с сохранением общего бюджета запросов на стадию.
3. **Content-aware scoping** (ROADMAP:98): doc/spec/prompt-only дифф — редуцированный лейн вместо полного executable-пайплайна; coverage-машинерия и так только для harness-executable классов.

Критерий: медиана duration/tokens hunter-стадии ↓ при неизменной доле confirmed/rejected (качество отбора не деградирует — сверка по `decisions`).

### T4. Coverage-demand precision (только по данным T0)

Факт: секция Required test coverage в 39/62 BLOCK-журналах; догфуд-жалоба — требования тестов на декоративные строки. Действующие освобождения Phase 4a уже есть (impact floor, test-class, per-entry harness — [ROADMAP.md](../ROADMAP.md):86–90), ослаблять их не предлагается.

1. Из T0-причин посчитать, какая доля блокирующих coverage-требований приходится на non-executable классы (копирайт-строки UI, документальные блоки) при формально выполненных impact/harness условиях.
2. Если доля значима — предложение владельцу: новые reject-grounds в контрактах хантера/верификатора для non-executable строк (по образцу harness-mismatch ground), промпт-уровень, семантику вердикта не трогать. Если не значима — этап закрывается замером.

### T5. Context preflight UX

В tokenplan-транскриптах CONTEXT_REQUIRED на гейте ×351 при сыром `git commit` ×976. В hook-пути отказ контекста печатает точную одно-строчную команду `submit` + повтор (проверить текущий текст при реализации), чтобы цикл «коммит → отказ → submit» был одним копипастом. Метрика: CTX-отказов на delivery до/после.

## 5. Последовательность и проверка

Порядок: T0 → T1 → T2a → T3 (по одному рычагу) → T4 по данным → T5 когда удобно. Каждый этап: `npm test`, `npm run test:mutation` только по правилам `.claude/skills/mutation-fast-default/SKILL.md` на замороженном диффе перед релизом, `npm run check` (`AGENTS.md`). Тесты — детерминированные, без LLM; сценарии — синтетические снимки по образцу существующих сьютов. Замер эффекта — повтор среза §2 на новом окне тех же хранилищ; сравнение с baseline только при сопоставимых знаменателях (retention обрезает историю до ~200 последних записей).

## 6. Открытые решения владельца

1. **PASS из чистого fix-раунда (T2c):** разворот anti-salami PR #112. Рекомендация этого плана — не делать; сначала T1+T2a. Если делать — отдельное зафиксированное решение с риском нарезки на «проходящие» дельты.
2. **Enforce unit** (`OMP_REVIEW_KIT_ENFORCE_UNIT=1`): advisory уже есть (`src/native/native-review.mjs:189-193`); включение меняет протокол автора — только явным решением.
3. **Coverage на декоративных строках (T4):** ослаблять ли контракты хантера для non-executable классов после замера.
4. **Глобальный vs delivery-scoped stage-cache sharing** (T1): первая версия — scoped; расширение — отдельным решением о доверии между репозиториями.
5. **Квота/429:** восстановление квоты или смена fallback в OMP-конфиге владельца (evidence-план P1-H). Kit-код это не трогает ни в одном этапе.

## 7. Итоговая формулировка для тикета

> Сократить экономику раундов reviewer-kit без ослабления fail-closed и без смены модели/политики: T0 — персистить причины, FULL_REVIEW-action, исход dispute, класс fallback и атрибуцию мисса журнала; T1 — stage-cache по семантическому ключу вопроса по прецеденту evidence-cache (journal → cache → модель, синтез не кэшируется, вердикт не переигрывается); T2a — обобщить `resumeInputs` на переход clean-fix→full без штрафа линковки; T3 — verifier batching, lane partition, content-aware scoping по ROADMAP Phase 4b; T4 — coverage-precision только по замеру T0; T5 — одно-строчный context preflight. PASS-из-fix и enforce-unit — отдельные решения владельца. Каждый этап за env off-switch, эффект измеряется повторным срезом тех же логов.

## 8. Адверсариальное ревью плана (2026-12-16, два независимых разбора)

Вердикт: диагноз (§1, §3) и границы плана верны, но два несущих механизма в записанном виде не дают обещанного эффекта, часть T3 описывает уже существующее, а измерительная база ротируема и смешана. Ниже — что ломается, потолки и пересобранная последовательность. Разделы выше, помеченные как superseded, читать только с этой §8.

### P1 (ломают записанную форму)

1. **T2a недостижим как написан.** `previous.*` отравляет ключ в трёх местах: evidence-компонент (`previous.blockers` + `openAssertions`, native-review.mjs:222,243), `contextFingerprint` (:246-248) и `requestFingerprint` = prepared id + contextDigest (:236; digest включает `previous_run_id`, commit-context.mjs:210 и меняется на каждый continue). Убрать один список — ключ всё равно не сойдётся.
2. **T1 digest небезопасен и оптимизирует хвост.** Снапшот — всё дерево индекса; digest из changedPaths+diffHash не видит неизменённых файлов вне диффа (контрпример: evidence-коммит двигает HEAD, меняется сигнатура библиотеки вне диффа — хантер судит вызов по мёртвой сигнатуре; scout строит consumers по всему дереву, native-review.mjs:947). В ключе плана нет repoIdentity (evidence-cache включает её именно против коллизий, cache.mjs:40-42) и нет модели. Потолок T1 на окне: только same-tree повторы — 16/200 прогонов, 235/2146 мин wall = 10,9%; реалистично 3–8% (синтез и детерминированные анализы не кэшируются, каскад миссов по predecessors). Главный пожиратель — changed-tree раунды (81 full на 899 мин, 42% wall), где ключ плана миссит по построению.
3. **T2a целится в переход с частотой 0 в окне.** Чистых (clean) differential в 200 записях нет ни одного (0/20; единственная пара — обе FINDINGS). В более широком приватном response-сторе (582 файла с 12.12, без prune — план его не заметил) differential 47: 34 clean / 13 blocking — базы для критерия T2 в run-records нет. Прецедент `resumeInputs` работает только при PROCEDURAL и пустых блокерах; clean-fix ветка специально линкуется «so the history stays continuous» (author-delivery.mjs:282-284) — обобщение противоречит задокументированному намерению, а предикат перехода план определяет по `causes`, хотя персистится `requiresFullReview` (native-review.mjs:694-695).
4. **База §2 — cap-обрезок, критерии нефальсифицируемы.** 200 runs и 100 журналов — ровно retention cap; окно ротируется быстрее, чем пишется план (за время аудита PASS 47→50). Внутри окна смешаны версии кита с медианами 381 с (0.48.0) и 753 с (0.43.0) и профили 245/771 с — Simpson-сдвиг больше любого эффекта тюнинга. Журналы survivor-biased (не пишутся зависшие/нестабильные вердикты, native-review.mjs:720-748; 95% full против 73% в runs).
5. **T0 в записанной форме хоронит baseline.** Bump схемы @2→@3 делает все текущие записи нечитаемыми (`readRunRecord` null при чужой схеме); прецедент кода — аддитивные поля внутри @2. Реальная работа T0 мала и другая: `reasons` зануляются осознанно при наличии response (review-telemetry.mjs:190 — дизайн-выбор, не баг; сырые reasons содержат пути/хэши и ломают границу record), `verdictClass` уже персистится, отсутствует только `blockKind` в нормализаторе, а `recordStages` выбрасывает providerError/attemptedModels/fallbackChainLength, которые умеют и нормализатор, и печать статуса.
6. **429: знаменатели смешаны, сигнал насыщен.** 189/200 — fallback синтеза; 53–56/100 — только сохранённые журналы; по завершённым стадиям диагностики не существует конструктивно (только `!stageCompleted`, native-review.mjs:707-712), а attempts без таймингов — задержку от 429 не измерит даже T0. Контрпричинная гипотеза «wall съедает обход chainLength=6 при мёртвой квоте» данными от гипотезы плана не отделяется.
7. **T3 частично фантом.** Верификатор уже один вызов с батчем кандидатов в промпте (native-review.mjs:967-988; requests — tool-reads внутри TaskTool); content-aware редуцированный путь уже существует профилем spec-docs (file-class.mjs:247-269). Реальный остаток T3: усечение списка reuse-кандидатов (150/181 rejected) и lane partition как эксперимент на mixed-diff, не обещание.
8. **Security stage-cache слабее журнала.** Консьюмер верит валидной записи без replayMatches; для verifier поддельный/устаревший кэш с пустыми confirmed даёт синтетический PASS-гейт (verdict.mjs:424-425) — у evidence refilter существует (requireAssertions/markLate перевычисляются), у hunter/verifier в плане refilter нет.

### Что выживает

Инварианты §1 (три слоя anti-salami, синтез не кэшируется, журнал не решает вердикт, граница квоты), факты §3 (fixScope ≠ differential-план; ключ отравлен по построению; resumeInputs-прецедент), честное «fix→full хитов почти не даст», направление T0 (только enum, без сырых reasons), measure-first в T4, отказ от PASS-from-fix по умолчанию как ценностное решение (не экономическое), env off-switches и fail-open сторы.

### Потолки (пересчёт на живом окне аудита)

- T1: ≤10,9% wall, реалистично 3–8%.
- T2a: в окне 0 мин (нет чистых переходов); вместе с T1 на целевом переходе ≈0. Реально второй полный проход снимают только PASS-from-fix (~16 мин/переход) или per-file reuse кандидатов — оба вне записанной формы плана.
- Расширение eligibility fix-раунда (8 путей/300KB): гипотетически ~6% wall. Enforce-unit: конфаундированный верх ~20% (цепочки >10 путей process-окна усечены слева — эффект завышен).

### Пересобранная последовательность (supersedes §4–§5)

0. **Приземлить evidence-WIP** (закоммитить работу §9 evidence-плана) и перебазировать план: все file:line и цифры §2 писались по грязному дереву (22 modified файла, включая native-review.mjs +156 строк — ровно поверхности T1/T2). До этого измерить «до» нельзя: evidence-фиксы сдвинут базу сильнее тюнинга.
1. **T0-lite (часы–день, без bump схемы):** аддитивно в @2 — `blockKind`, kinds из `verdict.causes`, fallback errorClass/chainLength, причина неэлигибельности fix-раунда + размер дельты; passthrough providerError в `recordStages`; причины не писать сырыми в record (граница telemetry:139). Поднять retention (200→2000 стоит ~ноль при записи 2,7 КБ) и починить prune сиротских stage-директорий без journal.json (492 директории/1505 файлов бессмертны и недостижимы, review-journal-store.mjs:127-133). Baseline — стратифицированный (version×profile×size, только полные цепочки по taskHash; долговечный слой раундов — приватный response-store, а не author-events). Kill-критерий wall-KPI: если две недели одинакового состава расходятся по медиане >25% — мерить rounds-to-PASS и reuse-счётчики, не wall.
2. **Офлайн-симуляция T1** на тех же 492 сиротских stage-директориях (бесплатный датасет): хиты по нормализованному тексту задачи. Kill T1: симулированный потолок <5% wall. Если строить — только scout+maintainability, ключ с treeOid/baseSha/headOid/model/repoIdentity, hunter/verifier — после дизайна refilter.
3. **Нулевые эксперименты владельца (недели, ноль кода):** `OMP_REVIEW_KIT_ENFORCE_UNIT=1` на одном семействе репо; widening eligibility fix-раунда за env. Метрика: wall-to-PASS на цепочку в стратах. Kill: clean-доля differential растёт выше ~50% (налог пустого перехода) или раунды растут быстрее снижения wall.
4. **T2a — только переписанный и по данным:** предикат по `requiresFullReview`, нормализация всех трёх компонентов ключа явно, тест на уровне хоста; старт при ≥10 измеренных чистых переходах из T0-lite/response-стора. PASS-from-fix — отдельным решением при ≥30 проспективных чистых переходах и shadow-аудите ≥98% «full после clean-fix не находит внедельты».
5. **T3 урезать:** замер и усечение списка reuse-кандидатов; lane partition — экспериментом на mixed-diff с kill по падению confirmed-доли или потере кросс-файловых находок. **T4** — только замер по journal details до прунинга. **T5** — отложить: хук уже печатает точную Next-строку (review-application.mjs:31); счётчики 351/976 — grep-хиты одного кластера, не deliveries.

### Открытые решения — с условиями переворота

- PASS-from-fix: перевернёт проспективный замер выше (≥30 чистых, ≥98% shadow-clean), экономика окна сама по себе его не оправдывает и не опровергает.
- Enforce-unit: перевернёт недельный env-эксперимент (шаг 3).
- Coverage-декоратив: перевернёт доля блокирующих coverage-класса на non-executable ≥15% BLOCK после T0-lite (секция в отчёте ≠ причина).
- Cache scope: перевернёт офлайн-симуляция (кросс-delivery хиты ≥30% повторов → repo-scoped ключ, как у настоящего evidence-прецедента cache.mjs:40-43,28 — с repoIdentity+baseSha, но без task, вопреки записи §4/T1).
- Квота/429: естественный эксперимент смены конфига владельцем со стратификацией до/после; в текущем окне не-fallback n=10 без единого PASS — дисперсии нет.

### Статус реализации (2026-12-16 вечер)

- **Шаг 0 — выполнен:** evidence-WIP приземлён коммитом `ebb00fe` («Land evidence reconciliation integrity fix (BUG-1..BUG-9)», 25 файлов) после пяти раундов ревью суммарно ~210 мин wall (46+54+42+42+26): scout incomplete/timeout трижды, hunter timeout трижды, verifier timeout один раз, maintainability-блокер снят dispute с переворотом (группы — предсуществующий идиом опционных мешков, что верификатор подтвердил по HEAD). Полный сьют перед коммитом: 1721 pass / 0 fail / 11 skipped; `npm run check` ok. Логи инцидентов в коммит не входили.
- **Шаг 2 (офлайн-симуляция T1) — ВЫПОЛНЕНА ДО T0-lite, вердикт: T1 убит как спроектирован.** По всем 1880 stage-записям журнала (1840 валидных, 128,4 млн мс stage-времени): кросс-ключевых дублей по `(stageId, inputs)` — 29 групп; наивный потолок экономии 97,8 мин stage-времени = 4,32% суммы wall v2-прогонов. Но 93,4 из 97,8 мин даёт одна группа maintainability (51 запись, один inputs-хеш на все ключи и даты) — у стадий без предшественников (scout/maintainability) `inputs` не несёт вопроса и коллидирует константно. Остальные дубли — нулевые по длительности тест-артефакты; единственная подлинная пара с длительностью — scout, 265 с (~0,2% wall). Потолок <5% подтверждён с запасом: стор не строится; пересмотр возможен только с ключом от нормализованного текста задачи и refilter для hunter/verifier.
- **Шаг 1 (T0-lite) — реализован в рабочем дереве:** аддитивно в схеме @2 — `blockKind` (enum + `full-review-required`), `causeKinds` (dedup/filter по тому же множеству), `fixEligibility {eligible, reason, deltaPaths, deltaBytes}`, `reviewer.fallbackChainLength`, `reviewer.fallbackErrorClass` (`classifyFallbackError` в домене; сырой текст ошибки и причины в запись не попадают); passthrough `providerError/attemptedModels/fallbackChainLength` в `recordStages` (нормализатор их уже умел). Retention поднят: `RUN_RECORD_KEEP=2000`, `RUN_RECORD_KEEP_DAYS=90`. `pruneJournals` теперь удаляет kit-shaped сироты (`stages/` без finished journal) старше `maxAgeDays` по mtime каталога/`stages/`; свежие сироты остаются resume-состоянием, чужие каталоги не тронуты. Диагностика завершённых стадий сознательно не расширена: запись их transient providerError в journal-сводки ломает replay-линии хоста («stage failed» для восстановленной стадии); синтез-уровень сигнала (applied/chainLength/errorClass) сохраняется.
- Остаётся: накопление записей с новыми полями для будущих срезов; шаги 3–5 — по данным и решениям владельца.
- **Стратифицированный baseline (срез 2026-12-16 вечер, 182 finished v2-записи текущего окна):** размер доставки доминирует — ≤10 путей: n=110, медиана 340 с; 11–25 путей: n=35, медиана 1111 с; >25: n=37, медиана 1072 с; oversize-доставки (72/182) съедают ~65% суммарного wall. По версиям внутри страт медианы различаются (0.48.0 full ≤10: 333 с; 0.43.0 full ≤10: 521 с) — состав репозиториев/нагрузки по версиям разный, ускорение этим не доказывается. Полные цепочки (первая retained-запись `followUp=false`): 65, из них PASS в окне достигли 46; rounds-to-PASS медиана 1 (24/46 — первый раунд), хвост до 14. Приватный response-стор (589 файлов): fix-раундов 47 — clean 34 (72%), blocking 13.
