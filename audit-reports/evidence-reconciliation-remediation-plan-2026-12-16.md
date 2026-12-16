# План исправления evidence reconciliation

Дата: 2026-12-16. Статус: черновик плана, код ещё не менялся. Документ объединяет проверенные дефекты инцидента `omp-spec-kit-integrate` (kit `0.48.0`) и пункты со скриншота разбора; пункты, которые уже были предложены в [dogfood-omp-spec-kit-2026-12-11-supplement.md](dogfood-omp-spec-kit-2026-12-11-supplement.md), помечены отдельно.

## 1. Цель и границы

После исправления evidence gate должен одновременно:

1. никогда не подтверждать (`verified`) asserted value, если assertion в проверяемом снимке не принадлежит названному тесту и не совпадает с ним;
2. не создавать вечные блокеры из-за формата имени поля, модельного `unit` или потерянной идентичности;
3. не прятать реальное недоказанное assertion как `late` из-за переформулировки модели;
4. давать автору локальную диагностику и шаблон, который действительно закрывает конкретное обязательство;
5. сохранять base-only доверие к evidence и не принимать непроверенные значения только ради зелёного результата.

Вне рамок плана: выбор модели, fallback, квоты и `~/.omp/agent/config.yml`. Они принадлежат владельцу и OMP; kit-код не получает model dispatcher/pin/preflight/retry. Отдельным решением владельца остаётся tiered same-commit evidence (`P0-1'` в dogfood-отчёте).

## 2. Проверенная база и что считается багом

### 2.1. Дефекты, подтверждённые на инциденте и коде

| ID | Приоритет | Дефект | Доказательство / место в коде |
|---|---|---|---|
| BUG-1 | P0 | `verified: true` может быть выдано assertion, которого нет в заявленном тесте. В последнем раунде строки 368–370 (`stored`, чтение без проверок) подтвердили `error.*` и `phase: pushing`, хотя реальные проверки лежат в другом тесте, строки 396–398. | `src/native/native-review.mjs:1142-1157` берёт строку по номеру модели; `src/domain/review-assertions.mjs:74-82` не сверяет текст assertion и принадлежность тесту. Сохранённый ledger раунда `5b9fa2`: 5 записей с `verified: true` на строках 368–370. |
| BUG-2 | P0 | Одинаковые тексты assertion перезаписывают друг друга в индексе recheck. `assertionSite` — хеш только текста строки; `Map.set` оставляет последнюю строку, поэтому проверка может переехать из теста в тест. | `src/native/evidence/round.mjs:43-48`; в `writepath.test.mjs` одинаковый `causeCode` assertion на 667 и 756. Эксперимент: после нормализации алиаса и unit обязательство 667 переехало на 756. |
| BUG-3 | P0 | `missing_fields` в форме `assertions.<field>` навсегда не совпадает с `field`. Хост склеивает оба написания, матчер требует, чтобы каждое имя было равно `check.field`. | `src/native/evidence/manifest.mjs:703-706`; `round.mjs:71-75`; `src/domain/review-response.mjs:56-66`. |
| BUG-4 | P0 | Модельный `unit` входит в identity и exact-match. Один и тот же результат имеет unit `path`, `path:line`, `path:wrong-line`; старые обязательства застревают на первом варианте, новые identity становятся `late`. | `src/domain/review-assertions.mjs:47-59`; `src/native/evidence/manifest.mjs:587`; `round.mjs:67-134`. |
| BUG-5 | P0 | Проверка без `unit` допустима схемой агента, но детерминированный recheck возвращает `null` и создаёт новый локальный блокер без scenario/field/unit; `evidence check` называет его `uncheckable` и не даёт шаблона. | `agents/review-evidence-reconciler.md:7`; `round.mjs:67-114`; `src/application/evidence-check.mjs:256-267`. |
| BUG-6 | P1 | `late` определяется по сырой identity и неизменности байтов теста. Evidence-коммиты не меняют тесты, поэтому новая формулировка той же проверки становится advisory; старые/отравленные проверки остаются блокерами. Late не попадает в assertion ledger. | `src/native/native-review.mjs:1188-1233`; инцидент: 6 late в раунде 2, 3 late в раунде 4, 0 закрытых evidence-блокеров в раунде 4. |
| BUG-7 | P1 | Нет канонической таблицы формата строки и row-lint. Встречались top-level `outcome: APPLIED`, `ok: false` вне `assertions`, массивы против скалярного `value_type`, дубли с разными значениями, старые строки-«отравители». Матчер возвращает generic `not_proven`, а `unproven` для уже `not_proven` check теряет причину. | `manifest.mjs:614-629`; `manifest.mjs:646-713`; README/skill содержат только минимальный пример; `round.mjs`/`evidence-check` не валидируют сами JSON-строки. |
| BUG-8 | P1 | `evidence check` печатает шаблон, который не закрывает обязательство, если его блокирует `missing_fields`/identity; шаблон не проверяется на фактическую применимость. | `src/application/evidence-check.mjs:293-335`; воспроизведение: шаблон F-42d6/F-b3a0/F-2600/F-a484 без исправления matcher даёт 0/4. |
| BUG-9 | P1 | Список `late`/pending и история не сохраняют identity, достаточную для распознавания переформулировки на следующем раунде. | `native-review.mjs:1200-1220`; ответы `1c0de8`, `bc4818`, `5b9fa2`. |

### 2.2. Разбор скриншота: что реально, что уже в плане, что отвергается

| Пункт скриншота | Решение | Куда отнести |
|---|---|---|
| «Каждый assertion в изменённых тестах требует отдельную строку; ~90 assertion → ~90 строк» | **Частично верно, но не совсем.** Одна JSONL-строка может нести много полей в `assertions`; 43 уникальные пары test+scenario покрывали 93 строки инцидента. Реальный объём создают один check на assertion, дубли из-за unit и отсутствие группировки шаблонов. | BUG-7/G; `prepare`/review unit уже советует split. Tiered same-commit evidence — существующий `P0-1'` dogfood-плана, отдельное решение владельца. |
| «Формат строки нигде не задан одним шаблоном; слои BLOCK: вложенность, `outcome`, `ok`, `stagedPaths`, `unit`, номера строк» | **Верно.** `evidence preview` и `evidence check` уже существуют (`0.48.0`), но не закрывают канонический формат, row-lint, diagnostic reasons и шаблоны для массивов. | BUG-7/BUG-8; расширить существующие `P0-2`/`P0-3` dogfood-плана новыми задачами F1–F5, а не считать их уже решёнными. |
| «Снимок доставки заморожен; все evidence-коммиты навсегда late; журнал переигрывает старые вердикты» | **Для инцидента неверно.** HEAD перечитывался каждый раунд (`12ca2150 → 6f20133b → 8caed370 → 585ab9b9`), полные стадии запускались; 7 evidence-блокеров реально стали `fixed` (не 43 — 43 было «prior findings rechecked»). Настоящая «заморозка» — identity обязательства, первый модельный `unit` и старые строки records; плюс late-эвристика. | BUG-2/BUG-4/BUG-6. Журнал и base-only читать не менять; добавить регрессию, что смена evidence даёт новый ключ. |
| «Основная модель без квоты; дешёвый fallback строже и плавает» | **Квота/429 подтверждена, «строже» не доказано.** Во всех четырёх раундах evidence-реконсилер шёл на `opencode-go/deepseek-v4.1-flash:low`; эксперименты воспроизводят часть ошибок без модели. | Не bug kit-кода; операционное действие владельца (H1). Устойчивость протокола — BUG-3/4/5/7. |
| «Мои ошибки: dispute-тексты, supersedes-цепочки — я исправил» | В kit нет механизма `supersedes` для records; старые строки не заменяются матчером автоматически. Это не отменяет необходимости явного replace/lint. | F1/F2; не считать исправленным. |

### 2.3. Исправление неверных выводов прошлого разбора

- «База заморожена» — неверно; перечитывается каждый раунд.
- «43 evidence-обязательства закрылись» — неверно; `fixed` по evidence в истории: 7. `43 prior findings rechecked` в отчёте — другое число.
- «Правильные значения уже были под `:239`» — неверно для проверенного коммита `585ab9b9`; они были под `unit` без строки и `:262`.
- «Достаточно 43 строк, по одной на test+scenario» — не доказано; identity измерения шире пары test+scenario.
- «Fallback строже основной модели» — не подтверждено телеметрией.
- Рекомендация массово подставить `unit: "1"` и удалить лишние `missing_fields` без привязки assertion — опасна: на инциденте она превращает 10 блокеров в `ok`, но часть из них переезжает на чужую строку из-за BUG-2.

## 3. План работ

### P0-0. Заморозить цикл и зафиксировать регрессии

Без изменения исходников:

- не запускать новые модельные раунды по текущей доставке до готовности P0-исправлений или явного решения владельца о workaround; уже запущенный процесс не убивать — дождаться его результата и зафиксировать факт;
- добавить минимальные детерминированные тесты-репродукции (без приватных артефактов и без LLM):
  - строка 368–370 не подтверждает `error.*`/`phase: pushing`;
  - одинаковый assertion на 667 и 756 даёт разные site/принадлежность тесту;
  - `field: "x"` + `missing_fields: ["assertions.x"]` закрывается строкой `assertions.x`;
  - `field: "x"` + `missing_fields: ["x", "y"]` не закрывается одним x;
  - `unit` locator и пустой `unit` не создают вечный synthetic blocker;
  - повторное появление локатора на неизменном тесте не становится `late`, если site уже был открыт;
  - шаблон `evidence check` проверяется матчером на фактическую применимость.
- Зафиксировать зеленый baseline до правок; не трогать staged-дерево `omp-spec-kit-integrate` и не делать `--no-verify`.

Критерий выхода: есть падающий тест на BUG-1/BUG-2/BUG-3 и повторяемый сценарий BUG-4/BUG-5.

### P0-A. Целостность assertion: хост определяет, что и где проверяется

Задачи:

1. Ввести канонический `assertion anchor`: `test_path`, `test_name`, диапазон тестового блока, номер строки, точный текст строки (hash), поле/ожидаемое значение, извлечённые хостом из staged snapshot. Для JS/TS использовать существующий `@babel/parser` (как в maintainability/contract), для Python — stdlib `ast`; fallback — строгий сканер, но без права выдавать `verified` при неоднозначности.
2. Убрать `last-write-wins` в `round.mjs:43-48`: site map должен хранить список кандидатов и фильтровать по тестовому блоку/`test_name`; одинаковый текст в разных тестах — разные anchor; два одинаковых assertion в одном тесте — ambiguous/not_proven.
3. В `assertionLedger` `verified` выдавать только при совпадении host anchor с check, совпадении теста и фактического expected; `test_line` и `assertion` от модели — подсказка, а не доказательство. Если строка не является assertion или не принадлежит named test — `not_proven` с причиной, не `ok`.
4. `attachAssertionLines`/`assertionSite` должны возвращать структурированный anchor; не обрезать значимую часть assertion до 200 символов без явной пометки.
5. Регрессии: инцидент 368–370 vs 396–398, 667 vs 756, вложенные helper-функции, параметризованные тесты, переименованный тест, несколько assertion на одной строке.

Критерий выхода: ни один `verified: true` не возникает без host-validated anchor; все старые ложные записи инцидента дают `verified: false`; легитимные записи 396–398 и 667/756 подтверждаются в правильном тесте.

### P0-B. Нормализация `missing_fields` без потери требований

1. Ввести один канонический парсер поля: `assertions.<path>` → `<path>` только как алиас, если он совпадает с `field`; дедуплицировать `x` и `assertions.x`.
2. Имена identity-полей (`test_name`, `scenario`, `unit`, `behavior_kind`, `provider`, `test_path`, `test_line`) не считать measured missing fields — они проверяются отдельно. Если модель перечислила их как missing, нормализовать и объяснить.
3. Настоящие дополнительные measured fields (`x` + `y`) не удалять молча: либо создать отдельное обязательство на `y`, либо оставить check `not_proven` с явным `missing: [y]`. Один x не может закрыть оба.
4. В `round.mjs` не склеивать два написания; в `unproven` всегда перезаписывать причину (не возвращать старый check без reason).
5. Тесты на все варианты, включая инцидентные `F-42d6`, `F-b3a0`, `F-2600`, `F-a484`.

Критерий выхода: алиасы не блокируют корректную строку; дополнительные реальные поля остаются недоказанными с понятной причиной; старые records не требуют ручной переписи из-за `assertions.`-префикса.

### P0-C. Разделить `unit`, тестовый локатор и identity обязательства

1. Зафиксировать две сущности:
   - `test_locator` (`path:line`, `test_name`, site anchor) — местоположение assertion;
   - `measurement_unit` (например `calls`, `ms`, `rows`, `1`) — размерность измерения.
2. Для `internal-test` locator-подобный `unit` (`test_path` или `test_path:<n>`), пустой `unit` и `"1"` нормализовать в wildcard только после P0-A anchor validation. Настоящие размерности сравнивать точно; `"1"` остаётся dimensionless sentinel.
3. Исключить locator-unit из identity ledger (или нормализовать его до wildcard до вычисления key); наличные строки с `path:line` должны матчиться через locator-совместимость, без переписывания исторических records.
4. При нескольких строках с разными значениями оставлять `not_proven`/`conflict` с указанием конкретных строк и unit; не выбирать «последнюю».
5. Проверки BUG-4: `F-42d6/F-b3a0/F-2600/F-a484`, 10 synthetic без unit, а также разные тесты с одинаковым assertion не должны склеиваться.

Критерий выхода: один и тот же факт не получает разные identity из-за `path`, `path:line`, пустого unit; конфликтующие значения не превращаются в `ok`; старые records остаются читаемыми.

### P0-D. Запретить появление неотвечаемых обязательств

1. Сделать в схеме реконсилера обязательными `behavior_kind`, `scenario`, `field`, `value_type`, `test_path`, `test_name` (для internal), `expected`, `observed`, `verdict`, `reason`; `unit` — только реальная размерность или omitted.
2. Валидировать ответ реконсилера на границе стадии; malformed check не должен попадать в assertion ledger как evidence obligation. Варианты: один разрешённый повтор стадии/структурно-исправленный ответ или procedural failure с перечнем missing keys. Не добавлять model dispatcher/pin/retry поверх OMP.
3. В `requireAssertions` для carried anchor: если отсутствует только unit — wildcard после anchor validation; если отсутствуют scenario/field/value_type/тест — не создавать вечный synthetic gap; вернуть `uncheckable`/procedural с явной причиной и путём исправления.
4. Добавить тест: malformed output не оставляет после себя блокер, который нельзя закрыть строкой records.

Критерий выхода: `evidence check` не показывает `obligation carries no measurement identity` для корректно сгенерированных стадий; любая невозможность recheck объяснена и исправима; 10 синтетических блокеров инцидента исчезают после P0-A/B/C/D.

### P1-E. `late` и история между раундами

1. Определять идентичность обязательства по host anchor (site + test block + field + expected + type), а не по свободной паре scenario/unit/string модели.
2. Хранить в ledger/ответе все увиденные identity, включая `late` и `pending`; при повторном появлении той же проверки не менять статус на новый.
3. Если site уже был открыт в предыдущем раунде, вариант с другим `unit`/scenario — recheck старого обязательства, а не новый late. Late допустим только для действительно нового assertion site на неизменённых байтах теста; иначе — blocker.
4. Проверка сценария инцидента: 3 late последнего раунда (667/668/672) должны стать recheck старых открытых обязательств, а не advisory; повторный ответ модели с другим unit не должен превращать blocker в late.
5. Добавить тесты на два одинаковых assertion в разных тестах, смену текста assertion, удаление/добавление строк, переименование теста.

Критерий выхода: переформулировка модели не скрывает недоказанный факт и не плодит новые identity; неизменность тестовых байтов сама по себе не меняет blocking-статус уже открытого site.

### P1-F. Канонический формат records, lint, диагностика, шаблоны и массивы

1. **Каноническая схема** в `README.md`, `skills/using-reviewer-kit/SKILL.md` и `evidence init`:
   - top-level `outcome` — только `PASS`/`FAIL`; asserted value с именем `outcome` кладётся в `assertions.outcome`;
   - все измеренные значения — под `assertions`; `ok`/`error` на верхнем уровне не являются доказательством;
   - поведенческие kinds и обязательные поля; `unit` = размерность или locator с явным правилом;
   - одна identity строки, запрет/правило конфликтующих дублей, как заменить старую строку;
   - отдельные примеры для `internal-test`, `deployment-execution`, `external-provider`; массивы и вложенные объекты.
2. **Row-lint** (`evidence lint` или расширение `preview/check`): построчная проверка JSON, зарезервированного `outcome`, misplaced keys, типа значения, массив/скаляр, дублей identity с разными значениями, ссылки на несуществующий manifest hash. Печатать номер строки и точное правило; ничего не исправлять автоматически.
3. **Diagnostics**: matcher возвращает конкретную причину (reserved key, missing `assertions.x`, type mismatch, unit mismatch с row/check, дубли строк, ambiguous anchor); `unproven()` не теряет reason; blocker/notes/`evidence check` показывают её.
4. **Templates**: группировать missing fields одной row-identity в один JSONL-шаблон; проверять шаблон матчером на копии records до печати; для uncheckable/poisoned обязательства не печатать ложный шаблон.
5. **Массивы**: добавить `value_type: "array"`/`"json"` с каноническим deep equality (порядок/типы как в `deepEqual`) и поддержкой в `expectedValue`, matcher, `typedExpected`, template, ledger. Если владелец выберет проекцию — документировать её как потерю информации и не выдавать за доказательство `deepEqual`.
6. Тесты: строка инцидента с top-level `outcome: APPLIED` даёт понятную ошибку; `ok:false` вне assertions объясняется; `stagedPaths` array закрывается array-строкой; дубль `TASKS-only` не остаётся скрытым конфликтом; шаблон F-2600 после исправления B доказывает, а до него не печатается как обещание.

Критерий выхода: автор может без модельного раунда валидировать все строки и понимает каждую ошибку; шаблон либо доказывает, либо явно не предлагается; массивы не подменяются усечённой строкой.

### P1-G. Стоимость и объём (пункт «бесконечные evidence»)

1. В `prepare`/`evidence check`/blockers группировать obligations по полной row-identity, а не показывать каждое поле как отдельную строку-задачу. Это уменьшает случаи «90 строк на 90 assertion».
2. Сохранить advisory review unit; отдельно решить, стоит ли его включать (`OMP_REVIEW_KIT_ENFORCE_UNIT`), не менять default без решения владельца.
3. Рассмотреть owner-решение `P0-1'` из dogfood-отчёта: tiered same-commit evidence только для `internal-test`/`deployment-execution`, `external-provider` остаётся base-only. Без явного разрешения не реализовывать.
4. После исправлений BUG-1…BUG-9 заново измерить число раундов/минут на том же типе diff; не обещать конкретную экономию до замера. Быстрый детерминированный путь для evidence-only коммитов (без полного model review) — отдельная owner-задача с оценкой риска prompt injection/подмены records.
5. Журнал и текущий профиль ревью не менять: ключ уже включает evidence/tree; из инцидента нет доказательства replay старого вердикта. Добавить регрессию смены evidence → новый ключ.

Критерий выхода: инструмент не заставляет автора вручную разбирать 90 дублей; повторный прогон не порождает новые identity; стоимость повторного evidence-цикла измерена и сравнена с baseline.

### P1-H. Владелец и текущая доставка

1. **Модель/квота** (owner, не kit-код): восстановить квоту основной модели или выбрать fallback в `~/.omp/agent/config.yml`; не добавлять в kit model dispatcher/preflight/retry и не править config из агента.
2. **Текущая доставка**: до исправлений не крутить очередной модельный раунд. После P0-A/B/C/D:
   - прогнать `evidence check --delivery ...` на рабочем дереве;
   - отредактировать/удалить старые конфликтующие строки (`TASKS-only` под `:633`, старые `local-delete-subject-preserved` под `:690`, дубли), а не только дописывать;
   - при необходимости начать fresh delivery после `close` только как вынужденный workaround, с явной фиксацией, что это не исправление кита;
   - проверить, что код-коммит не использует `--no-verify` и что любые auto-generated evidence-коммиты не переписывают чужие изменения.
3. Решение владельца по массивам и unit-семантике зафиксировать до начала P0-C/P1-F5; иначе остановиться на тестах-репродукциях и не менять поведение gate.

## 4. Последовательность и критерии приёмки

### Milestone 0 — воспроизведение (малый объём)

- добавить регрессии P0-0; зафиксировать baseline;
- получить подтверждение владельца: P0-A (verified только по host anchor), P0-C (locator vs unit), P1-F5 (array) и нужно ли `P0-1'`.

### Milestone 1 — P0 integrity (обязательный блокер релиза)

- A (anchor) → B (missing_fields) → C (unit/identity) → D (strict validation/no unfixable gaps);
- порядок важен: B/C до A могут дать ложный `ok` (см. 2.3);
- целевые тесты: существующие `tests/evidence-manifest.test.mjs`, `tests/native-assertion-round.test.mjs`, `tests/review-response.test.mjs`, `tests/evidence-check.test.mjs`, плюс новые регрессии инцидента.

Критерий: все регрессии инцидента зелёные; `verified` не появляется на чужом тесте; `evidence check` на текущих records не показывает ложно-`proven` и не генерирует шаблон, который не работает.

### Milestone 2 — P1-E/F (предсказуемость и UX)

- late/anchor history, schema docs, row-lint, diagnostics, template simulation, arrays, grouping;
- критерий: по сохранённому набору records автор видит каждую ошибку без модели; ни один шаблон не обещает закрыть check, который матчер не закроет.

### Milestone 3 — измеримая стоимость и owner-решения

- P1-G измерения, H1/H2, при согласии owner — `P0-1'` tiered evidence и fast-path;
- критерий: повторный тест на инцидентном diff требует заметно меньше раундов; все решения владельца записаны в документацию.

## 5. Обязательные правила проверки

- После любых изменений `src/`, `agents/`, `skills/` или metadata: `npm test`, `npm run test:mutation`, `npm run check` (по `AGENTS.md`).
- Mutation gate — только по правилам `.claude/skills/mutation-fast-default/SKILL.md`; не коммитить `audit-reports/mutation-result*`.
- Тесты должны быть детерминированными, без реальных LLM; сценарии инцидента воспроизводить синтетическими снимками/строками, не копируя приватные ответы.
- Fail-closed сохраняется: исправление не должно превращать непроверенный факт в `PASS`; изменение `verified` требует отдельного регрессионного набора и проверки на подделку assertion/чужой тест.
- Не трогать `~/.omp/agent/config.yml`, не добавлять model dispatcher/pin/fallback и не использовать `--no-verify`.

## 6. Что уже было в старом плане, а что добавляем

Уже были (не дублировать как новые):

- `P0-2` dogfood-отчёта: `evidence preview`, context validate/init, единый preflight — частично реализовано (`0.48.0` уже имеет preview/check);
- `P0-3`: E1-диагностика с `path:line`, текстом assertion и шаблоном — частично;
- `P0-1'`: tiered same-commit evidence только для internal/deployment — решение владельца, не код по умолчанию;
- `P1-3'`, `P1-2'` и остальные пункты dogfood-плана — не входят в этот bugfix, если не пересекаются с BUG-1…BUG-9.

Добавляем впервые и считаем обязательными для закрытия бага:

- BUG-1/BUG-2: проверка принадлежности assertion тесту и устранение перезаписи site;
- BUG-3/BUG-4/BUG-5: нормализация `missing_fields`, разделение locator/unit, запрет неотвечаемых обязательств;
- BUG-6/BUG-9: site-based late и сохранение identity между раундами;
- BUG-7/BUG-8: row-lint, каноническая схема, точные diagnostics, проверка шаблонов, array/deep-equal;
- P1-G: группировка obligations и измерение стоимости; это не отменяет owner-решение по tiered evidence.

## 7. Открытые решения владельца

1. Принять ли P0-A как смену контракта: `verified` только после host-side проверки assertion, а не только совпадения измеренного значения с заявленным expected.
2. Для массивов: добавлять `value_type: "array"/"json"` с точным deep equality (рекомендуется) или разрешить только явно документированную проекцию (не рекомендуется для `deepEqual`).
3. Для unit: считать `path:line` тестовым локатором, а не измерением; разрешить ли миграцию старых records без перезаписи.
4. Для late: разрешить ли блокировать вариант, который матчится на ранее открытый assertion site, даже если байты теста не менялись (рекомендуется для fail-closed).
5. Нужно ли сейчас активировать `P0-1'` tiered evidence и/или быстрый deterministic путь для evidence-only коммитов.
6. Модель/квота: кто и когда восстанавливает квоту или меняет основную/fallback модель в OMP-конфиге; kit-код этого не делает.

## 8. Итоговая формулировка для тикета

> Evidence gate kit 0.48.0 может одновременно выдавать ложные `verified` (assertion относится к другому тесту), вечные `not_proven` из-за `assertions.<field>`/модельного `unit`/потерянной идентичности и скрывать новые недоказанные проверки как `late`. Исправить в порядке P0-A (assertion anchor), P0-B (`missing_fields`), P0-C (unit/identity), P0-D (валидация входа), затем P1-E (`late`), P1-F (schema/lint/diagnostics/template/arrays), P1-G (объём/стоимость) и P1-H (owner config/incident recovery). Не ослаблять base-only evidence и не менять модель/fallback в kit-коде.

## 9. Статус реализации в рабочем дереве (2026-12-16)

Реализовано и покрыто детерминированными регрессиями:

- **P0-A:** новый `src/native/evidence/assertion-anchor.mjs` разбирает JS/TS (Babel parser, lazy load с line-based fallback, чтобы частичная копия kit запускалась) и generic test blocks для Python/Go; проверяет имя теста, принадлежность строки assertion-вызову, field/expected и не последнюю-строку-выиграла; `attachAssertionLines` понижает сомнительные `ok`/`conflict` в `not_proven` с конкретной причиной; `assertionLedger` не выдаёт `verified` при `assertion_trusted === false`; `requireAssertions` выбирает кандидата по `test_name` и не перезаписывает одинаковые строки.
- **P0-B:** `canonicalFieldPath`, `normalizeMissingFields`, `canonicalMissingFields`: `assertions.<field>` — алиас, identity-поля не попадают в measured missing fields, genuine extra fields сохраняются и блокируют; `unproven` сохраняет непустую причину либо подставляет конкретную; `describe`/`openAssertions` нормализуют old responses.
- **P0-C:** `canonicalMeasurementUnit` сворачивает test locator (`test.mjs`/`test.mjs:line`) в `"1"` для `internal-test`, реальные размерности остаются точными; `measurement-index` ищет строки с учётом этого; отсутствующий unit в carried anchor получает `"1"`, а не вечный synthetic gap.
- **P0-D (частично):** схема агента требует identity-поля; malformed/без identity не превращается в новый бесконечный gap после нормализации; `evidence check` по-прежнему честно помечает полностью неизвестную identity как `uncheckable`, но новые корректные ответы больше не теряют unit.
- **Tiered evidence (решение владельца):** `loadStagedEvidence` читает staged tree manifest/records и проверяет schema/scope/sha256; `evidenceAdmission` принимает staged `internal-test`/`deployment-execution`, а staged `external-provider` без valid base и staged owner waiver отклоняет; `composeTieredEvidence` собирает effective evidence (base external + staged internal/deployment) с hash-pinned combined records и provenance `staged|mixed`; `assertionLedger` принимает verified для `base|staged|mixed`; отчёт/assignment/stage tasks показывают provenance.
- **P1-E:** `late` учитывает anchor (`path + test_name + assertion site + field`) из предыдущих entries/pending; переформулировка того же открытого site остаётся recheck, а не становится advisory.
- **P1-F:** поддержаны `value_type: "array"`/`"json"` с deep equality в matcher/ledger/template; `lintRecords` обнаруживает reserved `outcome`, misplaced `ok`/`error`, malformed JSON и конфликтующие дубли; `evidence preview`/`check` показывают lint; `evidence check` проверяет шаблон матчером и не печатает его, если одна строка не закрывает check (кроме legacy без `value_type` и external status-полей, сохраняющих прежний шаблон); README, skill, `evidence init` и prompt обновлены.

Ещё не реализовано / остаётся решением владельца:

- P1-G: группировка нескольких missing fields одной row-identity в один печатный шаблон (сейчас шаблоны по-прежнему печатаются по check, хотя lint/группировка не обязательны для корректности); измерение стоимости после фикса.
- P1-H: квота/выбор модели владельцем, fresh-path для evidence-only коммитов; tiered same-commit evidence для internal/deployment уже реализован (см. выше), external остаётся base-only.
- Полная миграция старых records с conflict-строками остаётся авторской: matcher теперь не скрывает конфликт, а `lintRecords` указывает строки; автоматически удалять старые строки нельзя.
