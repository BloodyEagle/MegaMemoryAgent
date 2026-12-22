# Доступ к базе только на чтение

Какие команды защищают исходный `knowledge.db`, чем snapshot-dry-run отличается
от readonly-`KnowledgeDB` и что происходит при несовпадении схемы.

## Матрица доступа

| Команда/путь | Исходная база | Другие записи и точная граница |
|---|---|---|
| `megamemory export --md <каталог>` | readonly (`PRAGMA query_only = ON`) | Без `--check` пишет отрендеренный markdown. `--check` только сообщает о недостающих, изменённых и лишних `.md`; он никогда их не удаляет. |
| `megamemory eval` | readonly | JSONL разбирается и структурно валидируется до открытия базы. |
| `megamemory conflicts` | readonly | Только просмотр. `merge` и `resolve` — отдельные пишущие команды. |
| `megamemory stats --funnel --json`, `stats --health --json` или `stats --funnel --health --json`, без `--prune` | readonly | Один JSON-объект в stdout: funnel, health или `{funnel, health}` соответственно; записи usage/timeline не создаются. `--window 7d\|30d\|all` задаёт окно отчёта (default: `7d`). Обычный `stats`, один `stats --json`, funnel/health без JSON и любой путь с `--prune` открывают RW. |
| `megamemory expire --scan [--json]` | readonly | Показывает кандидатов без применения; `--scan --apply` запрещён. `--scan --json` печатает ровно один версионный JSON-отчёт в stdout; инструкция просмотра/применения идёт в stderr. |
| `megamemory expire` без `--apply` | readonly | Проверяет каждый id и печатает замену срока. `--apply` открывает RW и атомарно повторно проверяет, обновляет весь batch и добавляет одну строгую запись timeline. |
| `megamemory migrate --dry-run` (также по умолчанию без `--apply`) | источник не меняется | Делает согласованный снимок `VACUUM INTO` с закоммиченными WAL-фреймами; запускает настоящий apply-путь на одноразовой копии; сравнивает fingerprint source main + `-wal` до/после. |
| `megamemory repair-ids --dry-run` (также по умолчанию без `--apply`) | источник не меняется | Использует ту же границу снимка/fingerprint и строит план на копии. |
| `megamemory sync status [--repo PATH] [--db PATH]` | readonly | Показывает пути, git-состояние `shared.db`, хуки по группам (`save`, `merge`, `push`) и расхождения; никогда не пишет в `meta`, `timeline` и `usage`. |
| `megamemory sync pull --dry-run` / `sync push --dry-run` | источник не меняется | Печатает план изменений (узлы, рёбра, конфликты), не меняя живую базу, `base.db`, `shared.db` и резервные копии (`sync pull --dry-run` откатывает транзакцию). |
| `megamemory hooks status [--repo PATH] [--db PATH]` | readonly (БД не открывается) | Проверяет `.git/hooks` (или `core.hooksPath`) и `megamemory.config.json`; не открывает SQLite и не создаёт `.megamemory/`. |
| `megamemory sync hook-run push --db <путь>` (хук `pre-push`) | readonly (`PRAGMA query_only = ON`) | Сравнивает таблицы знания живой БД и `base.db` в readonly-режиме (включая закоммиченные WAL-фреймы) и вызывает `git status --porcelain`; не меняет живую БД, `base.db`, `shared.db` и состояние git. |
| тестовый доступ внутри `MEGAMEMORY_FIXTURES_DIR` | только readonly | Тестовый guard отклоняет RW-открытие `KnowledgeDB` до создания соединения. |

Snapshot-dry-run — не переиспользуемая транзакция и не обещание о следующем
процессе. Он не выдаёт CAS-токен. При стабильном fingerprint CLI может сказать
`nothing written`; если конкурентный writer изменил main или WAL, появляется
предупреждение. Поздний `migrate --apply` заново работает с текущим состоянием.
Поздний `repair-ids --apply` заново строит план и применяет его атомарно,
fail-closed отказывая, если target уже занят, rename устарел или потомки остались
unresolved. Полная и автоматическая миграции также отказывают/откатываются, а не
штампуют успех при оставшихся unresolved descendants.

Следующие пути — RW, даже если запрошенная верхнеуровневая операция похожа на
чтение:

- обычные `stats` и `bench` пишут usage-телеметрию; `stats --prune` пишет по
  определению;
- `doctor` открывает RW и мигрирует старую fork-схему;
- dry-run `consolidate` и `digest` сейчас создают RW-`KnowledgeDB`, поэтому само
  открытие может мигрировать или выполнить одноразовую hygiene-операцию, хотя
  запланированная доменная операция не применяется;
- `serve` и MCP-сервер пишут usage/timeline и выполняют startup-hygiene;
- `migrate --apply`, `repair-ids --apply`, `expire --apply`, `reembed`,
  `resolve` и другие apply/write-операции меняют документированную цель;
- `merge` читает два входа (и необязательного предка `--base`) через
  readonly-соединения, но публикует новый выход (по умолчанию поверх первого
  входа), поэтому не является непишущей командой;
- `sync pull` (без `--dry-run`) применяет `shared.db` в живую базу одной
  транзакцией `BEGIN IMMEDIATE` (делает резервную копию и обновляет
  `base.db`); `sync push` (без `--dry-run`) пишет `shared.db` и `base.db`;
  `sync hook-run save` (`pre-commit`) пишет `shared.db` и `base.db` (при
  `live != base`) и добавляет `shared.db` в индекс через `git add`;
  `sync hook-run merge` делегирует в `sync pull --quiet`; `sync init` обновляет
  `.gitignore`/`.gitattributes`, при отсутствии `shared.db` создаёт первый
  снимок и ставит/обновляет git-хуки только при переданном `--hooks` или для
  групп, уже включённых в `megamemory.config.json`; `sync uninstall` снимает
  управляемые блоки и созданные файлы хуков этого проекта и сбрасывает
  `save`/`merge`/`push` в `false` в `megamemory.config.json` (не трогая
  `commit_msg` и файлы баз);
- `hooks enable|disable` (и `hooks install|uninstall`) редактируют файлы хуков в
  `.git/hooks` (или `core.hooksPath`) и `<dbDir>/megamemory.config.json`, не
  записывая в SQLite (`install`/`uninstall`/`disable` в пустом репозитории без
  `.megamemory/` не создают каталог).

`help`, `--version` и `guide` базу не открывают. `install` меняет профили
клиентов, а не `knowledge.db`.

## Точная область `MEGAMEMORY_ALLOW_AUTO_MIGRATE`

`MEGAMEMORY_ALLOW_AUTO_MIGRATE=1` проверяется только в
`openReadonlyOrExplain`, который используют **`export`, `eval` и `conflicts`**.
Только для этих трёх команд точное значение `1` заменяет защищённое readonly-
открытие обычным RW-`KnowledgeDB` на время процесса.

Переменная **не** влияет на:

- `stats --funnel --json`, `stats --health --json` и их совместный JSON-режим
  без `--prune`;
- dry-run `expire`;
- `migrate --dry-run` и `repair-ids --dry-run`;
- защиту фикстур;
- `serve`, MCP и команды, уже использующие RW.

Не путайте её с `MEGAMEMORY_AUTO_MIGRATE`. Последнюю читает только startup-
hygiene MCP: точное `0` пропускает полную upstream-конверсию/ремонт id и вместо
неё запускает аддитивную настройку схемы. `serve` этот флаг не читает. Ни один
флаг не делает обычное открытие сырой базы upstream v1.6.2 безопасным: в ней уже
есть таблица `nodes`, но `PRAGMA user_version = 0`, поэтому RW-конструктор
отказывает с `UPSTREAM_SCHEMA_V0`; явно выполните
`megamemory migrate --apply --db "<путь>"`.

## Несовпадение схемы при readonly-доступе

Настоящая compatibility-версия схемы — **`PRAGMA user_version`**, сейчас 14.
`meta.schema_version` — другое значение: маркер fork-конверсии (`"1"` —
ожидается, `"3"` — выполнена), а не schema v1/v3 и не compatibility-check.

Readonly-соединение не может мигрировать, поэтому отказывает явно:

- `SCHEMA_TOO_OLD_READONLY` — `user_version < 14`. Ошибка печатает
  `megamemory migrate --apply --db "<путь>"`; для фикстуры/эталона работайте на
  копии. Только `export`, `eval` и `conflicts` добавляют подсказку об опциональном
  обходе `MEGAMEMORY_ALLOW_AUTO_MIGRATE=1`.
- `SCHEMA_TOO_NEW_READONLY` — `user_version > 14`. Обновите пакет; переменная
  автомиграции не научит старый билд понимать будущую схему.
- `DB_CORRUPT_READONLY` — не прошёл `PRAGMA quick_check`. Совет мигрировать не
  печатается: миграция не чинит повреждение; восстановите бэкап.
- `DB_MISSING_READONLY` — путь не существует.

## Почему демо-база только на чтение

`fixtures/demo.db` — эталонный файл, чьи байты закреплены в
`fixtures/sha256sums.txt`. Любое RW-открытие может изменить его миграцией, WAL
или отложенным checkpoint, даже если вызывающий хотел только читать. Перед RW-
путём снимите копию.

В libsql 0.5.x опции конструктора `readonly: true` и `fileMustExist` не являются
границей enforcement. `KnowledgeDB` сам проверяет существование и ставит
`PRAGMA query_only = ON` до readonly-работы; после этого записи падают с
`SQLITE_READONLY`. Также он не выполняет постоянные RW-PRAGMA вроде переключения
журнала в WAL. Snapshot-dry-run отдельно читает источник через SQLite
`VACUUM INTO` и пишет только временный destination.
