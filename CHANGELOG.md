# Changelog

## 2.19.1 (2026-12-29)

### Fixed

- `update_concept`: parent_id cycle detection walks ancestors through
  soft-removed nodes. `removeConcept` does not block removing a node that
  still has children, so moving a concept under a live child of a removed
  intermediate silently created a cycle in the parent graph; the reparent is
  now rejected with the usual cycle error. Deliberate fork divergence:
  upstream 0xK3vin still stops the walk at removed nodes.

## 2.19.0 (2026-12-27)

### Added

- Stdio supervisor for the MCP server: without a command (`node dist/index.js`)
  a lightweight supervisor owns the host connection and runs the server as a
  child process; the server stops after `MEGAMEMORY_SERVER_IDLE_MS` (default
  `600000`, `0` never stops) without requests and restarts on the next
  request, replaying the recorded handshake. `ping` is always answered by
  the supervisor; a version change after a package update closes the session
  with exit code 1 (the next session starts with the new tool list); a
  crashed server answers in-flight requests with JSON-RPC `-32603`. Opt out
  with `MEGAMEMORY_SUPERVISOR=0`.
- `MEGAMEMORY_SERVER_IDLE_MS` and `MEGAMEMORY_SUPERVISOR` environment
  variables (README environment table, `docs/FORK.md`).

### Fixed

- The MCP server exits when the client closes the stdio pipe (EOF, pipe
  error): in-flight requests get up to 2 seconds, then the database is closed
  and the process exits with code 0.
- Startup retries opening the database while another process holds it: lock
  errors retry with a growing delay for up to 30 seconds and log
  `megamemory: database is busy, retrying startup`; other errors fail
  immediately.

## 2.18.1 (2026-12-25)

### Added

- Install targets `pi`, `dsh`, and `bb`:
  - `pi` writes `<agent-dir>/mcp.json` (`mcpServers.megamemory`, command/args),
    `AGENTS.md`, and `skills/megamemory/SKILL.md`; the agent directory comes
    from a non-empty `PI_CODING_AGENT_DIR`, else `~/.pi/agent`.
  - `dsh` inserts a managed block (`# >>> megamemory: dsh mcp` /
    `# <<< megamemory`) into `$DSH_HOME/cordis.patch.yml` that appends
    `@deepseek-ai/dsh-mcp-client` (serverName `megamemory`, stdio transport,
    command/args via JSON.stringify, `cwd: !!js process.cwd()`), plus
    `$DSH_HOME/AGENTS.md` and the skill.
  - `bb` writes `.mcp.json` in the current directory (`mcpServers` with
    `type: stdio`), plus `<BB_DATA_DIR or ~/.bb>/AGENTS.md` and the skill.
- Skill parity for existing targets: `claudecode` additionally installs the
  skill at `~/.claude/skills/megamemory/SKILL.md`; `codex` at
  `~/.agents/skills/megamemory/SKILL.md` (the current user-scope location per
  Codex sources; `$CODEX_HOME/skills` is deprecated); `antigravity` gains
  global `~/.gemini/config/mcp_config.json`, global `~/.gemini/AGENTS.md`, and
  `~/.gemini/config/skills/megamemory/SKILL.md` (the workspace
  `./mcp_config.json` stays the first critical step).
- Shared `setupSkillFile` / `setupMcpServersJson` writers back all JSON-based
  targets: foreign servers and user options are preserved, only megamemory's
  command/args are refreshed.
- `instructionsCandidates` covers the new targets, so instructions-freshness
  detection works for pi/dsh/bb and the antigravity/bb layouts.
- No UserPromptSubmit hooks for the new targets yet: Pi has no config-hook
  mechanism (extensions only), and the hook schemas of the other targets need
  live acceptance first.

## 2.18.0 (2026-12-25)

### Added

- Multiple projects in one shared database (the "kaeru mode"): each MCP process
  points at the same `MEGAMEMORY_DB_PATH` and carries a project key
  (`MEGAMEMORY_PROJECT` env → `project.key` in `<dbDir>/megamemory.config.json` →
  empty). New nodes get the namespace prefix `<key>:<slug>`, so two projects can
  coexist with identical names and identical relative `file_refs`; cross-project
  links are plain edges that `provenance_trace` follows as usual. Search, merge,
  sync and doctor are not filtered — one shared graph, no ACL yet.
- `megamemory project` CLI: `init [KEY]` (config key + root node), `import
  <SOURCE.db> --key KEY --into SHARED.db [--dry-run]`, `push --project KEY
  --from PROJECT.db --into SHARED.db [--dry-run]`, `pull --project KEY --from
  SHARED.db --into PROJECT.db [--dry-run]`. Import/push snapshot the source with
  `VACUUM INTO` (WAL included), rewrite all unprefixed ids to `<key>:…` with
  edges, slots, supports and portable `file_refs` following, and apply the
  result into the shared database in place (merge engine + sync-apply; the
  shared file is never renamed or replaced). Idempotent; the source database is
  never modified; bare old ids are deliberately not aliased across projects.
- `project pull` copies the project namespace back out (nodes, root node,
  inner edges, slots, artifact observations, status history, complete trails,
  supports, digest sources, audit runs, vectors) and leaves one deterministic
  pointer memo per cross-project bridge (`<key>:cross-ref-<hash>`, kind
  `journal`) instead of copying foreign knowledge; locally divergent node
  versions are kept and counted, never overwritten.
- Read-only MCP tool `project_info` (tool surface is now 27): this process's
  project key, db/repo paths, node counts per namespace, cross-project edge
  count, and the list of project namespaces living in the database.
- Portable artifact pins (plan 46 S8): `repo_path` in `node_artifacts` and
  `file_refs` inside a repository are stored repo-relative (POSIX separators);
  `check_artifacts` resolves the absolute root at check time (explicit cwd/repo
  → nearest `.git` upward → stored relative dir). Legacy absolute pins keep
  resolving and migrate to portable pins on re-check; `doctor` converts and
  reports them (`artifact paths` check); `freshness` treats relative pins as
  same-root.
- `doctor` reports the active project key (`project key` check) when one is set
  for the database directory.

### Behaviour changes

- Role slots are scoped per project key (`slot_set`/`slot_get`/`slot_release`/
  `slot_list` and the `list_roots` overview use this process's key); without
  `MEGAMEMORY_PROJECT` the key is empty and behavior is unchanged.
- Duplicate detection (`create_concept`) and evidence-anchor reuse
  (`evidence: [{ref}]`) are namespace-scoped: identical concept names in two
  projects of one database are legitimate separate nodes, and each project gets
  its own anchor for the same file reference instead of writing into a foreign
  node.
- Invalid `MEGAMEMORY_PROJECT` / `project.key` values refuse startup and
  `project init` with an explicit error instead of being silently normalized.

## 2.17.0 (2026-12-22)

### Added

- Per-project git hook management across four groups — `save` (`pre-commit` auto-snapshot and
  stage of `shared.db`), `merge` (`post-merge`, `post-rewrite`, `post-checkout` quiet `sync pull`),
  `push` (`pre-push` read-only gate blocking push on uncommitted `shared.db` or unpublished live
  changes), and `commit-msg` (`memory:` line gate) — plus aliases `sync` (`save,merge,push`) and
  `all` (`save,merge,push,commit-msg`), controlled via `megamemory hooks enable|disable|status`
  and `megamemory sync init --hooks [TARGETS]`.
- Local git-ignored per-project hook configuration in `<dbDir>/megamemory.config.json` under the
  `"hooks"` section (`save`, `merge`, `push`, `commit_msg`, all `false` by default; preserves
  sibling `provenance`/`dedupe`/`expiry` settings), checked by the internal
  `megamemory sync hook-run <save|merge|push> --db <path>` runner for double-lock disable safety.
- Project-scoped managed block markers (`# >>> megamemory:hook:<group>:<relDir>` in `.git/hooks/*`
  and `# >>> megamemory:sync:<relDir>` in `.gitignore`/`.gitattributes`) so multiple monorepo
  subprojects can toggle hooks independently in one repository, plus seamless detection, migration,
  and cleanup of legacy `v2.16.0` `# >>> megamemory:sync` blocks.

### Behaviour changes

- All git hooks are now **disabled by default** in every project: `megamemory sync init` without
  `--hooks` configures `.gitignore`/`.gitattributes` and the initial `shared.db` without
  installing git hooks (re-running `sync init` refreshes baked paths only for groups already
  enabled in `megamemory.config.json`; pass `--hooks` / `--hooks=save,merge,push` to enable or
  `--hooks=none` to disable).

## 2.16.0 (2026-12-22)

### Added

- `megamemory sync init|pull|push|status|uninstall` for syncing per-project knowledge graphs across
  git branches and machines (including monorepo subprojects via relative `<rel>/` rules and explicit
  `--db "<rel-db>"` in hooks) via a tracked `shared.db` snapshot (`VACUUM INTO` without
  `timeline`/`usage`), a git-ignored `base.db` 3-way ancestor, and cross-platform POSIX sh hooks
  (`post-merge`, `post-rewrite`, `post-checkout`) with baked-path checks, refusal for DBs outside
  the git working tree or git-tracked hooks (e.g. husky), and in-place refresh on repeat `sync init`.
- In-place live application (`sync pull`) inside a single `BEGIN IMMEDIATE` transaction with
  pre-sync backups (`.megamemory/backups/pre-sync-*.db`, last 5 kept), preserving local
  `meta`/`timeline`/`usage` and updating `nodes_vec` only for changed nodes via generation CAS —
  running MCP servers see new nodes without restart and without Windows `EBUSY`/`EPERM` file
  replacement errors.
- `sync pull --resolve-conflict` to resolve git binary conflicts on `.megamemory/shared.db` in both
  merge and rebase flows by inspecting index stages `:2:`/`:3:` against `base.db`, plus
  `sync pull --adopt-base`, `--dry-run` for `pull`/`push`, and `--quiet` for hooks.
- `megamemory merge <FILE1> <FILE2> --base <FILE>` 3-way merge support: resolves one-sided edits
  without false conflicts, propagates conflict resolutions, keeps nodes with live `informed_by`
  supporters alive as a conflict group on remote tombstones, and avoids carrying stale support
  confirmations onto a replaced edge.

### Behaviour changes

- `megamemory hooks` now uses a shared byte-preserving managed-block engine (keeping existing
  `commit-msg` behavior unchanged while preserving file line endings for `.gitignore` and
  `.gitattributes` managed blocks used by `sync`).

## 2.15.0 (2026-12-15)

### Behaviour changes

- `resolve_conflict` and digest builds fail with `version_conflict` when the active vector
  generation changes during embedding; before, such a write completed and left the node
  without a current vector.
- A write that leaves a node not vector-eligible (past `valid_until`, `refuted`, `abandoned`,
  `superseded`, `deprecated`) is applied and the node's vector is cleared instead of published.
- File refs that are not an array of strings are treated as "no refs" by one shared strict
  parser across artifacts, consolidation, digest sources, conflict listing, provenance,
  task context and stub detection; before, some readers skipped only the non-string items.
- Exported child summaries longer than 160 UTF-16 code units end with an ellipsis.
- `--port` is parsed strictly: `--port=N` is accepted; `4321abc` and an empty value are rejected.
- Short English summaries with a claim verb are no longer rejected as stubs; verbs match on
  word boundaries, so "causes" is no longer read as "uses".
- `megamemory conflicts --json` prints `file_refs: null` when the refs are not an array of strings.
- Trigram (CJK) search results are ordered by FTS rank.

### Fixed

- `update_concept` and `create_concept` no longer fail with a false
  `version_conflict … vector input changed` when `summary` and a past `valid_until` change in
  the same call, or when the summary of an expired, superseded, refuted or abandoned node is edited.
- File-ref anchors, resolved conflict nodes and digests publish their vectors through the
  generation CAS, so `nodes_vec` rows carry the active generation and take part in vector search.
- A digest rebuild with `embed: false` (as `megamemory migrate` performs) clears the stale
  vector of the previous wording instead of serving it under the active generation.
- Consolidation clears the survivor's vector when the summaries are combined.
- `vectorTopK` no longer falls back to JS when a node's `valid_until` is not ISO-parseable by
  SQLite, and no longer falls back on more than 999 indexed nodes.
- `list_conflicts` no longer fails on nodes whose `file_refs` are not valid JSON.
- Search no longer returns soft-deleted nodes from the FTS5 and LIKE fallbacks; `_` and `%` are
  literal in the default LIKE fallback.
- `megamemory --db <path> serve` opens the given database.
- Export file names always end with `.md` (trailing dashes from non-ASCII ids are stripped);
  an unexpected `TypeError` in a Web route answers `500 Internal server error` instead of
  `Malformed URL`.
- `remove_concept` is atomic: a failure after the soft delete rolls the delete back.
- Multi-line values in exported YAML frontmatter are escaped; `resolveFileRef` finds refs stored
  as `path:lines` or with backslashes and exits early on empty refs; a range beyond EOF reports
  `truncated: true`.
- `KnowledgeDB` closes its handle when construction fails; `snapshotDb` no longer creates an
  empty database when the source is missing; `install --target codex` keeps quoted dotted keys.
- `mergeLifecycleStatus` compares `valid_until` by instant, not lexically; a failed `ROLLBACK`
  no longer masks the original error.
- `check_artifacts` treats a non-existent `--repo` directory as missing, not as "git not found".
- Expiry scan: column widths render without a stack overflow on large bases, `#123` markers
  are detected after punctuation but not inside words, `git tag` CRLF output is handled.
- Web Explorer: the health and token panels close each other; `ccSurvivorIds` typo.

### Internal

- Dependency cycles: 0 (`db.ts` ↔ `stub.ts` broken by `SqlQueryReader`).
- `tools.ts`: `id-text.ts`, `measure-payload.ts`, `task-rotation.ts` extracted; re-exports
  keep the API.
- One `parseJsonArrayOfStrings` (`json-refs.ts`) replaces ad-hoc `JSON.parse` of `file_refs`
  in artifacts, consolidation, digest sources, conflicts, provenance, task context, stub
  detection and the `created_via` backfills.

## 2.14.3 (2026-12-07)

### Fixed

- `create_concept` no longer emits nested `$ref` in its JSON Schema. The
  `evidence` item schemas are now built by factories, so `zod-to-json-schema`
  stops deduplicating the shared `why`/`expect` subschemas into
  `#/properties/...` references. Gemini (`@ai-sdk/google`) accepts the tool
  schema again, so ZCode with AgentRouter (`google-generative-ai`) and
  `gemini-4-neon` works without a proxy or an SDK patch.

## 2.14.2 (2026-11-27)

### Behaviour changes

- Digest child summaries are now capped at 120 UTF-16 code units, including an
  ellipsis when truncated, instead of being cut without an ellipsis. Existing
  digests keep their stored text until rebuilt.

### Fixed

- Budget refusals interpolate the computed minimum; a test now pins that form (no hardcoded numbers).
- `trimRationale` and `clampNote` use the shared truncation helper and never split
  a surrogate pair.
- CI's `typecheck:tests` gate covers the new tests without weakening assertions.

### Internal

- One `clipText` implementation (`src/text-clip.ts`) replaces four copies.
- Extracted `src/merge-conflicts.ts`, `src/tokens.ts`, and `src/digest-sources.ts`
  to break three dependency cycles. `tools.ts` and `digest.ts` re-export the
  token estimator and digest source helpers, respectively.
- `runs.json` is ignored by Git.

## 2.14.1 (2026-11-25)

### Changed

- План 35 A1: `next.must_read` несёт только файловые refs; узел, у которого
  есть git-refs, получает followup `check_artifacts` с готовыми `node_ids`.
  Решения пропускаются — их слоты остаются под `get_concept`/
  `provenance_trace`.
- План 35 B1: имена и сводки не сжимаются до пустой строки. Пол имени 12
  символов, сводки 40; под тесным бюджетом запись отпускается, а не
  показывается безымянной, `meta.truncated` честно отмечает усечку.
- План 35 B4: бюджетный отказ `get_concept` мерит ответ без hint; если
  ответ влезает, а hint нет — ответ уходит без hint вместо отказа,
  `tokens_estimated` пересчитывается по фактическому payload.
- План 35 B3: отказ `get_concept` содержит маркер «budget refusal» и честный
  минимум ответа без подсказки. Маркер живёт в `budgetError` — наблюдаемом
  пути отказа при явном `max_tokens` (fitWire срабатывает раньше
  оборонительной ветки обработчика).
- План 35 A2/A3/A4/A5: тексты подсказок. `MCP_INSTRUCTIONS` называет
  next.record инструкцией из ответа understand; подсказка повторного чтения
  даёт дословную форму `evidence: [{node, why}]`; пустой граф зовёт
  `create_concept(kind, summary, evidence)` без слэш-команды, которой нет у
  части клиентов; хук ZCode использует клиентскую форму
  `mcp__megamemory__understand`.
- План 35 B5: суть в `next.must_read[].why` режется по границе слова
  (последний пробел в пределах 79 символов), не по символу; без пробела —
  по границе символа с защитой суррогатных пар.
- План 35 B2: описание `understand` больше не называет `stale_refs_missing`
  частью «полных счётчиков» — это отдельная ось (число refs возвращённых
  карточек, чей файл не открылся stat'ом); `stale_refs` показывает первые 3
  из `stale_refs_total` на возвращённых карточках, скрытые — total minus
  shown.

## 2.14.0 (2026-11-24)

### Fixed

- План 34: автоинициализация достраивает частичный индекс. Запись узла или
  старт MCP при канале `partial` планируют фоновый догон: активное поколение
  сохраняется, пересчитываются только узлы без вектора, опубликованные векторы
  не стираются. `model_mismatch` и `text_only_mode` по-прежнему не исправляются
  автоматически.

### Changed

- План 34: защита от шторма повторов. Неудачи копятся на базу в пределах
  процесса, кулдаун удваивается с 10 до 60 минут, после трёх неудач
  автоматика останавливается для процесса со строкой в stderr — ручной
  `megamemory reembed` остаётся. Прогон, после которого канал всё ещё
  `partial` (во время работы появились новые узлы), успешным не считается
  и повторяется по кулдауну.
- README двух языков, workflow, capabilities, скилл и команды описывают догон
  частичного индекса, удваивающийся кулдаун и паузу после трёх неудач.

### Tests

- Гейт откачен: сжатые ответы на 482–543 снова работают; названное вторым
  отказом число — достаточный бюджет, не минимальный (known limitation:
  текст переоценивает минимум, разбор — отдельным планом).

## 2.13.0 (2026-11-24)

### Added

- План 33 B2: первое поколение векторов планируется в фоне после успешной
  записи узла и на старте MCP с пригодными узлами. `MEGAMEMORY_AUTO_REEMBED=0`
  отключает только автоматику; миграции и read-only команды её не запускают.
- План 33 C1: необязательный `understand.match: "all" | "any"` с прежним
  `all` по умолчанию. Явный `any` расширяет keyword-канал через OR;
  `meta.match` присутствует только при переданном параметре. Векторное
  сопоставление и HTTP `/api/search` не меняются.

### Fixed

- Фоновые попытки дедуплицируются по базе в пределах процесса; после сбоя
  следующий подходящий триггер может повторить попытку через 10 минут.
  Успешная попытка остаётся единственной до конца процесса. Сбой не меняет
  ответ инструмента, записывается в stderr и timeline; прогрев до публикации
  поколения и повторная проверка не дают заменить чужое поколение.
- Подпроцессы тестов выключают автоматическую переиндексацию; проверки
  используют внедрённые embedder, scheduler и clock без загрузки модели.

### Changed

- README двух языков, workflow, capabilities, скилл и команды описывают
  автоматическую инициализацию, opt-out и явное OR-расширение. Ручной
  `megamemory reembed` остаётся для настройки и восстановления покрытия.
- `search_warning` предлагает явный `match: "any"`, но при уже выбранном
  режиме не утверждает, что должны совпасть все слова, и не предлагает
  повторять тот же вызов. Нехватка бюджета по-прежнему требует `max_tokens`.

## 2.12.5 (2026-11-24)

### Fixed

- План 33: единый `vectorChannelState` различает выключенный, полный и
  частичный семантический канал; `doctor` больше не объявляет поиск включённым
  по одному `embed_model`, сообщает H/T и не отправляет свежую базу на миграцию.
- `embedForStorage` допускает текущее поколение с `dim = 0`: первая успешная
  публикация фиксирует размерность, следующие записи получают векторы.
- `reembed` прогревает модель до смены поколения: ошибка загрузки не стирает
  прежние векторы и не создаёт пустое поколение.
- `understand.next.search_warning` объясняет ограничение поиска при
  `no_match` и `budget` во всех режимах; при `budget` просит увеличить
  `max_tokens`. `brief` выводит предупреждение отдельной строкой.
- `list_roots.hint_search` сообщает о состоянии поиска отдельным полем,
  не меняя прежний `hint`; оба предупреждения входят в wire-бюджет.
- Установщик обновляет устаревший управляемый ZCode-хук на прежнем месте,
  сохраняя чужие группы и комментарии; повторная установка идемпотентна.

### Changed

- CLI и README двух языков называют `megamemory reembed` для первой
  генерации; сообщения различают отсутствие поколения, частичное покрытие
  и смену модели/профиля вместо ложного `model changed: A -> A`.
- Сниппет, скилл и workflow дают рецепт пустого поиска: 2–3 точных термина
  или id, затем `include_inactive`. Сниппет — 2925 символов / 25 строк;
  матрица ядра проверяет отдельные обязательные токены каждого канала.
- Описания `list_roots`, `link`, `confirm_supports`, `check_artifacts` и
  `check_freshness` начинаются с условия вызова. Схема БД и `engines` не меняются.

## 2.12.4 (2026-11-21)

### Fixed

- `instructions_stale` срабатывает только когда блок инструкций **старше**
  запущенного сервера (план 32). Прежнее сравнение на неравенство поднимало
  сигнал и для блока, написанного более новым билдом: после релиза блоки
  профилей перезаписаны свежим штампом, MCP-сервер в открытой сессии остаётся
  прежней версии до рестарта клиента, каждый `understand`/`list_roots` отдаёт
  `instructions_stale: true`, а рекомендованный `megamemory install`
  идемпотентен и сигнал не гасит — агент выполняет указание и видит тот же
  флаг. Версии теперь сравниваются по порядку (`compareVersions` в
  `src/version-compare.ts`, semver-совместимо для встречающихся форм:
  `2.0.0-fork.1`, `-rc.1`, ведущий `v`, build-метаданные отбрасываются):
  блок новее — не устаревание, действие — рестарт клиента, а не install;
  непарсящаяся версия (`vNext`) консервативно stale; legacy-маркер без
  версии остаётся stale.

### Changed

- Строка сниппета «Stale instructions» переформулирована честно: «блок
  старше запущенного сервера — запусти `megamemory install`, затем
  перезапусти клиента»; сниппет 2909 символов / 25 строк (гард ≤3000 / ≤35).
- README ×2 (раздел Workflow-wrapper freshness) и `docs/agent-workflow.md`
  синхронизированы с направлением сигнала.

## 2.12.3 (2026-11-21)

### Changed

- Сниппет `AGENTS.md`/`CLAUDE.md` (пишет `megamemory install`, печатает
  `megamemory guide`) возвращён к роли «ядро + указатель» (план 31): блок
  вырос до 8 610 символов (~2 150 токенов в контексте каждой сессии каждого
  клиента) и составлял 53% полного договора `docs/agent-workflow.md`, обходя
  лимит «≤60 строк» длиной абзацев (до 4 557 символов в одном). Новый блок —
  2 875 символов, 25 строк, форма «триггер „когда“ → что сделать»: Before a
  task / When reading code / When memory and code disagree / After verified
  work / Claims resting on code / After reading a support / State claims
  expire / Stale instructions. Ни одно нормативное правило не потеряно:
  опоры и `evidence`, подтверждение версий (`confirm_supports`,
  `support_check.state`, «never computed by hand»), `valid_until` и
  `state_claim_without_expiry`, `supersedes`, `instructions_stale`,
  `auto_ground`, git-опоры — дословно. Уехавшее операционное знание
  (`MEGAMEMORY_TOOLS`, режимы `compact`/`full`/`brief`, бюджет `max_tokens`,
  стартовая форма `list_roots`, `reembed`, полный enum связей, примеры
  узлов, `megamemory bench`) дописано в `docs/agent-workflow.md` — «удалено
  вместо перенесено» закрыто тестом терминов.
- Гард объёма сниппета переведён со строк на символы: ≤3 000 символов
  и ≤35 строк (строки — вторичная защита); проверка «ядро на месте»
  (12 маркеров нормативных правил) роняет сокращение, выпилившее правило,
  тестом, а не поведением агента.

## 2.12.2 (2026-11-21)

### Fixed

- Детектор инструкций не видел активный `CODEX_HOME` (план 30) — последний
  остаток класса «цель есть, кандидата скана нет» после плана 29. Установщик
  цели codex пишет `config.toml` и `AGENTS.md` в непустую `$CODEX_HOME`
  (со времени B-10, аудит 2026-11-12), а `instructionsCandidates()` читал
  жёстко `~/.codex/AGENTS.md`: при заданной переменной установка рапортовала
  успех, но `instructions_version` оставалась `null` и `instructions_stale`
  не поднимался никогда — после `npm update` агент молча работал по старому
  блоку. Скан теперь идёт по активному `$CODEX_HOME/AGENTS.md`, а
  `~/.codex/AGENTS.md` остался фолбэк-кандидатом для блоков, оставшихся с
  установок до появления переменной; при пустой/не заданной переменной
  поведение прежнее (дедуп убирает совпадающий путь).

### Changed

- Резолв пути профиля Codex переехал в `src/install-paths.ts` — один
  источник для записи и скана: `codexHome()` (активная `$CODEX_HOME` после
  trim-проверки, иначе `~/.codex`; значение используется как есть),
  `codexAgentsTarget()` (путь записи цели codex) и `codexAgentsCandidates()`
  (активный профиль, затем дефолт). Константы `CODEX_DIR` /
  `CODEX_AGENTS_MD_PATH` в install.ts строятся из него — поведение записи не
  менялось: цель codex по-прежнему пишет в активный профиль, kilo `--global`
  — в `~/.codex/AGENTS.md` (regress-тест фиксирует оба). Состав скана в обоих
  README («Workflow-wrapper freshness», управление путями профилей) обновлён.

## 2.12.1 (2026-11-21)

### Fixed

- Детектор устаревания инструкций не видел половину целей установки (план 29):
  `instructionsCandidates()` возвращал пять рукописных путей, а `install`
  начиная с 2.11.0 пишет штампованные блоки ещё в четыре места —
  `~/.zcode/AGENTS.md` (zcode `--global`), `~/.config/kilo/AGENTS.md`
  (kilo `--global`), `~/.agents/AGENTS.md` (симлинк `--link`) и файлы правил
  kilo. Для zcode и kilo `--global` `instructions_version` навсегда оставалась
  `null`, `instructions_stale` не поднимался. Детектор теперь видит zcode,
  kilo и `~/.agents/AGENTS.md`; для kilo-правил версия читается из маркера
  сниппета (`<!-- megamemory-snippet vX.Y.Z -->`) — файл правил, записанный
  текущей версией, больше не даёт ложного `stale: true` (маркер без версии и
  legacy-форма `megamemory-snippet:` по-прежнему stale с `version: null`).

### Changed

- Пути инструкций сведены к одному источнику `src/install-paths.ts`:
  установщик и детектор собирают их из одних функций, новая цель
  `install` без пути в кандидатах ловится гард-тестом по экспортированному
  `VALID_TARGETS` (цель без пути краснит тест и typecheck-tests). Симлинк
  `~/.agents/AGENTS.md` дедуплицируется со своей целью по реальному пути —
  файл не читается дважды на каждый ответ MCP; битая ссылка пропускается
  без броска. `homeDir()` учитывает `$HOME` и на стороне чтения: на Windows
  детектор и установщик смотрят один профиль. Проверка осталась читающей —
  сервер ничего не переписывает при старте. Состав скана в обоих README
  («Workflow-wrapper freshness», «Область проверки Kilo») обновлён.

## 2.12.0 (2026-11-21)

### Added

- Цель установки `--target zcode` (план 28): глобальный
  `~/.zcode/cli/config.json` — `mcp.servers.megamemory` со `type`/`command`/
  `args`/`timeoutMs` (схема подтверждена живым рабочим конфигом; чужие серверы,
  комментарии и порядок ключей сохраняются, битый JSON — отказ с путём и
  позицией, перед правкой байт-в-байт бэкап), хук `UserPromptSubmit` (process-
  запись с `additionalContext` — одна строка-напоминание в контекст каждого
  хода; `hooks.enabled: true`; идемпотентен по маркеру), управляемый блок
  правил в проектном `AGENTS.md` (`--global` — в `~/.zcode/AGENTS.md`, при
  глобальном файле без блока — предупреждение) и скилл
  `~/.zcode/skills/megamemory/SKILL.md` (description ≤1024 символов).
- `install --target zcode --uninstall` — снимает только наш хук (offset-
  хирургия по дереву jsonc: побайтовое восстановление, чужие хуки и
  комментарии на месте); без `--target zcode` — явный отказ; повторный запуск
  — no-op. MCP-сервер, правила и скилл не трогаются.
- `--dry-run` для zcode печатает планируемые пути и ничего не пишет; `--global`
  для zcode переносит только файл правил (MCP-конфиг всегда глобальный).
- Тесты `install-zcode.test.ts` (11): свежая установка с тремя путями в
  выводе, идемпотентность байт-в-байт, сохранение чужого сервера и комментариев,
  битый JSON, dry-run, лимит description, uninstall-контракты.

### Changed

- Валидация флагов `install`: `--dry-run` и `--global` допустимы для kilo и
  zcode, `--link` остался kilo-only; прежние недопустимые комбинации по-прежнему
  отклоняются до записи. API, схема БД и формат ответов MCP не меняются.

## 2.11.1 (2026-11-20)

### Changed

- Текст MCP `instructions` переработан в пределах прежнего лимита 400
  символов: убрано пояснение `reason=empty_base|no_match|budget` — оно
  дублирует обязательное первое предложение ответа `understand`, которое
  приходит в выдаче в любом режиме. Освободившееся место заняли две механики
  2.11.0, раньше не названные: `include_source` (verbatim-исходник в карточке)
  и `stale_warning` (файл новее записи узла — перечитай ref). Длина при
  подставленной версии — 337 символов, запас до лимита 63.
- Тест `mcp-instructions`: обязательные токены `include_source` и
  `stale_warning`, запрет `reason=`; лимит `≤400` не ослаблялся, `guide.ts`
  не тронут.
- Документация синхронизирована: README ×2 (абзац про universal MCP
  instructions), `docs/capabilities.md` (инициализационные `instructions`
  без различения причин пустой выдачи), `docs/agent-workflow.md` (состав
  ядра). API, схема БД и формат ответа `understand` не меняются.

## 2.11.0 (2026-11-20)

### Added

- `MEGAMEMORY_TOOLS` — фильтр поверхности инструментов до регистрации.
  Не задано или `all` — все 26 (дефолт не меняется); `core` — восемь
  инструментов цикла «прочитал → записал → связал → подтвердил → проверил»
  (`understand`, `get_concept`, `create_concept`, `update_concept`, `link`,
  `confirm_supports`, `check_freshness`, `provenance_trace`); список через
  запятую — ровно перечисленные имена. Неизвестное имя — предупреждение в
  stderr и пропуск, не падение; состав `tools/list` честно отражает фильтр,
  динамической регистрации нет. `megamemory install` env в MCP-запись не
  пишет — поведение новых установок не меняется.
- `understand.include_source` (opt-in, только compact) с `source_max_lines`
  (60, потолок 200): verbatim-исходник в карточке по первому читаемому
  `file_ref` с локатором — один вызов вместо отдельного Read. Диапазон режется
  только хвостом (`truncated: true`); без локатора, вне корня (realpath —
  симлинк не обходит границу), >1 МиБ, не UTF-8 и `\0` — исходника нет
  (`meta.source_skipped` называет причину). Стоимость источника вычитается из
  `max_tokens` до раскладки карточек; не влезло — карточка отдаётся без
  `source` (`meta.source_cards` считает размещённые). По умолчанию выключено:
  прежний ответ байт-в-байт, остаточный контекст растёт вместе с ответом.
- `stale_refs` в `understand` (compact, всегда): расхождение записи с файлом —
  file_ref возвращённой карточки, чей mtime новее `updated_at` узла. До 3
  записей (`ref`/`node_id`/`recorded_at`/`file_mtime`), полное число —
  `meta.stale_refs_total`, отсутствующие файлы — отдельный
  `meta.stale_refs_missing`; карточка с расхождением несёт свой `updated_at`,
  `next.stale_warning` — одна строка «перечитай ref». Сигнал, а не приговор:
  mtime врёт после `git checkout` и распаковки архива, ось содержимого —
  `check_freshness`. Ответ без расхождений байт-в-байт прежний.
- `bench`: `answer_tokens` в `QuestionResult` (тот же
  `meta.tokens_estimated`) и `resident_ratio` в отчёте —
  сумма ответов / сумма files-top-baseline, `null` при нулевом знаменателе,
  не `Infinity`. В CLI: колонка `answer` рядом с `files(top)`, пометка
  `resident: proxy` в шапке при `--files-top N`, фрагмент `answer/resident`
  в итоге и строка `resident_ratio` с пояснением. Прокси по сериализованному
  ответу — не замер реального окна модели.

### Release notes

- Минор: новая опция `include_source`, новая env `MEGAMEMORY_TOOLS`, новые
  поля ответа и отчёта. Схема БД не меняется, миграций нет. Дефолтное
  поведение сохранено: без переменной — все 26 инструментов; `include_source`
  выключен; ответ understand без расхождений mtime прежний.

## 2.10.2 (2026-11-19)

### Changed

- `README.md` и `README.ru.md` переписаны для читателя, а не для автора:
  единое оглавление, разделы по задачам (установка → первый запуск →
  инструменты → провенанс → замеры → эксплуатация), примеры сгруппированы
  по командам, повторы и исторические сноски убраны. Смысловые контракты
  сохранены дословно.
- Обновлён `assets/preview.png` — превью веб-интерфейса `serve`.

### Fixed

- В оба README вернулась дословная строка вывода `stats`:
  `Supports: N (anchors a, claims c)` — контрактный тест якорей сверяет её
  наличие, без неё документация расходится с `src/stats.ts`.
- Примеры структурного baseline (`node … op=path`, `python -I …`, `har.js …`)
  снова начинаются с первого столбца: тесты исполняют эти argv буквально и
  ищут строки по началу строки.

### Release notes

- Изменения только в документации и превью: код, схема БД, MCP-инструменты и
  API не менялись, версия патч-уровня.

## 2.10.1 (2026-11-19)

### Fixed

- Гонка первого конкурентного открытия пустой БД в `assertSchemaOpenable`:
  два отдельных SQL-чтения могли увидеть разные снимки — `user_version = 0`
  до коммита и таблицу `nodes` после него — и вызвать ложный `UpstreamSchemaError`.
  Один `SELECT` читает `pragma_user_version` и `sqlite_master` в общем снимке,
  исключая read skew без повторных попыток и изменений миграций.
- Исправление не меняет зависимости или схему БД; отказ для настоящей
  upstream-схемы сохраняется.
- Область регрессионной проверки: единый SQL-снимок, воспроизведение read skew
  при конкурентном коммите и сохранение отказа для upstream-схемы.

### Release notes

- 2.10.0 не публиковалась; 2.10.1 включает описанные ниже возможности Kilo.
  Установленные инструменты Kilo в 2.10.0 оставались эмпирически
  неподтверждённым T0: ручной вызов `create_concept` без диалога подтверждения
  ещё не выполнен.

## 2.10.0 (2026-11-19)

### Added

- `megamemory install --target kilo`: новый JSONC (`mcp`, `permission`,
  `instructions`) и legacy (`mcpServers`, `alwaysAllow`). Правится только
  первый существующий конфиг: `./kilo.jsonc`, `./.kilo/kilo.jsonc`,
  `~/.config/kilo/kilo.jsonc`, `./.kilocode/mcp.json`, затем первый
  `~/.kilocode/**/mcp_settings.json` при глубине поиска ≤3. Остальные
  сообщаются как пропущенные; если конфига нет — предупреждение, фрагмент
  для `./kilo.jsonc`, exit 0 и никаких созданных файлов.
- Автоодобрение только восьми явных инструментов: `understand`, `list_roots`,
  `get_concept`, `create_concept`, `update_concept`, `link`, `check_freshness`,
  `provenance_trace`; единая карта `KILO_APPROVAL_KEYS` задаёт `permission`
  для нового формата (ключи с префиксом `megamemory_`) и `alwaysAllow` для legacy.
  Wildcard и деструктивные операции не добавляются. T0 принят как эмпирически
  неподтверждённый; ручная приёмка в Kilo с вызовом `create_concept` без диалога
  подтверждения остаётся обязательной.
- Полный workflow правил Kilo — в управляемом блоке `megamemory-snippet`.
  Проектный новый конфиг сохраняет относительную ссылку `.kilo/rules/megamemory.md`;
  глобальный новый `~/.config/kilo/kilo.jsonc` (приоритет 2) получает в `instructions`
  абсолютный путь к `~/.config/kilo/rules/megamemory.md` с раскрытым домашним каталогом,
  и установщик пишет файл по этому пути. Область правил следует выбранному конфигу,
  не `--global`; legacy без изменений: проектный `.kilocode/rules/megamemory.md`.
  JSONC правится через `jsonc-parser`,
  комментарии/висячие запятые и форматирование вне изменённых узлов
  сохраняются; перед изменением существующего файла — побайтовый бэкап
  `.bak-<timestamp>-<uuid>`, синтаксическая ошибка не меняет конфиг.
- Kilo-only `--dry-run` ничего не пишет; `.agents/skills/megamemory/SKILL.md`
  и трёхстрочный указатель корневого `AGENTS.md` устанавливаются по умолчанию.
  Пользовательский скилл без managed-маркера остаётся нетронутым с предупреждением;
  управляемый обновляется с побайтовым бэкапом.
  `--global` переносит скилл в `~/.agents/skills`, указатель — в нативный
  `~/.config/kilo/AGENTS.md` и уже существующий `~/.codex/AGENTS.md`, не меняя
  порядок выбора MCP-конфига или область правил.
  `--link` — opt-in: `ln -s` только Linux/macOS;
  на Windows и при dry-run команда лишь печатается, существующая цель не заменяется.
- Универсальное MCP `instructions` при инициализации: протокол с текущей
  версией длиной ≤400 символов про `understand`, `create_concept` с `evidence`,
  `link`, `next.record` и различение пустой базы/промаха/бюджета. Короткое ядро
  не заменяет полный договор и не доказывает видимость инструкций агенту.
- Межсессионный сигнал по ≤200 последним строкам `timeline`, с кешем в памяти
  процесса и разделением сессий при разрыве >30 минут: аддитивное
  `next.previous_session: {had_understand, had_record, ended_at}` и условная
  фраза в `next.record`, если предыдущая сессия читала `understand`, но не
  писала. При `empty_base` сигнал отсутствует; неполная/некорректная выборка
  не устанавливает сессию. Выдача подсказки не гарантирует её видимость или запись знания.
- `doctor` предупреждает на непустой базе при ≥3 сессиях с успешным
  `understand` и 0 успешных записей за 14 дней; указывает на установку Kilo
  и `next.record`. Это не проблема здоровья и не меняет код выхода;
  на пустой базе, при меньшем числе сессий или любой записи за окно молчит.

### Changed

- Порог напоминания `next.unrecorded`/`next.record`: 3 → 2 завершённых чтения
  с последней записи. После записи и при `empty_base` напоминания нет;
  чистое чтение и успешное reuse не требуют искусственного узла.

### Documentation

- README EN/RU и capabilities описывают Kilo, строгий выбор конфигурации,
  сохранение JSONC, размещение `.agents`, MCP instructions и ограничения
  напоминаний. Полный workflow уточняет гранулярность: один узел —
  модуль/фича/решение, дочерние через `parent_id`, короткие проверяемые факты
  с evidence и обработка `next.record` перед завершением задачи.

## 2.9.0 (2026-11-19)

### Added

- MCP-подсказки `hint.record` на успешных непустых чтениях `get_concept` и
  `list_roots`: постоянный текст про уточнение существующего узла и результат
  работы по конкретной ветке. Пустые ответы, `unchanged` и отказы по бюджету —
  без подсказки записи; карточка/retrieval и формы ответов web/CLI сохраняются.
- `megamemory hooks install|uninstall|status [--repo PATH]` — необязательный
  локальный `commit-msg`-гейт строки `memory:` при staged-правках кода.
  По умолчанию текущий каталог; учитывается `core.hooksPath`, установка
  идемпотентна, чужой код сохраняется, удаляется только управляемый блок.
  POSIX sh/LF для Git for Windows; без базы, модели, сети и автозаписи знания.

### Documentation

- Онбординг `guide` содержит `memory: <id>` или `memory: нечего — <причина>`
  для коммита и PR в существующей строке After work; лимит 60 строк и правило
  законного отсутствия нового знания сохранены. Ручные шаблоны — `docs/commits.md`.
- README EN/RU, `--help` и новый раздел capabilities описывают hooks и ограничения:
  `--no-verify` и ранний выход чужого хука могут обойти проверку; наличие строки
  не доказывает существование ID или корректность опор, PR не проверяется.

## 2.8.0 (2026-11-18)

### Added

- `understand` в compact выдаёт два уровня: `candidates` — все прошедшие
  фильтры совпадения ограниченного пула (точный `id`, `name` ≤ 60 с хвостом,
  `summary_short` ≤ 80, жёсткий потолок 90 оценочных токенов на запись,
  список ≤ 25% бюджета) и до `min(top_k, 3)` полных карточек. `meta.returned`
  считает видимых кандидатов, `meta.cards` — карточки, `meta.dropped` — только
  полностью скрытые совпадения; кандидат без карточки потерей не считается
  и раскрывается через `get_concept`.
- Приоритет бюджета: сначала минимальная квалифицированная карточка, затем
  список кандидатов, затем вторая и третья карточки. Если минимальный честный
  ответ (карточка + строка потерь + next) не помещается, ответ получает
  `meta.reason = "budget"` с полной формой записи вместо молчаливого усечения.
- При `dropped > 0` текст `brief` несёт строку потерь: «Показано N совпадений
  из M (K скрыто бюджетом) — уточни запрос или подними max_tokens.» Числа
  берутся из `meta`; при `dropped = 0` строки нет.

### Changed

- Дефолт `max_tokens` для `understand`: 1500 → 4000 (замер: пять полных
  кандидатов GAR стоят 6103–7460 токенов, при 1500 оставалась одна карточка).
- `collapse_ref_anchors` включён по умолчанию в compact (явный `false`
  сохраняет прежнее поведение); имена-пути с диапазоном строк понижаются
  в ранжировании, целый запрос-путь отменяет понижение, узлы остаются
  в `candidates`.
- Неизменяемые поля кандидата: точный `id` никогда не обрезается; при
  нехватке бюджета сначала снимается `summary_short`, затем сокращается
  `name`. Полный режим `full` сохраняет прежнюю форму без `candidates`.

## 2.7.0 (2026-11-18)

### Added

- Логгер хранит активность в памяти процесса: завершённые чтения с последней
  записи, число записей и время последней записи. Экземпляры изолированы,
  таблица `timeline` не используется для вычисления счётчиков.
- `understand.next.record` после трёх чтений без записи напоминает сохранить
  законченный вывод; аддитивное `next.unrecorded` несёт `reads_since_write`
  и `last_write_at`. После записи и при пустой базе напоминание отсутствует.
- Пустая выдача `understand` объясняется через `meta.reason`: `empty_base`,
  `no_match` или прежний `budget`. Первое пояснение и полный контракт записи
  сохраняются во всех режимах и учитываются до размещения карточек в бюджет.

### Changed

- Строка `record` в тексте brief имеет собственный `RECORD_MAX = 400`;
  остальные строки сохраняют `LINE_MAX = 240`. Пояснения пустоты сокращены
  так, чтобы полный `RECORD_FACT` и нудж помещались без повышения предела.
  Полный `next.record` не обрезается.

## 2.6.3 (2026-11-17)

### Fixed

- `understand.next.record` называет форму записи целиком: `kind` по смыслу
  (решение — `decision`, факт — `feature`/`module`), `evidence: [{ref|node, why}]`
  как источник `informed_by` и предупреждение, что `file_refs` связей не даёт.
  Раньше фактовые варианты зашивали `kind=feature` и не упоминали связи,
  поэтому решения с пустой базы писались фактами без опор.
- Описание `evidence` в `create_concept` больше не ограничивает опоры
  `decision`/`pattern`: `feature`/`module` принимались и раньше, теперь это
  сказано и в схеме, и в гайде — строка ответа и схема больше не спорят.

## 2.6.2 (2026-11-16)

### Fixed

- Freshness: отпечаток исходных данных обратного индекса считается только по
  узлам с `file_refs` — это вход индекса; правка узла без ссылок (например,
  `summary`) больше не перестраивает кэш. Обнаружение не слабеет: запись/очистка
  `file_refs` меняет состав списка, надгробие `removed_at` остаётся в проекции.
  На вызов `check_freshness` приходится ровно один snapshot содержимого
  (один `SAVEPOINT`); на фикстуре 10k узлов (200 с refs) время проверки
  снижается с ~50 мс до ~29 мс, снятие отпечатка — с ~23 мс до ~3 мс.

### Changed

- Единая проверка сырой upstream-базы (`user_version = 0` при существующей
  таблице nodes): конструктор и старт MCP/serve используют один публичный метод
  `assertSchemaOpenable()` — текст ошибки и класс `UpstreamSchemaError`
  гарантированно совпадают. Порядок проверок не изменён: проверка схемы идёт
  до preflight и до любого бэкапа.

### Documentation

- Обязательные поля ответа adapter `op=rdeps` (`importedBy[]`, `importedByTotal`,
  `scope.scanRoot`, `completeness.complete`) описаны в capabilities и
  agent-workflow: без них/с неверными типами обход зависимостей даёт
  `adapter_error` (fail-closed), а не «зависимостей нет». Контракт живого
  адаптера token-economy-ts закреплён тестом на реальном payload.

## 2.6.1 (2026-11-16)

### Fixed

- Merge: перенос `digest-sources/2` сохраняет envelope, настройки builder и
  версию формата; legacy-массивы остаются читаемыми, неизвестный формат
  отклоняется без публикации. История подтверждений переносит и дедуплицирует
  полный набор полей, включая artifact/decision digests и атрибуцию; отсутствующие
  legacy-поля остаются `NULL`. Re-merge не обновляет CAS-пин старого конфликта:
  технический ремап меняет только адреса, устаревший конфликт отклоняется.
- Freshness: квалификация записи основана на её собственном наблюдении и repo
  pin, а не на общей сводке одноимённого источника. Без своей версии возвращается
  `unknown`, при неполном покрытии — `partial`. Производный индекс и его
  fingerprint строятся из одного снимка содержимого индексируемых входов;
  внешние изменения в ту же секунду не скрываются за `COUNT/MAX`.
- Expire: выбранные строки отчёта v2 требуют полного валидного pin; дубликаты
  и несовпадение ids/pins отклоняются до записи, legacy-fallback при переданных
  pins запрещён. `expire --scan --json` печатает в stdout только один JSON,
  инструкция просмотра и применения перенесена в stderr.
- MCP: пакетный continuation доступен через `get_concept` с одним токеном;
  continuation фиксирует каноническую существенную проекцию карточки, включая
  rationale, refs, квалификацию и доказательства. Бюджет проверяется по финальному
  сериализованному ответу с metadata, delta и continuation; недостаточный бюджет
  даёт явный отказ. `context_epoch` ограничен 256 символами.
- Code adapter: указанный файл ограничивает кандидатов символа до оценки
  однозначности; регистр нормализуется только на Windows. Rdeps без обязательных
  полей или доказанной формы completeness не объявляется полным графом.
- Метрики: funnel считает события только внутри `[from,to)`, сохраняя внешние
  строки для восстановления сессий. Telemetry report отклоняет невалидное время
  как malformed; частичный usage суммируется по каждой оси независимо с явными
  `partial`/`unavailable` и coverage, отсутствующие значения не заменяются нулями.
- Web/SSE: изменения `description`, `created_via`, `accepted_at` ребра доставляют
  `edge_updated` и инвалидацию существующего обозревателя без reconnect;
  серверный preview → apply CAS сохранён.
- Восстановление: backup миграции создаётся до первой записи, включая ранние
  миграции и persistent PRAGMA; committed WAL входит в исходный snapshot.
  Все управляемые конфиги, инструкции, команды и plugin установщика публикуются
  через sibling temp → fsync → close → rename, сохраняя прежние байты при отказе.

### Compatibility

- Схема БД остаётся v14, новых миграций нет. Merge теперь переносит полную историю
  существующего формата; старые выходные базы сохраняют совместимость.
- Старый формат expiry-отчёта остаётся отдельным путём с явным предупреждением;
  неполный v2 больше не принимается как legacy. Бюджеты измеряются оценщиком
  сериализованного ответа, а не токенизатором провайдера.
- `journal` не запрещён технически как опора: рекомендация не использовать
  изменчивые журналы для обоснования решений остаётся правилом workflow.

### Documentation

- Синхронизированы capabilities, agent-workflow, readonly-матрица, оба README,
  help/guide и MCP-описания: git commit SHA отличается от SHA-256 содержимого,
  после сброса контекста нужно сбросить `known_versions` вместе со сменой эпохи,
  cache/telemetry-побочные записи не объявляются изменением знаний.
- Контрактные регрессии дополнены потребительскими цепочками; unit/nightly
  используют общий include/exclude, `tools/list` проверяется реально, HTTP/SSE
  helpers используют общий lifecycle с сохранением проверки собранного runtime.

## 2.6.0 (2026-11-16)

Схема БД не меняется (`user_version` = 14). Минорный релиз добавляет публичную
поверхность: новый вид узла, инструмент проверки свежести, паспорт разбора
и бюджетные профили карточки. Новых миграций нет.

### Added

- `kind: journal` — оперативная запись о состоянии в публичном `NODE_KINDS`;
  предикат опор-заглушек к ней не применяется.
- `check_freshness` — адресная проверка по обратному индексу «источник →
  связанные записи». Содержимое файлов и git-blob сверяется по SHA-256,
  `git:`-ссылки — по SHA коммита. Проверка обновляет производный кэш и
  служебный журнал вызовов, но не знания, наблюдения артефактов и подтверждения.
- Паспорт проверенного разбора (`passport_format: 1`): opt-in запись через
  `trail_save.passport` и чтение через `trail_get.include_passport`.
  Необязательный `route` описывает маршрут повторяемой задачи;
  `negative_search` — семейство паспортов ограниченных отрицательных результатов.
- `telemetry-report` — локальный агрегатор вызовов. J0-телеметрия выключена
  по умолчанию, включается через `MEGAMEMORY_TELEMETRY_PATH`, пишет локальный
  JSONL и никуда не отправляет данные.
- `get_concept`: профили `orientation` / `evidence` / `full`, бюджетирование
  в оценочных токенах, continuation, пакетное чтение через `ids` и delta-выдача
  для одиночного запроса. Профиль `full` не усекается: превышение бюджета
  возвращает отказ.
- `understand`: opt-in `include_evidence` и `collapse_ref_anchors` для
  `mode: compact` (по умолчанию выключены), а также task-профиль контекста
  под задачу через параметр `task`.
- Общие health-метрики для `doctor` и `stats --health`; выбор окна
  `7d` / `30d` / `all` для `stats --health` и `stats --funnel`.
- `guide --workflow` — печать поставляемого договора работы агента с памятью
  и структурной навигацией.

### Changed

- Политика срока годности журналов: явный `valid_until`, настройка окружения,
  конфигурация и значение по умолчанию 90 дней; явный `null` отключает срок.
- `expire`: сканирование кандидатов без записи (`--scan`) и версионный отчёт
  для preview → apply с проверкой зафиксированных полей выбранных узлов.
- `digest --by-use`: opt-in приоритет генерации по явной полезности,
  ограничение очереди и указание остатка; без флага порядок не меняется.
- `stats` использует общий оценщик объёма в байтах и токенах; `doctor`
  выводит health-сводку, Markdown-экспорт включает `valid_until`.

### Compatibility

- Для баз 2.5.x не требуется новая миграция схемы. Версия 2.5.1 не принимает
  `kind: journal` во входных MCP-параметрах создания и смены вида узла;
  обратная совместимость новых возможностей не гарантируется.
- Расширенные режимы MCP включаются необязательными параметрами.
  `get_concept {id}` и `understand` без новых параметров сохраняют прежние
  режимы; диагностический вывод и Markdown-экспорт расширены.

### Documentation

- Обновлены оба README, capabilities, agent-workflow, guide и описания
  MCP-инструментов и контрактов структурной навигации.

## 2.5.1 (2026-11-14)

Схема БД не меняется (`user_version` = 14). Патч закрывает дыры целостности
данных и гонки в веб-интерфейсе, найденные повторным аудитом.

### Fixed

- Merge сохраняет валидацию и историю статусов узлов, а не перезаписывает их
  состоянием входной базы.
- `consolidate` и `expire` выполняются атомарно: прерывание не оставляет
  полузаписанных узлов и висящих связей.
- Ремонт идентификаторов корректно обрабатывает вложенные id; диагностика
  `repair-ids` показывает, что именно переписано.
- `eval`, `funnel` и установщик больше не теряют данные на граничных входах.
- Веб-интерфейс читает исторические версии узла без гонки с SSE-обновлением.

### Documentation

- README, FORK/readonly/bench reference, CLI help, OpenCode skill and installed
  agent commands are synchronized with the 2.5.1 runtime and all 25 MCP tools.
- MCP `tools/list` schemas now expose the runtime contracts for evidence XOR,
  mandatory `expected_status_digest`, `depth: 0`, bounded provenance lists and
  artifact-root precedence.
- Removed stale acceptance captures (`wf-at-d633b72.yml`, `runs.json`,
  `jobs.json`) that looked like active release metadata.

## 2.5.0 (2026-11-10)

Схема БД: **13 → 14** (`user_version`). Миграция атомарная — `ALTER` + backfill
+ stamp в одной транзакции; guard будущих версий срабатывает до RW-PRAGMA на
всех путях, включая `autoMigrate: false`. Наследованные значения без явного
происхождения остаются `unknown`.

### Added

- Журнал вытесненных версий опоры: `artifacts_digest`, `decision_claim`,
  `confirmed_by`, `superseded_at` — история подтверждённых и снятых опор
  переживает перезапись.
- `probeFtsHealth`: read-only MATCH-проба вместо счётчика строк — пустой или
  рассинхронизированный индекс больше не выглядит как `in_sync`.
- Поколения обеих векторных проекций (native и JS): resume не подхватывает
  векторы прошлого поколения, инвалидация атомарная, parity между движками,
  fallback по размерности.
- Инструменты сборки: `scripts/lint.mjs` (AST-политика без новых зависимостей),
  `scripts/verify.mjs` (`typecheck`, `typecheck-tests`, `test`, `metadata`),
  `scripts/package*.mjs` (pack + smoke изолированной сборки).
- CI-матрица: Linux (Node 22) и Windows (runtime 20.10 + dev 22) — линт, оба
  typecheck, сборка, полный suite, `eval` recall@10, packaged smoke на
  минимальном `engines.node`.

### Changed

- Подтверждение опор стало парным: `decision_claim_digest` считается на пару
  «решение + опора», поэтому частичное подтверждение не амнистирует старые
  пары; `expect` в `evidence` не подтверждает непрочитанную concurrent-версию.
- Валидация привязана к claim+scope: перезапись сохраняет прежний артефакт как
  `stale` в истории, а не затирает его.
- FTS-триггеры — из одного источника, с repair потерянных и искажённых и
  rebuild; integrity-проверка fail-closed по всем строкам до любых записей.
- `expire --dry-run` открывает базу только на чтение (на схеме 12 — отказ без
  изменения байтов); rollback инвалидирует readiness, retry работает.
- CLI: строгий разбор аргументов, полный remap identity-ссылок, перенос истории
  без потерь, настоящие MCP wire-бюджеты, пагинация задач, безопасные
  обновления профиля, guard'ы генерации запросов.
- `bench`: `--te-exec`/`--te-arg` вместо `--te-cmd`, `root`/`--ref-root` не
  меняют cwd runner, `lang` только группирует результаты.
- Веб: CSP-хеши инлайн-скриптов с нормализацией CRLF→LF, `Cache-Control:
  no-cache` на HTML, `HEAD /`.

### Fixed

- Merge: identity без таймштампов, нормализация импорта §7, потерянные задачи и
  воскресшие надгробия.
- Экспорт и UI: пакет находок аудита 2.4.0 (CLI, provenance, merge, export, UI).

### Breaking

- Минимальный Node поднят до **`>=20.10`**: `sharp` из цепочки эмбеддингов
  использует import-атрибуты `import ... with { type: "json" }`, которых нет в
  20.9 — собранный пакет там падал с синтаксической ошибкой, хотя `engines`
  обещал 20.9.
- Схема 14: сборки ≤ 2.4.0 открывают базу v14 без отказа — guard'ов у них нет.
  Откат — из бэкапа; обратная миграция не поддерживается.

### Note

- `understand` в режиме `compact` держит `max_tokens` жёстко: если ни одна
  карточка не помещается, ответ приходит пустым с `meta.reason: "budget"` и
  `meta.truncated: true` — вместо карточки сверх лимита. Поднять бюджет или
  взять `mode: "brief"`.
- Тесты README-контрактов (S-04/S-05) больше не зависят от пути
  `C:/p/agent-skills` на машине автора: каталог задаётся `AGENT_SKILLS_ROOT`,
  без него тесты пропускаются, а CI клонирует `agent-skills` сам.

## 2.4.0 (2026-11-09)

Схема БД не меняется (`user_version` остаётся v13). Меняется наблюдаемое
поведение читающих команд.

### Changed

Читающие команды `export`, `eval` и `conflicts` (а также скриптовый снимок
`stats --funnel --json` и `migrate --dry-run`) открывают базу только на
чтение: ни WAL, ни молчаливой миграции, байты файла не меняются. При
устаревшей схеме команда завершается с кодом 2 и готовой починкой —
`megamemory migrate --apply --db "<путь>"` — вместо молчаливой миграции
базы при открытии. Вернуть прежнее поведение на один запуск:
`MEGAMEMORY_ALLOW_AUTO_MIGRATE=1`.

`bench` и `stats` осознанно остались пишущими: их читающие пути пишут строку
usage-телеметрии (`insertUsage`), `stats --prune` пишет по смыслу команды.
`doctor`, `serve` и MCP по-прежнему мигрируют базу (осознанно: путь записи и
диагностика обязана открывать любую базу).

### Fixed

Ремонт неполной схемы больше не запускается вхолостую: решение о
восстановлении триггеров FTS принимается по количеству триггеров в наборе
(< 3), а не по одному имени-стражу — база с 1–2 триггерами из 3 ремонтировалась
на каждом старте и оставалась неполной. Строка `schema repair` печатается
только когда ремонт действительно что-то изменил; заглушка
`schema objects restored` удалена как мёртвая.

## 2.3.3 (2026-11-08)

Схема БД не меняется (`user_version` остаётся v13), поведение не меняется.

### Changed

DDL триггеров FTS вынесено в один источник (`migrate-schema.ts`), копия в
ремонте схемы удалена; поведение не изменилось, добавлен тест на совпадение
DDL между путями создания и ремонта схемы и на синхронизацию индекса
(вставка/обновление/удаление без rebuild).

## 2.3.2 (2026-11-08)

Схема БД не меняется (`user_version` остаётся v13). Регрессия 2.3.1.

### Fixed

2.3.1 перестала считать свежую базу legacy — и вместе с ложной конверсией
потеряла побочный эффект: новая база создавалась без FTS-индекса, триграмм и
`embed_model`, поиск молча работал через LIKE без ранжирования. Теперь
неполная схема чинится идемпотентно при открытии базы: FTS и триграммы
создаются, индекс перестраивается, данные не трогаются, бэкап и
migration-report не пишутся. Базы, созданные 2.3.1, чинятся при первом
открытии.

## 2.3.1 (2026-11-08)

Схема БД не меняется (`user_version` остаётся v13), поведение API не меняется.

### Fixed

Свежая база больше не считается legacy: маркер конверсии ставится при
создании, поэтому первое открытие новой установки не печатает
`migrated: upstream schema → v3` и не пишет лишний бэкап и migration-report.
Демо-фикстура перегенерирована с корректным маркером.

## 2.3.0 (2026-11-08)

Планы 11–13.1 одним релизом: фикстуры перестают меняться, полнота поиска
дублей возвращена, выход `understand` теперь требует действия.

### Added

План 13: `understand` вызывают, но не используют — выход теперь требует
действия. Ответ `understand` и раньше нес данные, но не говорил, что с ними
делать: агент читал JSON и шёл работать по-своему. Теперь каждый ответ
заканчивается блоком `next` — машинно-исполнимым контрактом:

- `must_read` (до 3) — ссылки из `file_refs` узлов ответа, которые прочитать
  перед правками, с причиной и `node_id`;
- `skip` — файлы, целиком покрытые карточками ответа: читать их целиком не
  нужно; даётся только при честном покрытии — заглушки, опровергнутые и
  слабые узлы skip не дают;
- `followups` (до 3) — готовые вызовы с аргументами: `check_artifacts` для
  снимков подтверждений старше 7 дней, `get_concept` для решений с опорами,
  невидимыми в ответе, `provenance_trace` для узлов с нечистым
  `support_check` (`unknown`/`incomplete`);
- `record` — форма записи результата, присутствует всегда, меняется по
  содержимому ответа (решение / факт / опровержение / пустой ответ).

Блок входит в бюджет: `tokens_estimated` считается по той же wire-форме,
что уходит по проводу (механизм K-03 не тронут). При нехватке места режется
сначала `skip`, потом `followups`; `must_read` и `record` не режутся никогда.
Прежние поля и их значения не изменились — единственное меняющееся число,
`meta.tokens_estimated`, выросло вместе с честной мерой.

Режим `mode: "brief"` в `understand` — до 8 строк текста плюс `next`, без
карточек: для клиентов, которые проглатывают JSON-стены. `compact` остаётся
по умолчанию.

Наблюдаемость: `megamemory stats --funnel` — воронка «understand →
follow-up → запись» по журналу `timeline` (сессия — записи с разрывом
не больше 30 минут; follow-up — чтение после первого understand; запись —
`is_write`). `--json` печатает машиночитаемый объект для скриптов.
`must_read` (refs и node_ids) пишется в timeline с этой версии —
«выдано/открыто» считается по новым сессиям.

### Changed

Скриптовые чтения, открываемые readonly (`stats --funnel --json`,
`migrate --dry-run`), больше не мигрируют базу на месте — при несовпадении
схемы ошибка с командой миграции: для устаревшей базы — готовая
`megamemory migrate --apply --db "<путь>"`, для базы более нового билда —
совет обновить пакет с номером `user_version`. Повреждённая база получает
ошибку целостности (`quick_check` идёт раньше совета мигрировать) —
миграция битый файл не чинит. Остальные команды (`stats`, `export`, `eval`,
`doctor`, MCP-сервер) по-прежнему открывают базу на запись и
авто-мигрируют на месте.

### Fixed

План 11: фикстуры перестают меняться — настоящая причина, а не страж
(08-N2 по существу). `fixtures/demo.db` лежал на схеме v4 при
`SCHEMA_VERSION` 13: любое RW-открытие запускало авто-миграцию, запись
пряталась в `-wal`, а отложенный чекпоинт libsql (нативный хендл
освобождается при GC) переносил её в main на выходе процесса — мутация
147 КБ → 233 КБ без единого явного запроса. Воспроизведено и закрыто
по существу:

- `KnowledgeDB` получил `readonly: true`: `PRAGMA query_only = ON` (запись
  отклоняется `SQLITE_READONLY`), существование файла проверяется до
  открытия, версия схемы сверяется (миграция readonly-соединением
  невозможна). Опция `readonly: true` конструктора libsql 0.5.x
  игнорируется (INSERT проходит) — проверено зондами, полагаться на неё
  нельзя.
- `serve` и тесты работают на копиях фикстур: в обозреватель фикстура
  попадает только копией — serve пишет журнал обращений в обслуживаемую
  базу.
- Страж окружения `MEGAMEMORY_FIXTURES_DIR` (setupFile всех проектов
  vitest, наследуется spawned dist-CLI): RW-открытие фикстуры падает
  `ReadonlyDbError/FIXTURE_WRITE_FORBIDDEN` до создания соединения. Вне
  тестов env не задан — make-demo-db и ручные команды работают как раньше.
- Страж хешей усилен: `scripts/check-fixtures.mjs` (один источник истины
  для repo-hygiene-теста и нового `npm posttest`) проверяет хеши и
  отсутствие сайдкаров **после завершения всех процессов** — отложенный
  GC-чекпоинт больше не проскочит между последним тестом и выходом.
- `fixtures/**` больше не нормализуются git'ом (`-text` в
  `.gitattributes`): CRLF больше не ломает страж; `*.snap` и
  `sha256sums.txt` закреплены за LF. Фикстура перегенерирована на v13 —
  содержимое идентично (17 узлов и 1 ребро; eval recall@5 = 0.800 и
  recall@10 = 0.800, сравнение — план 13.1), sha256sums.txt обновлён.

### Performance

План 12: качество поиска дублей в больших группах возвращено — три ступени
кандидатов вместо одной (компромисс плана 09 снят). План 09 сравнивал
в группах от 200 узлов только узлы с одинаковым нормализованным именем:
«Модуль авторизации» и «Модуль аутентификации», опечатки и синонимы
перестали доходить до сравнения (на фикстуре 100 известных пар находилось
20). Порог и функция сравнения не менялись — меняется только то, какие пары
до сравнения доходят:

- Ступень A — точное имя, как в плане 09 (блок по нормализованному имени).
- Ступень B — триграммы: инвертированный индекс в памяти на время вызова;
  кандидаты — пары с ≥ 3 общими триграммами нормализованного имени.
  Триграммы с документной частотой > 256 не индексируются: сверхчастые
  префиксы («Module …») иначе возвращают квадрат. K = 3 подтверждено
  замерами (K = 4 роняет синонимы: 80/100 против 100/100).
- Ступень C — LSH по эмбеддингам: 8 детерминированных гиперплоскостей
  (фиксированный seed) → 256 корзин, сравнение внутри корзины и между
  соседними по одному биту, O(n) на построение. Повторный вызов на тех же
  данных даёт тот же набор.
- Слияние кандидатов общее для ступеней: топ-50 пар на узел,
  `candidates_truncated` честно считает отвергнутые и вытесненные пары
  (инвариант тестом: выданные + усечённые = все пары выше порога в
  обработанных корзинах). Малые группы (< 200) — прежний квадратичный
  проход байт-в-байт.

На фикстуре 10 000 узлов / 100 известных пар recall 100/100 (до правки
20/100), ложных кандидатов нет. Скорость на месте: flat 10 000 — ~170 мс
(требование ≤ 500), grouped 10 000 и 500 одинаковых имён — без регресса.

По-прежнему не находится: пары без эмбеддингов (сравнение требует векторы
с обеих сторон — FTS-режим даёт ноль кандидатов); пары, чьи векторы
попадают в корзины LSH с разницей ≥ 2 бит, а все общие триграммы имён
сверхчастые; пары в астрономически больших корзинах за окном 2000.
Автоматического слияния по-прежнему нет — `findDuplicates` только
предлагает.

### Migration

Схема не меняется — остаётся v13: обновление с 2.2.0 не требует действий
с базой, откат на 2.2.0 — тоже.

### Known limitation

Эффект `next` живым замером не измерен: клиентов (Kilo/GLM, Codex, Hermes)
и ключей для прогонов нет — `next` пока механизм с базовой линией, а не
доказанная польза. Базовая линия по реальной истории клиента 31.10–07.11
(147 записей, 10 understand-сессий): follow-up 30%, запись 80%, 7.6
обращений к базе на understand-сессию. Замер «после» —
`stats --funnel --json` на будущих сессиях.

## 2.2.0 (2026-11-07)

Серия аудита 2.1.13: 35 находок (S-01…S-08, K-01…K-11, W-01…W-08, C-01…C-08),
UX-01 и архитектурные риски R-серии — девять планов (01–09), полный гейт
964/964. Схема БД не меняется (`user_version` остаётся v13).

**Breaking:**

- минимальный Node поднят до `>=20.9.0` (`sharp` 0.35 и его цепочка
  эмбеддингов `@huggingface/transformers`); Node 18 снят с поддержки в апреле
  2026. Dev-инструментарий (vite/vitest) требует Node >= 20.19 отдельно
  (детали ниже, C-07).
- `export --check` больше не удаляет файлы — только сообщает о лишних;
  prune — отдельное ручное действие (детали ниже, R-05).
- семантика merge/resolve/consolidate изменилась: merge переносит задачи,
  слоты и цепочки; надгробия бьют живые копии рёбер при любом порядке входов;
  объединённый граф публикуется одним `VACUUM INTO` (детали ниже,
  S-03–S-06, S-08).

**Fixed — 35 находок аудита по группам:**

- snapshot/dry-run (S-01, S-07): бэкап — согласованный снапшот `VACUUM INTO`
  (committed WAL включён, retention не трогает чужие файлы); `migrate`/
  `repair-ids --dry-run` работают на одноразовой копии с fingerprint-контрактом
  «nothing written».
- merge/resolve (S-03, S-04, S-05, S-06, S-08): план идентичностей до любой
  записи; перенос задач, слотов, цепочек, алиасов и истории; единая политика
  live/tombstone без воскрешения рёбер; самослияние и слияние в потомка
  отвергаются атомарно; resolve — одна доменная операция для CLI и MCP.
- инварианты и провенанс (K-05…K-11, R-04): supersedes/update валидируются до
  и внутри транзакции; `current_digests.claim` — всегда текущая формулировка,
  подтверждённая — отдельно; артефактный digest по активным file_refs;
  `digest_sources` — дайджест знает состав и версии источников; refresh не
  переснимает refuted/abandoned/expired; `_metadata` libsql вырезается у
  источника.
- поиск и бюджет (K-01…K-04): фильтр актуальности до нарезки top_k; вложенные
  опоры несут полный статус; сериализатор бюджета честный
  (`tokens_estimated` = фактический wire); refuted участвуют в бюджете
  с сохранением причин.
- HTTP/UI (W-01…W-08, UX-01): строгая объектная схема POST /api/consolidate;
  фактический порт после retry; reconnect SSE заменяет состояние целиком;
  timeline-переходы в typed-форме; фильтры provenance применяются к любому
  kind; сравнение двух нод перед Consolidate (preview и apply на одном
  планировщике, устаревшая база — 409 version_conflict); ноль
  inline-обработчиков с данными.
- CLI (C-01…C-06, S-02): exit-коды install честные; `--min`/`--k` разбираются
  до открытия БД; doctor-проба FTS реально ищет имя узла; ref-кэш ключуется
  по проекту; пути экспорта санитизируются (Windows-символы, коллизии имён,
  containment до первой записи).

**Performance:**

- `list_roots` без N+1 (детали ниже, R-06a).
- блокинг поиска дублей устранён (детали ниже, R-06b).

**Migration:** схема остаётся v13 (`user_version` не поднимался); новая
таблица `digest_sources` создаётся лениво и аддитивно, существующие снимки
и базы читаются без миграции. Обратный путь: откат пакета на 2.1.13 не требует
действий с базой — новых колонок в существующих таблицах нет, новые таблицы
старой версией не читаются.

### Производительность больших графов (план 09, R-06a/R-06b)

- `list_roots` больше не делает запрос на каждый корень: child_count
  считается одним `GROUP BY` на чанк, корни читаются страницами под бюджет
  ответа. На графе 100k узлов — 157 мс и 12 подготовленных запросов вместо
  2 456 мс и 10 009, RSS без роста на +200 МБ. Выдача совпадает с прежней.
- Попарный поиск дублей (`consolidate`) в больших группах сравнивает
  кандидатов только внутри блоков по нормализованному имени; на 10 000
  корней — 177 мс вместо 1 404. Введён предел 50 пар на узел: усечение
  видно в отчёте (`candidates_truncated` в CLI и `/api/consolidate`),
  ничего не удаляется автоматически.

### Открытие баз: сырая upstream-схема даёт понятную ошибку (план 09, 08-N1)

`new KnowledgeDB()` на upstream-базе без `user_version` раньше падал
`no such column: status` — выглядело как повреждение базы. Теперь
конструктор бросает `UpstreamSchemaError` (код `UPSTREAM_SCHEMA_V0`) с
командой `megamemory migrate --apply --db <путь>`; пустая база создаётся
штатно, `migrate --apply/--dry-run` поднимает схему как раньше.

### Гигиена (план 09)

- Фикстуры только для чтения: хеши `fixtures/` сверяются с
  `fixtures/sha256sums.txt` на каждом прогоне — мутация фикстуры валит
  тест, а не делает worktree «грязным» у склонировавшего репозиторий.
- Камера timeline: скраб к эпохе, чьи узлы лежат вне вьюпорта (после
  navigateTo к далёкому узлу), центрирует камеру на медиане координат;
  узлы у центра — камера не двигается.

### Breaking: минимальный Node поднят до >= 20.9 (C-07)

`sharp` 0.35 (тянет цепочка эмбеддингов `@huggingface/transformers`) требует
Node >= 20.9, а пакет заявлял >= 18 — установка на 18 падала на engine-strict.
`engines` в `package.json` и бейджи README синхронизированы с реальным
минимумом. Dev-инструментарий (vite/vitest) требует Node >= 20.19 отдельно.
Node 18 снят с поддержки в апреле 2026.

### `export --check` больше не удаляет файлы (R-05)

Раньше `export --check` молча удалял «лишние» `.md` в каталоге экспорта —
в том числе ручные заметки, которые только совпали по расширению. Теперь
`--check` только сообщает о лишних файлах; экспортёр владеет исключительно
файлами, которые сам рендерит, prune — отдельное ручное действие. Также
задокументирована граница dry-run: открытие legacy-базы конвертирует её
(бэкап + одна транзакция), это не часть обещания «ничего не менять».

### Надёжность merge: вывод публикуется одним `VACUUM INTO` (S-04)

Новый объединённый граф собирается в `:memory:` и выгружается одним
`VACUUM INTO` — провал merge больше не создаёт файл вообще, а существующий
`--into` при ошибке откатывается байт-в-байт. Раньше rename после `close()`
на Windows держал EBUSY до сборки мусора.

### Надёжность эмбеддингов: гонки singleton-экстрактора (R-03)

Два параллельных первых embed больше не запускают по своей загрузке модели
(in-flight Promise шарится, отклонённая загрузка не кэшируется), а умирающая
ONNX-сессия не выдаётся новому вызову во время async dispose. Пере-валидация
эпистемических переходов против свежего состояния (K-07) зафиксирована
управляемым гонкой-тестом.

### Веб-обозреватель (R-08)

- Host-gate сужён: убрана невалидная голая форма `::1` (осталась скобочная
  `[::1]:port`), Host без порта принимается только на дефолтном 80.
- Транспортные сбои UI больше не молчат: сбой загрузки графа, карточки узла,
  scrub/вход/выход timeline показывает баннер с кнопкой Reload; недоступный
  d3 (vendor + CDN) даёт явное сообщение вместо голого ReferenceError.

### CI (C-08, R-08)

- Nightly: `npm run build` и smoke собранного CLI до `npm test` — на чистом
  checkout dist нет, интеграции поднимают собранный сервер.
- Release gate в publish: полный тест-прогон до публикации (provenance-аттестация
  не заменяет тесты), сверка версии пакета с тегом релиза, проверка состава
  tarball и smoke установленного пакета.

## 2.1.13

Безопасность веб-обозревателя, честный бюджет `list_roots`, файловые ссылки
с локаторами строк, предупреждение о «вечных» утверждениях и команда
`expire`. Схема БД не меняется (`user_version` остаётся v13).

### Веб-обозреватель: только loopback, без wildcard-CORS, защищённый POST (F1)

Раньше `serve` слушал все интерфейсы с `Access-Control-Allow-Origin: *`, и в
чужой сети база была доступна любому.

- `serve` слушает `127.0.0.1` явно (IPv6 — флагом `--host ::1`; wildcard
  отклоняется), баннер печатает фактический адрес.
- Заголовок `Host` проверяется по белому списку (`localhost`, `127.0.0.1`,
  `[::1]` + фактический порт) — защита от DNS rebinding; чужой `Host` и
  чужой `Origin`/`Referer` получают 403 без CORS-заголовков.
- `POST /api/consolidate` требует same-origin, `Content-Type: application/json`
  (иначе 415) и тело до 64 КБ (иначе 413); невалидный JSON — 400; при любой
  ошибке база не меняется, ответ приходит один раз.
- `Access-Control-Allow-Origin: *` снят с JSON и SSE — same-origin интерфейсу
  он не нужен. GET графа, поиска, экспорта, истории и SSE работают как раньше.
- Это локальный инструмент для человека за машиной, не сетевой сервис.

### Файловые ссылки с локаторами строк (F2)

`check_artifacts` отдавал файловой системе сырую строку: `src/db.ts:605-643`
не статилась и навсегда оставалась `missing`, хотя `bench` локаторы уже резал.

- Новый `src/refs.ts` — один разбор для `bench` и `check_artifacts`:
  `parseRef(ref) → { kind, path, locator, raw }`; формы `path`, `path:12`,
  `path:12-30`, `path#L12`, `path#L12-L30`.
- Git-схемы распознаются до файловой нормализации и не режутся
  (`git:tag:2026` — тег, а не путь с локатором); Windows не ломается: буква
  диска, UNC, двоеточия и `#` внутри имени целы.
- Хеш по-прежнему по всему файлу: локатор ограничивает область цитирования,
  не область хеша. Ключи `node_artifacts` (сырой ref) не меняются — дубли и
  потеря baselines исключены.

### Бюджет `list_roots` (F3)

При переполнении бюджета возвращался расширенный ответ — превышение лимита
увеличивало выдачу вместо сокращения.

- Переход к полному ответу убран: выдача всегда компактная, не помещается —
  режется с конца приоритета (роли → задачи → корни), сокращение помечено в
  `meta` (`truncated`, `dropped`, `dropped_slots`, `dropped_board_top`).
- Бюджет считается по сериализованному ответу вместе со всем, что добавляет
  обработчик (`instructions_status`, `stats`) — оценка и реальная выдача MCP
  не расходятся.
- Бюджет ниже минимума (пустой конверт ответа) — понятная ошибка; usage
  пишется на всех ветках; id и `valid_until` сохраняются при резке.

### Предупреждение о «вечных» утверждениях (F4)

- `create_concept`/`update_concept`: саммари с маркерами состояния
  (смержен/влит/выпущен/релиз/закрыт/ожидает, номер PR, semver, дата) без
  `valid_until` получает предупреждение `state_claim_without_expiry` — узел
  создаётся, запись не блокируется; `kind=digest` пропускается.
- `valid_until` в прошлом — мягкое предупреждение `expired_on_create`.

### `megamemory expire` (F5)

- Ручное проставление `valid_until`: `--ids a,b` или `--report <json>`
  (взаимоисключающие), `--until <дата|past>` (`past` = вчера); по умолчанию
  dry-run с таблицей «id | kind | было | станет», запись — `--apply`.
- Неизвестный id отказывает всю команду (ноль записей); каждое применение
  пишет запись в `timeline` (`tool=expire`); база не создаётся.

### Тесты и документация (F6–F7)

- Интеграционные тесты (`tests/integration/**`) вошли в стандартный прогон
  (`npm test`, проект `integration`); CI гоняет полный прогон после сборки.
  Тесты передают базу явным `--db` и работают в FTS-режиме — модель
  эмбеддингов не тянется.
- Документация: README ×2 (loopback-only `serve`, `expire`, `valid_until` и
  предупреждение, ссылки с локаторами), `docs/bench-protocol.md` (что меряет
  `bench` — контекст и попадание, не экономию всего выполнения; числа внешних
  обзоров не наши), `guide` (предупреждение о сроках), CHANGELOG, `--help`
  (`expire`, `--host`).

## 2.1.12

Срок годности у фактов и опора на git. Схема БД: **v13** (аддитивно:
`node_artifacts.repo_path`; `nodes.valid_until` существует с v5, v13 меняет
семантику чтения, не структуру).

### Срок годности: `valid_until` (F1)

Журнальные узлы не устаревают сами: опор у них нет — `support_check` никогда
не скажет `changed`. Узел «PR #3 не открыт» верен на дату записи и через день
тихо врёт.

- `create_concept` и `update_concept` принимают `valid_until` (ISO-8601);
  `null` снимает срок, мусорная дата отклоняет запись. Сервер срок не
  придумывает: не передал — узел бессрочный.
- `understand` исключает узлы с прошедшим сроком; `meta.stale_excluded`
  считает скрытых, `include_stale: true` возвращает их с пометкой
  `expired: true`. Узел остаётся в графе и в `get_concept` — удаляется только
  из выдачи.
- `provenance_trace`: просроченный предшественник не обрывает цепочку —
  обходится, считается в путях, но помечен `expired` и попадает в слабые
  звенья (новый тип `expired`, приоритет сразу после `abandoned`).
- `stats` — строка `Expired: N`; `doctor` — предупреждение, когда
  просроченных больше 10% активных узлов.
- Superseded-узлы со своим `valid_until` (метка замены от `supersedes`)
  просроченными не считаются — у них своя ось старости.
- В `guide` и сниппете правило: утверждение о состоянии («смержено», «PR
  открыт») обязано иметь срок — иначе это журнал, а не знание.

### Опора на git-объекты (F2)

«Влито в main», «вышел 2.1.11» естественно проверяются тегом или коммитом, а
модель опор знала только файлы.

- Новый вид ссылки: `evidence: [{ref: "git:tag:v2.1.11", why}]`, также
  `git:commit:<sha>` (полный или 7+ символов) и `git:branch:<имя>` — ветка
  только для проверок «уехал ли», не для «влито». Якорь создаётся как раньше
  (`created_via='file_ref'`, `file_refs` = сам ref) и заглушкой не считается.
- Разрешение — существующим механизмом артефактов: новый `kind='git_ref'` в
  `node_artifacts`, digest = `git rev-parse <ref>^{commit}`. sha тот же →
  `unchanged`; тег переехал → `changed` с обоими sha в `weak_links`; ref
  исчез → `missing`. Только локальный git, GitHub API не трогается.
- Репозиторий: `--repo PATH` при старте сервера (по умолчанию — каталог
  базы); путь закрепляется в `node_artifacts.repo_path` при первом
  разрешении, следующие проверки не зависят от cwd. Отсутствие git в системе
  — честная ошибка, не тихий `unchanged`.

### Прогон без флагов = прогон с флагами (F3)

- `vitest.config.ts`: `maxWorkers: 3` по умолчанию; для файлов, открывающих
  базу (libsql) или работающих с эмбеддингами — проект `db` с
  `testTimeout: 15_000` (известный флак 5-секундных таймаутов), чистые
  текстовые тесты — проект `unit` с дефолтными 5 с. `npm test` без
  аргументов теперь даёт тот же результат, что `npm test -- --maxWorkers=3`.

### Разовая уборка журналов (F5)

`scripts/report-journals.mjs` находит узлы, похожие на журналы (дата/PR/
релиз/«не начато»/«влито»/«закрыто» в саммари у decision/feature/digest/
module), печатает таблицу (опоры, `valid_until`, вероятные противоречия) и
ничего не меняет — решение по каждой строке за владельцем.

## 2.1.11

Якоря без номеров строк. Схема БД: **v12** без подъёма версии — правка
данных, не структуры.

### Повторный бэкфилл created_via (F1)

Миграция v11→v12 (`2.1.10`) признавала якорем только имя вида
`path:строка` / `path:старт-конец`. Ссылка на файл целиком
(`plans/report.md`) — законная опора, но оставалась помеченной `agent` и
попадала в `Stubs`: на живой базе MegaMemoryAgent — `Stubs: 1` на
bench-узле.

- Признак пути ослаблен: в имени есть разделитель каталогов (`/` или `\`)
  и нет пробелов по краям — требование «:строка» снято. Якорь по-прежнему
  требует все три признака сразу (шаблонное саммари file-fact,
  `file_refs[0] === name`, имя-путь), поэтому риск ложного опознания
  минимален.
- Базы на v12 старый бэкфилл уже прошли, поэтому правка — идемпотентный
  повторный проход при открытии базы: строки `created_via='agent'` с тремя
  признаками якоря переводятся на `file_ref`. Однократность — флаг
  `created_via_backfill_v2 = done` в meta; `SCHEMA_VERSION` не поднимается.
- Поведение записи не менялось: отказ `create_concept` на шаблонные
  саммари в силе, `created_via` новых узлов ставится явно при создании.

### Проверка на живых базах (копии, оригиналы не тронуты)

| база | до | после |
|---|---|---|
| MegaMemoryAgent, 27 узлов | `Supports: 13 (anchors 0, claims 13), Stubs: 1`, в weak_links есть `stub_support` | `Supports: 13 (anchors 1, claims 12), Stubs: 0`, `stub_support` нет |
| MODX (TwonkyGrabber3), 11 узлов | `Supports: 8 (anchors 8, claims 0), Stubs: 0` | без изменений |

### Тесты

6 новых в created-via: якорь-файл без «:строка», impostor
(`file_refs[0] !== name` остаётся заглушкой), диапазон «как раньше»,
нешаблонное саммари не трогается, идемпотентность с флагом, `stats`
после прохода. Один старый ассерт перевёрнут по смыслу патча: имя-путь
без «:строка» теперь якорь.

## 2.1.10

Якоря отделены от заглушек, weak_links смотрит на всех носителей знания,
дубли по смыслу не создаются. Схема БД: **v12** (аддитивно, миграция на
открытии).

### Якорь отличается от заглушки (F1)

`2.1.9` посчитал заглушками собственные якоря: узлы вида «File-fact node for
"…" — created as a provenance support» создаются сервером по
`evidence: [{ref}]` — так задумано и описано в README, — но
`STUB_SUMMARY_PATTERN` ловил ровно этот шаблон. На живой базе `stats` показывал
`Stub supports: 8` на легитимных опорах, а `weak_links` — `stub_support`.

- Схема v12: колонка `nodes.created_via` (`agent` | `file_ref` | `import` |
  `auto`). Миграция аддитивная; старые строки размечаются одноразово: якорь —
  при всех трёх признаках (шаблон file-fact, `file_refs[0] === name`, имя вида
  `path:строка` / `path:старт-конец`), остальное — `agent`.
- Заглушка — только ручной узел (`created_via='agent'`) с шаблонным/коротким
  саммари. Якорь (`file_ref`) не считается заглушкой никогда.
- `stats`: строка опор делится — `Supports: 6 (anchors 5, claims 1)` — плюс
  `Stubs` только по ручным. `weak_links` и `supports[].quality` различают
  происхождение так же.
- Отказ `create_concept` для ручных заглушек не смягчён: различие теперь по
  `created_via`, а не по тексту. `allow_stub: true` по-прежнему пишет ручную
  заглушку с `epistemic_status = "stub"`.

### weak_links по всем носителям знания (F3)

Проверялись только `kind=decision`: заглушка под `pattern` или `feature` была
невидима в `weak_links`, хотя `stats` её считал. Теперь проверяется любой узел,
на который есть опоры, независимо от `kind`; `no_support` и состояния
`support_check` остаются решениями (у не-решений нет обязательства иметь
опоры). Бюджеты (`max_check_edges`, `max_check_bytes`, сканирование) работают
как прежде.

### Дубли по смыслу при создании (F4)

Две сессии независимо записали одну и ту же работу — сервер не помешал,
слияние сработало постфактум. `create_concept` перед вставкой проверяет
нормализованное имя (регистр, пробелы, пунктуация, ё/е) и вектор саммари
(топ-3, порог косинуса — `dedupe.threshold` в `megamemory.config.json`, по
умолчанию 0.92, env `MEGAMEMORY_DEDUPE_THRESHOLD`). При совпадении узел не
создаётся: ответ несёт `duplicate_of`, `similarity`, `matched_by`
(`name` | `semantic`) и текст «Похожий узел уже есть; обнови его или передай
force: true». `force: true` создаёт как обычно. Проверка не применяется к
`kind=digest` и к серверным якорям; при выключенном векторном канале работает
только проверка по имени.

### Прочее

- Отчёты планов убраны из репозитория, `plans/` в `.gitignore` (chore-коммит
  на `main`).

## 2.1.9

Два дефекта, найденные на живом проекте 2026-11-04 (TwonkyGrabber3). Схема БД
не менялась.

### Пустой веб-интерфейс (F1, регрессия с момента появления `{{D3_SRC}}`)

`serve` подставлял в страницу `/vendor/d3.min.js`, но каталога `web/vendor/`
в пакете не было — в tarball'ах 2.1.4–2.1.7 лежит только `index.html`. Итог:
404, `d3 is not defined`, пустой экран при живых данных.

- `web/vendor/d3.min.js` (d3 v7.9.0, ~280 КБ) теперь в пакете и в tarball'е —
  обозреватель работает офлайн.
- Если вендорного файла на диске нет и `MEGAMEMORY_D3_URL` не задан —
  фолбэк на CDN (`https://cdn.jsdelivr.net/npm/d3@7/dist/d3.min.js`) с
  напечатанной строкой `d3: локальный файл не найден, используется CDN`.
  Молчивого 404 больше не бывает.
- `MEGAMEMORY_D3_URL` остаётся приоритетнее всего (офлайн-установки с
  самодельным зеркалом).
- `/api/health` и `doctor` несут `d3_source`: `local` / `cdn` / `env`.

### Опоры-заглушки не принимаются (F2)

`create_concept` принимал любой текст, поэтому агент закрывал требование опоры
узлами вида «File-fact node for … — created as a provenance support». У
заглушки нет утверждения: она не может ни подтвердиться, ни устареть, но в
`stats` и `weak_links` выглядит как подтверждение. На TwonkyGrabber3 так
появились 8 из 11 опор.

- `create_concept` отклоняет `summary`-заглушку: шаблон (`file-fact node`,
  `provenance support`, `file: …`) либо короткий текст без глагола-утверждения.
  Проверка не применяется к `kind=module` и диджестам. Отказ объясняет: файл
  передавай как `evidence: [{ref, why}]`, узел — только для мысли, которую
  нельзя выразить ссылкой.
- Обход для осознанных случаев — `allow_stub: true`: узел запишется с
  `epistemic_status = "stub"` и останется видимым как слабое звено.
- Уже записанные заглушки не удаляются, а помечаются: новый тип
  `stub_support` в `weak_links` (решение опирается на узлы без утверждения),
  поле `quality: "stub" | "claim"` у каждой опоры в `provenance_trace.supports[]`,
  строка `Stub supports: N` в `stats` и `doctor`.

### Сниппет: файл — это ref, а не узел (F3)

В блок опор онбординг-сниппета добавлено правило: опора на файл — это
`evidence: [{ref: "path:строки", why}]`, а не новый узел; узел-опору создавай
только для мысли, которую нельзя выразить ссылкой. Лимит 60 строк сохранён.

## 2.1.7

Два дефекта первого реального прогона провенанса (аудит живой базы 2026-11-04,
`audit-before-confirm-report.md`). Схема БД не менялась — всё считается на
чтении (`user_version` остаётся 11).

### Дайджесты до первого подтверждения (F1)

`get_concept` и `provenance_trace` не отдавали `claim_digest` узла без
снимка, а `confirm_supports` требует `expected_claim_digest` — первое
подтверждение было невозможно без воспроизведения алгоритма хеширования вне
сервера (в аудите так и вышло). Теперь:

- `get_concept` несёт `current_digests` — `{claim, status, format_version,
  source}`. Для неподтверждённого узла `source: "computed"` (дайджест текущей
  формулировки — то, что нужно первому подтверждению); для подтверждённого
  `source: "snapshot"` (дайджест подтверждённой формулировки из снимка —
  устаревшее значение честно отклонится `version_conflict`). `status` всегда
  текущий: узлового снимка статуса не существует.
- `provenance_trace` несёт тот же `current_digests` у корня (null для
  удалённого корня — надгробие дайджестов не отдаёт) и `supports[]` — полные
  `claim/status/edge` дайджесты каждой живой опоры, ровно то, что ждёт
  `items[]` подтверждения. Не превью из 12 символов — они остались в
  `provenance_history`. Список ограничен 50 записями с честным
  `supports_count`.
- Компактный `understand` дайджестов не содержит — это плата токенами на
  каждом чтении.

Контракт: значение `current_digests.claim`, переданное в `confirm_supports`,
принимается без `version_conflict`, если узел не менялся между чтением и
подтверждением.

### Опоры внутри решения в выдаче (F2)

После появления 11 узлов-опор `hit_rate@1` на живой базе упал с 0.93 до
0.71: опора содержит термины запроса дословно и вытесняет своё решение с
первого места. Теперь в `understand` (компактный режим) опора, чьё решение
тоже в выдаче, убирается с верхнего уровня и вкладывается в решение
(`supports: [{id, name, summary}]` у узла). Глубина — один уровень (опора
опоры остаётся наверху); если решение не попало в выдачу, опора остаётся
самостоятельным фактом; порядок верхнего уровня не меняется; освободившийся
слот дозаполняется (top_k не проседает); токены вложенных опор входят в
`tokens_estimated`; `meta.supports_inlined` — сколько вложено, `returned`
считает верхний уровень. Множество доступных id не уменьшается.

### Bench: вложенные опоры считаются найденными (F3)

Ранг и `hit` считаются по объединению: верхний уровень в порядке выдачи,
вложенная опора — на позиции своего решения. `top_ids` включает вложенные id
(отдельно помечены в `nested_ids`); проверка unknown/stale идёт по всему
объединению — вложенная опора не выпадает из учёта.

### Документация (F4)

README (RU/EN) и `docs/bench-protocol.md` — раздел «почему `hit_rate@1`
может упасть после пополнения базы» (`supports_inlined`); `guide` —
дайджест решения берётся из `get_concept.current_digests`, руками считать не
нужно; описания `get_concept`/`confirm_supports`/`provenance_trace` называют
точные места, где живут дайджесты (в компактном `understand` их нет).

Живой прогон (копия базы 2026-11-04, тот же вопросник, `--baseline files
--files-top 3 --ref-root project`): `hit_rate@1` 0.71 → **0.93**, медиана
r(files) 82.33 → 84.91, graph-токены 19 059 → 18 892 (−0.9%),
`unknown_supports` 19 → 20 вхождений при том же объединении из 4 решений
(+1 — дозаполнивший слот узел q2 вытащил в выдачу ещё одно найденное
неподтверждённое решение; очередь подтверждений не выросла).

19 новых тестов; ассерты прежних не тронуты. Полный прогон зелёный
(`db.test.ts` исключён на Windows, 4 флака 5s-таймаутов перепроверены в
изоляции).

## 2.1.6

Честные цифры `bench`: пять дефектов замера, из-за которых цифра была либо
завышена, либо не поддавалась проверке (по итогам живого прогона 2.1.5:
`hit_rate 1.00` при ранге 6, медиана ×50.93). Схема БД, провенанс и
MCP-инструменты не тронуты.

### Ранг и hit_rate@1 (F1)

`hit: yes` значил «ожидаемый узел где-то в топ-10» — цифра читалась сильнее,
чем есть. `QuestionResult` получил `expected_rank` (1-based позиция лучшего
совпавшего `expect_nodes` в выдаче; при двух ожидаемых считается по лучшему)
и `top_ids` (id в порядке выдачи). В таблице — колонка `rank`, в итоге —
`hit_rate@1` рядом с прежним `hit_rate` (топ-10, обратная совместимость).
Всегда `hit_rate@1 ≤ hit_rate`.

### Рефы с суффиксом строки (F2)

`src/db.ts:9` и `src/db.ts:605-643` раньше не статились — `statSync` получал
строку с `:N`, и реф всегда падал в `missing`. `splitRefSuffix` отрезает
` :N` и `:N-M` только когда хвост после последнего `:` — цифры или
цифры-цифры; двоеточие диска (`C:\...`, позиция 1) и двоеточие внутри имени
(`a:b.ts`) не режутся. Все варианты суффикса считаются тем же файлом, что и
голый путь — токены не удваиваются; пустой суффикс (`src/db.ts:`) — честный
`missing`, не падение.

### Несколько корней рефов (F3)

Одна база держит три конвенции путей (`src/...` от корня репозитория,
`project/src/...` и `plans/...` от рабочего каталога) — ни один cwd не
покрывал все: от cwd разворачивалось 27/45 рефов, от корня репо 18/26.
Новый флаг `--ref-root PATH` (повторяемый) и поле `ref_roots` в вопроснике
(на вопрос, перебивает флаг). Порядок резолва: корни вопроса → `--ref-root`
→ git-корень (`git rev-parse --show-toplevel`, если это репозиторий) → cwd;
побеждает первое попадание, детерминированно. Кэш «реф → путь» на весь
прогон — тот же реф не статится по 14 раз. В итоге — строка
`refs: resolved N/M (roots: ...)`; в строке вопроса `missing:N` остаётся.

### Честный baseline: --files-top (F4)

`--baseline files` складывал **все** `file_refs` найденных узлов — десятки
тысяч токенов и ×50, которых в жизни не бывает: живой агент читает два-три
файла. `--files-top N` (по умолчанию 0 = все, прежнее поведение) считает
baseline по первым N уникальным файлам в порядке выдачи узлов (внутри узла —
порядок `file_refs`). В отчёте второе отношение `r(files-top)` и медиана по
нему, в таблице — колонка `files(top)`. Всегда `r(files-top) ≤ r(files)`;
если N больше числа уникальных файлов — равенство.

### unknown_supports и stale по вопросам (F5)

Прежний агрегат по всему топ-10 (54 при восьми решениях в базе) не отвечал
на вопрос «к какому вопросу и какие именно решения». `QuestionResult` несёт
`unknown_support_ids` и `stale_ids`; в строке вопроса — заметки `unk:N` и
`st:N`, в итоге — сумма и объединение id (до 10, дальше `+N`).

### Холодный старт (F6)

Первый вопрос живого прогона — 17.7 с против 14–24 мс остальных: грузится
модель эмбеддингов. Если время первого вопроса больше чем в 5 раз превышает
медиану остальных — в notes первой строки `cold-start`, в итоге строка
`warmup: ...s (model load, excluded from median time)` рядом с медианой без
него. Время не выбрасывается молча — печатаются обе цифры.

### Документация (F7)

`--help`: `--ref-root`, `--files-top`, `hit_rate@1` в строке bench. README
(оба языка) и `docs/bench-protocol.md` — раздел «Как читать цифры»:
`hit_rate@1` против `@10`, `r(files)` против `r(files-top)`, почему ×50 из
«всех рефов» не бывает в жизни, что значит `unknown_supports`. В `guide` —
одна строка: для честной цифры — `--files-top 3`, и смотри `hit_rate@1`.

### Тесты

20 новых: ранг и hit_rate@1 (узел первым/третьим/без expect_nodes), рефаксы
с суффиксом (тот же файл, Windows-путь, двоеточие в имени, пустой суффикс),
корни (git-корень при cwd в подкаталоге, приоритет `--ref-root` над cwd и
`ref_roots` вопроса над флагом, один реф в двух корнях — один файл), files-top
(меньше токенов и r, N больше числа файлов, порядок узлов а не алфавит),
unknown/stale по вопросам (unk:1 с id, подтверждённое решение unk:0, сумма
равна итогу), холодный старт (обе цифры, cold-start только в первой строке),
`--help` и README ×2. Снапшот хелпа обновлён. Ассерты прежних тестов не
менялись; полный прогон зелёный (`db.test.ts` на Windows исключён —
зависание libsql, известное с 2.1.3).

## 2.1.5

Онбординг агента с первого запуска и измеритель экономии. Схема не меняется.

### Проблема

Сниппет в `AGENTS.md` описывал базовый цикл understand → work → update, но
про провенанс (2.x) не говорил ничего: агент создавал решения без опор, не
подтверждал версии опор и читал `support_check.state: unknown` как «всё
хорошо». А вопрос «помогает ли память вообще» решался на ощупь: ни одной
команды, которая показала бы экономию числом.

### Онбординг: провенанс в сниппете (F1)

В `AGENTS_MD_SNIPPET` добавлены четыре темы — весь блок остался в пределах
60 строк (тест следит за объёмом: блок живёт в контексте каждой сессии,
распухший начнут игнорировать):

- **опоры при записи** — `evidence: [{node | ref, why}]` в том же вызове,
  что и создание; `why` — что именно в опоре поддерживает вывод;
  `file_refs` без опор не считаются (auto_ground выключен по умолчанию),
  автовыведенные опоры — черновик, не проверка;
- **подтверждение версий** — `confirm_supports` с digest'ами из ответов
  `provenance_trace`/`get_concept`; чтение состояний `support_check.state`
  (`unknown` и `incomplete` — не «всё хорошо»), реакция на `changed`,
  честная неполнота `truncated_by`;
- **устаревшие инструкции** — `instructions_stale: true` → `megamemory install`;
- **что записывать** — одна мысль — один узел, конкретика в саммари,
  примеры хорошего и плохого узла.

### `megamemory guide` (F2)

Команда печатает тот же текст, что уходит в `AGENTS.md`, плюс пример сессии
(старт → вопрос к графу → запись с `evidence` → подтверждение) и раздел
«Измерение пользы». Сниппет переехал в `src/guide.ts` — одна константа, два
потребителя: install пишет её в AGENTS.md, guide печатает; разойтись они не
могут (тест сверяет).

### `megamemory bench` (F3)

Числа вместо ощущений: сколько токенов стоит сориентироваться и ответить по
графу против альтернативы.

```
megamemory bench --db <база> --questions q.jsonl --baseline files|te|both
```

- `files` (по умолчанию) — токены файлов из `file_refs` найденных узлов;
  файлы больше лимита (200 КБ, `--file-limit`) считаются по размеру с
  пометкой `estimated`;
- `te` — вывод внешнего структурного инструмента (`--te-cmd` с `{query}`;
  `te_cmd` и `lang` можно задать на вопрос), `baseline_te_tokens` из файла
  вопросов используется без запуска команды;
- `both` — оба отношения рядом: где память выигрывает, а где структурный
  инструмент — верный вызов; разбивка медиан по `lang`.

В таблице по вопросам и в итоге: `ratio = baseline_tokens / graph_tokens`,
время до графа и до baseline, `hit_rate` (ожидаемые узлы в топ-10),
`stale_hits` (найденные узлы с `support_check.state = changed`),
`unknown_supports` (найденные решения без подтверждения). Вопросы, где граф
проиграл (`ratio < 1`), печатаются, а не прячутся. Честная оговорка печатается
каждым прогоном: измеряется стоимость ориентации, а не качество ответа —
дешёвый неверный ответ не экономия.

### Протокол A/B и документация (F4, F5)

`docs/bench-protocol.md` — ручной протокол живого сравнения двух сессий
(10 вопросов, медианы, положительный результат только при выигрыше и по
токенам, и по правильности) и раздел о том, что `bench` меряет по данным
графа, а протокол — поведение живого агента; одно другое не заменяет.
README (оба языка) — раздел «Измерение пользы» с тремя режимами; в сниппет
и `guide` добавлен абзац про `bench`; `--help` перечисляет `bench`,
`--baseline files|te|both`, `--questions`, `--te-cmd`, `--file-limit`.

### Тесты

19 новых: 11 на `bench` (ratio, промахи, лимит файлов, суммы, пустой
вопросник, te-заглушка, шаблон без `{query}`, both, preset без запуска
команды, приоритет `te_cmd` вопроса и разбивка по языкам, stale/unknown
счётчики), 8 на сниппет/guide/доки (объём ≤ 60 строк, ключевые слова
провенанса, один источник текста, пример сессии 15–20 строк, `--help`,
README ×2, bench-protocol). Снапшот хелпа обновлён — добавились строки
`guide`/`bench` и их флаги.

## 2.1.4

Единый `--db` во всех командах CLI и запрет тихого создания базы
диагностическими командами. Схема не меняется.

### Проблема

`--db` был заявлен в хелпе только для `stats`/`conflicts`/`resolve` (и
разобран ещё в `merge` со своими позиционными аргументами). Остальные
команды, открывающие базу — `doctor`, `migrate`, `repair-ids`, `reembed`,
`digest`, `export`, `eval`, `consolidate` — флаг молча игнорировали и брали
путь из `MEGAMEMORY_DB_PATH` или из `./.megamemory/knowledge.db` в текущем
каталоге. Опечатка в пути создавала пустую базу: `doctor` рапортовал «0
проблем», отчёты строились не по той базе, копию нельзя было проверить, не
входя в её каталог.

### Единый резолвер пути

Новый модуль `src/db-path.ts` (`resolveDbPath`). Порядок источников:
`--db PATH` / `--db=PATH` → `MEGAMEMORY_DB_PATH` (пустая строка считается
незаданной) → `<cwd>/.megamemory/knowledge.db`.

- `--db` дважды — ошибка о неоднозначности, а не «последний выиграл».
- `--db` без значения, `--db=` без значения, каталог вместо файла —
  отдельные внятные ошибки с путём в тексте.
- Несуществующий файл → «База не найдена: <путь>. Укажи --db,
  MEGAMEMORY_DB_PATH или запусти из каталога проекта» — и **файл не
  создаётся**.
- `allowCreate` остался только у `serve` и MCP-режима: первая установка
  законно создаёт базу.

Все команды, открывающие базу, переведены на резолвер; `merge` не тронут —
у него позиционные аргументы для нескольких баз. В хелпе `--db` описан один
раз как глобальная опция, пометка «для stats/conflicts/resolve» убрана; у
каждой подкоманды, работающей с базой, в строке указан `--db PATH`.

### Тесты

16 новых: приоритет источников (`--db` > env > cwd), `--db=`, ошибка без
создания файла (включая сквозной `doctor` на пути с опечаткой — exit 1 и
файл не появился, а не «0 проблем» на пустой базе), двойной `--db`,
каталог вместо файла, регресс `allowCreate` у `serve`, снапшот хелпа.

## 2.1.3

Два отложенных пункта из §10 дизайна снимка обоснования (plan-4-fingerprint-design-v2):
журнал ревизий опор и digest внешних артефактов. Схема поднимается до **v11**
(миграция на открытии, идемпотентная, старые базы получают новые таблицы и
колонку; путь 10 → 11 проверен на копии живой базы — она прошла весь путь
7 → 11 одним открытием, данные целы, doctor зелёный). Третий пункт §10 —
bootstrap старых решений — сознательно не сделан: массовое подтверждение
непроверенных решений стёрло бы сигнал `unknown` вместе с настоящими
расхождениями.

### Журнал ревизий опор (F1)

Снимок отвечает на вопрос «изменилось ли с момента подтверждения», но не на
«что было раньше и когда». Теперь у каждой пары «решение—опора» есть цепочка
версий — таблица `support_revisions`.

- **Журнал пишется там же, где пишется снимок** — правило, а не перечень мест:
  `confirm_supports`, carve-out `create_concept` с `evidence` и перенос при
  merge. Мутации и чтения в журнал не пишут — инвариант «мутация не
  подтверждает» не тронут.
- Первое подтверждение пары открывает цепочку записью `agent/confirmed`;
  повторное подтверждение с другим digest'ом уносит старую версию в журнал как
  `superseded/reconfirmed` (с её собственным временем подтверждения); пустое
  подтверждение пишет `removed`; перенос при merge — `import`, а при
  пере-якорении ребра на новый rowid — `import/edge_relinked`.
- **Ретеншн: 50 ревизий на пару и 365 дней.** Лимит пары подрезается при
  записи (один индексированный DELETE), дневная чистка едет на записях пачками.
- Новый инструмент `provenance_history(decision_id, support_id?, limit=20)`:
  по каждой паре цепочка newest-first — `confirmed_at`, `source`, `reason`,
  превью digest'ов (12 символов) и признак «это текущая версия». Никаких тел
  узлов — только версии.
- Старые базы начинают с **пустым журналом**: история не выдумывается, цепочка
  открывается первым подтверждением после обновления.

### Digest внешнего артефакта (F2)

Опора может ссылаться на файл или коммит; если файл переписали, саммари могло
остаться прежним — и снимок молчал. Новый инструмент `check_artifacts` и
таблица `node_artifacts`.

- **Только явный вызов**: ни чтение узла, ни трассировка файлы не читают и не
  хешируют — фоновое хеширование на каждом чтении это и приватность, и
  стоимость. `file` — sha256 содержимого потоком; `git_blob` (`<rev>:<path>`) —
  `git rev-parse` + `git cat-file`, только если каталог под git. Отсутствующий
  файл — запись `missing` (в таблице `digest: null`, прежнее значение остаётся
  в `prev_digest`), не падение. `max_files` ограничивает работу, лишнее —
  `truncated: true`.
- **Вердикт по содержимому, не по часам**: `confirm_supports` сохраняет digest
  наблюдённых артефактов опоры в сам снимок (`support_baselines.artifacts_digest`,
  NULL = ничего не наблюдалось — честно нет сигнала). `support_check` сравнивает
  текущее наблюдение с сохранённым: первая проверка после подтверждения не
  даёт ложного «изменилось», двойное изменение не теряет сигнал (сравнение с
  подтверждённым, а не с предыдущим наблюдением), повторное подтверждение
  снимает сигнал.
- `support_check` различает `support_changed` и `artifact_changed` — это не
  замена саммари, а изменившийся источник. В `weak_links` отдельный тип
  `artifact_changed` с путём и превью обоих digest'ов; `prev_digest`/`changed_at`
  в таблице — только для текста предупреждения, на вердикт не влияют.

### Ограничения

- **`kind = 'url'` не поддерживается** сознательно: сетевые запросы из
  MCP-сервера — отдельное решение с таймаутами, прокси и приватностью.
- Bootstrap старых решений не сделан: старые решения остаются `unknown`, пока
  агент их явно не подтвердит. Массовое подтверждение — отдельная команда с
  `confirmed_by: 'bootstrap'` и отдельной метрикой, не смешанной с проверенными.

### Doctor и миграция

- Doctor проверяет наличие `support_revisions` и `node_artifacts` и печатает
  число ревизий и наблюдений артефактов (отсутствующая таблица — проблема, а
  не заметка).
- Миграция идемпотентна; открытие базы v10 (и старше) создаёт обе таблицы и
  колонку `artifacts_digest`, данные и снимки целы, журнал стартует пустым.

## 2.1.2

Четырнадцать правок по двум ревью (Astra целиком, Sol по `support-baselines.ts`).
Новых возможностей нет; схема не меняется. Одно изменение поведения: слияние
баз теперь фиксирует расхождение живого ребра и надгробия как конфликт
`needs_merge`, а не решает его порядком входов (см. «Слияние»).

### Падения и тихая потеря (F1, F3, F6, F14)

- **Два `evidence` с одним `ref`** больше не роняют `create_concept`: повтор
  переиспользует уже запланированный узел-источник (одна опора, один снимок),
  первая формулировка `why` побеждает.
- **Удалённый корень терминален** и в обходе провенанса: `provenance_trace`
  показывает заглушку и не раскрывает исторические рёбра (раньше
  `D → F → G` по удалённому `D` выдавал `F` и `G`, в том числе в режиме
  `retrospective`).
- **Нестроковые ожидания в `confirm_supports`** (`expected_claim_digest`,
  `expected_edge_digest`) дают штатный `version_conflict` с внятным текстом,
  а не `TypeError` на `.slice()`; все три ожидания проверяются по типу до
  сравнения.
- **`provenance_metrics` читает один снимок**: весь вызов идёт в одной
  читающей транзакции, конкурентное удаление между выборкой и проверкой
  больше не роняет вызов на `null.state` — исчезнувший вход учитывается как
  непроверенный.

### Честность метрик и ответа (F4, F5, F13)

- **`unknown` внутреннего узла-факта виден**: у любого показанного узла с
  `informed_by`, чьи опоры не подтверждены снимком, появляется запись
  `support_unreviewed` (раньше проверялись только решения и только
  `changed`), корень по-прежнему несёт свой `support_check`.
- **`total_exact: false` при обрезке `max_nodes`**: узел, не попавший в
  бюджет, не раскрывается, его потомки не считаются — сочетание «неполное
  число / `exact: true`» запрещено.
- **`in_paths_capped` наследуется потомком**: ребёнок узла, упёршегося в
  потолок путей, тоже помечен (иначе усечённое число читалось как точное).

### Бюджет, который действительно ограничивает работу (F7–F12)

- **Хеш саммари решения идёт через `consume`** (F7): 10 МБ формулировки при
  бюджете в 1 байт дают `incomplete`, а не полный хеш и чистый вердикт.
  Замер в тесте через обёртку `node:crypto`: при бюджете 1 байт хешировано
  0 байт; при достаточном — саммари проходит через хешер и `claim_changed`
  выставляется.
- **Запасной путь снимков — точечное чтение по `edge_key`** (F8), без
  материализации всей активной истории пары. Замер на фикстуре «одна живая
  связь + 1000 активных снимков того же support с разными `edge_key`,
  минимальный бюджет»: материализовано строк **1000 → 2**.
- **Метрики под бюджетом** (F9): выборка решений идёт keyset-страницами,
  размер страницы ограничен остатком бюджета, `metrics_truncated`
  выставляется пробой `LIMIT 1` только когда решения реально остались
  непроверенными (семантика «исчерпание ровно на последнем — не обрезка»
  из 2.1.1 сохранена). Замер на 2000 решениях с бюджетом 1: материализовано
  строк решений **2000 → 1**.
- **`CheckBudget` валидирует аргументы** (F10): `NaN`/`Infinity`/отрицательные
  и дробные значения — ошибка конструктора, а не молча отключённый бюджет;
  0 остаётся допустимым (закрытый бюджет).
- **`consume` различает исчерпание и отказ** (F12): попытка сверх
  исчерпанного бюджета поднимает `exceeded`, точное исчерпание по лимиту —
  нет.
- **Мёртвые снимки идут keyset-страницами** (F11), а не `LIMIT/OFFSET`:
  страница стоит своих строк, а не повторного прохода префикса.

### Слияние: расхождение копий — конфликт, а не порядок (F2, изменение поведения)

Дедупликация рёбер при слиянии двух баз шла по ключу с `description`, а
уникальный индекс БД — только по `(from_id, to_id, relation)`. Живое ребро с
одним рационалом и надгробие того же ребра с другим считались разными: второй
`INSERT OR IGNORE` молча отбрасывался, и результат зависел от порядка входов —
при одном порядке оставалось живое ребро, при другом надгробие. Теперь
дедупликация идёт по тому же ключу, что и индекс, а расхождение `removed_at`
или `description` между копиями регистрируется как `needs_merge` (счётчик
`edgeConflicts` в отчёте слияния); правило «надгробие побеждает живое»
применяется внутри ключа. Слияние баз с расходящимися копиями одного ребра
теперь даёт помеченный конфликт вместо тихого выбора одной из сторон.

## 2.1.1

Четыре правки по ревью после 2.1.0 и ретеншн журнала вызовов. Новых
возможностей кроме ретеншна нет; схема поднимается на v10 (индекс живых опор).

### Честный контракт чтения (F1)

Описания `get_concept` и `provenance_trace` утверждали «чтение не пишет
ничего», при этом MCP-обёртка пишет строку телеметрии вызова в `timeline` на
КАЖДЫЙ вызов, включая чтение. Формулировка теперь точная: в граф и снимки эти
инструменты не пишут ничего; служебная телеметрия вызовов (`timeline`) ведётся
отдельно и на провенанс не влияет. Описание `provenance_audit` не менялось —
его журнал прогонов и правда единственное, что он пишет. Новый интеграционный
тест говорит с сервером по stdio (MCP) и закрепляет контракт на слое обёртки:
счётчики `nodes`, `edges`, `support_baselines`, `provenance_audit_runs` не
меняются, `timeline` растёт ровно на вызовы — телеметрию нельзя «убрать для
чистоты», не сломав тест.

### Индекс живых опор и keyset-пагинация (F2, схема v10)

Страничный запрос живых опор использовал `ORDER BY to_id LIMIT/OFFSET` —
каждая страница пересортировывала ВСЕ живые рёбра узла: звезда 20 000 опор с
бюджетом 1 платила за всю звезду. Теперь:

- схема v10: индекс `idx_edges_live_from_to` на
  `edges(from_id, relation, removed_at, to_id)`; миграция идемпотентная,
  старые базы получают индекс той же веткой при открытии (паритет со
  свежими);
- пагинация переведена на keyset: `to_id > последний ORDER BY to_id LIMIT n`
  — `to_id` уникален в паре (из `idx_edges_unique`), курсор не пропускает
  строки, работа страницы пропорциональна самой странице.

Бенчмарк `scripts/perf-trace.mjs` (медианы provenance_trace): звезда 10 000 —
232 → 213 мс, звезда 20 000 — 378 → 344 мс. `EXPLAIN QUERY PLAN` страничного
запроса — `SEARCH ... USING INDEX idx_edges_live_from_to`, без `SCAN` и без
`TEMP B-TREE`.

### Ретеншн журнала вызовов (F5)

`timeline` писала строку на каждый вызов инструмента, и чистки не было ни
какой — на активной базе десятки тысяч строк в том же файле, который агент
таскает с собой. Теперь:

- настройки `MEGAMEMORY_TIMELINE_RETENTION_DAYS` (по умолчанию 90) и
  `MEGAMEMORY_TIMELINE_MAX_ENTRIES` (по умолчанию 50000); `0` в любой из них
  — «не ограничивать», журнал ведётся целиком;
- очистка по возрасту и по количеству идёт при записи, не чаще раза в 500
  записей; удаление — пачками по 1000 строк, каждая отдельным statement'ом,
  без долгой блокировки (бэклог 100 000 строк чистится за секунды);
- `megamemory stats --prune` выполняет очистку вручную и печатает, сколько
  удалила;
- журнал аудита провенанса (`provenance_audit_runs`) не трогается: у него
  свой ретеншн (200 прогонов на узел / 90 дней, план-3 §10).

### Перенос происхождения через merge (F3, тесты)

Перенос `created_via` реализован во всех шести путях merge, но тест покрывал
только `agent` + `accepted_at`. Новый тест прогоняет все три значения —
`agent`, `auto` и ребро из базы без колонок провенанса (эмулируется схемой
до v8) — через ОБА порядка слияния: `agent` остаётся `agent`, `auto` —
`auto`, отсутствующее становится `unknown`.

### Честный `metrics_truncated` (F4)

Метрики провенанса считали `metrics_truncated = budget.exhausted`: бюджет,
кончившийся ровно на последнем решении, поднимал флаг — формально верно,
практически ложная тревога. Теперь флаг поднимается только когда после
исчерпания бюджета остались НЕобработанные решения. Мёртвая ветка
`view === null → unknown++` удалена: `WHERE` уже гарантирует каждому решению
якорь, живое ребро или строку снимка; на её месте non-null assert с
инвариантом — будущее изменение `WHERE` уронит тест громко, а не потеряет
решения из счётчиков тихо.

## 2.1.0

Нумерация перешла на обычный semver: суффикс `-fork.N` больше не используется
(`2.0.0-fork.1` по semver — пререлиз, диапазоны вида `^2.0.0` его не
подхватывают, а счётчик `fork.N` был нужен только для серии правок поверх одной
базовой версии). У кого стоит `2.0.0-fork.1` — автообновление по диапазону не
приедет, нужна установка `@latest`.

В релиз входят оба блока ниже: снимок обоснования (схема v8) и закрытие дыр
подтверждения по ревью (схема v8→v9).

### Снимок обоснования: закрытие дыр подтверждения (план-4-fixes-6, схема v9)

Ревью Astra по заходу 5 (схема v8): P0 — нарушение инварианта «мутация не
подтверждает», P1 — тихая потеря сигнала, P2 — контракт и метрики.

- **F1 (P0)**: `create_concept` больше не подтверждает опоры из
  `input.edges` — снимок создаёт только `evidence`. Ребро из `edges`
  пишется, но пара остаётся `unknown` до явного `confirm_supports`: снимок
  по ребру закрепил бы саммари и статус цели, которых агент мог не читать.
- **F2 (P0)**: бюджет проверки ограничивает РАБОТУ, а не только вердикт.
  Опоры считаются до материализации (COUNT по индексу), читаются страницами
  в детерминированном порядке по id, и КАЖДАЯ опора любого состояния
  (подтверждённая, неподтверждённая, несовместимого формата, мёртвый якорь)
  проходит через `budget.consume`. Звезда 20 000 опор с
  `max_check_edges = 1` больше не сканируется целиком: `incomplete: true`,
  обработано не больше бюджета.
- **F3 (P0)**: `confirm_supports` принимает `expected_status_digest` наравне
  с остальными digest'ами. Выбран отказ (не частичная запись): без поля или
  с несовпадением — `version_conflict`; агент не подтверждает статус,
  который не видел.
- **F4 (P0)**: сверка ожиданий и запись — одна транзакция `BEGIN IMMEDIATE`;
  независимый writer больше не может вклиниться между проверкой и записью.
- **F5 (P0)**: merge переносит снимок по ИДЕНТИЧНОСТИ ребра (исходный
  rowid → конкретная выходная строка, маппинг строится при переносе рёбер),
  а не по концам. Ребро, не пережившее merge, получает ключ с префиксом
  `dead:` — численно не совпадает ни с одним rowid, подтверждение не может
  «уехать» на новую связь с теми же концами. Из проверки убран fallback-якорь
  «последняя строка опоры»: новая пара после `confirm → unlink → link`
  остаётся непроверенной.
- **F6 (P0)**: решение, у которого сняли последнюю опору, попадает в
  `weak_links` как `support_changed`/`removed` — раньше ветка
  `supports.length === 0` молча пропускала непустой снимок.
- **F7 (P1)**: пустое подтверждение (`items: []`) НЕ стирает строки снимка —
  помечает их `superseded_at` (схема v8→v9, колонка аддитивна). «Подтверждена
  и снята» отличима от «опор никогда не было»: признак `had_supports` в
  `support_check` и счётчик `decisions_with_superseded_supports` в метриках.
  Повторное подтверждение той же пары снимает пометку.
- **F8 (P1)**: `decisions_by_check_state` считается по всем решениям со
  снимком или якорем формулировки, а не только с живыми рёбрами; решения без
  живых опор видны в отдельном счётчике `no_live_supports`.
- **F9 (P1)**: `created_via` и `accepted_at` переносятся при merge; источники
  без этих колонок честно дают `unknown`.
- **F10 (P2)**: перенос `claim_digest` узла через merge задокументирован как
  осознанный и проверен тестом: переносится СТАРЫЙ digest, а не текущая
  формулировка (расхождение `claim_changed` сохраняется).
- **F11 (P2)**: оборванная бюджетом проверка внутреннего узла видна:
  счётчик `inner_nodes_incomplete` в выдаче `provenance_trace` и деградация
  `completeness` до `truncated`.
- **F12 (P2)**: контракт «чтение не пишет» зафиксирован в описаниях
  инструментов: `provenance_trace` и `get_concept` не пишут вообще;
  `provenance_audit` пишет только журнал прогона в `provenance_audit_runs`.

### Снимок обоснования: support_baselines (план 4 v8, схема v8)

- **`confirm_supports`** — отдельный вызов подтверждения опор: агент передаёт
  digest'ы прочитанных формулировок (`expected_claim_digest` решения +
  per-опорные `expected_claim_digest`/`expected_edge_digest`); любое
  расхождение с текущим состоянием — отказ `version_conflict`, ничего не
  записывается. Пустой `items` = подтверждение «опор нет» — валидное
  состояние, отличное от «не проверялось».
- **`support_check`** в `provenance_trace` (корень — всегда, внутренние узлы
  при `changed`) и на карточке `get_concept`: `unchanged` / `changed`
  (причины per опоры: `summary` | `status` | `rationale` | `removed`) /
  `unknown` / `incomplete` + `baseline_at` и `claim_changed`. `unknown` и
  `incomplete` чистотой не считаются — решение без снимка не показывается как
  проверенное.
- **Ни одна мутация не подтверждает**: link/update_concept/remove/merge/
  consolidate не пишут и не обновляют снимок. Единственное исключение —
  `create_concept` с `evidence` подтверждает версии, переданные в том же
  вызове (автовывод — нет). Чтения ничего не пишут.
- **Схема v8** (`user_version` 7→8, аддитивно): таблица `support_baselines`
  (строка на подтверждённую пару «решение — опора», БЕЗ каскадов — строка
  переживает удаление ребра и опоры, сигнал `removed` сохраняется),
  `nodes.claim_digest`/`claim_digest_at` (пишутся только подтверждением),
  `edges.created_via` (`agent`/`auto`/`unknown`, назначается серверным путём
  записи, от вызывающего не принимается; импорт и до-миграционные строки —
  честный `unknown`) и `edges.accepted_at` (явное принятие авто-ребра,
  `created_via` не переписывает).
- **Digest'ы**: `sha256("v1\n" + payload)`; payload саммари — только обрезание
  краёв и CRLF→LF, без внутренней нормализации («a  b» ≠ «a b»); у
  жизненного/эпистемического статуса опоры — свой `status_digest`, поэтому
  причины `summary` и `status` различимы по отдельности.
- **Бюджеты проверки**: `max_check_edges` (по умолчанию 5000) и
  `max_check_bytes` (по умолчанию 2 МБ) на вызов; при исчерпании —
  `incomplete`, вердикт `unchanged` не выдаётся. Списки id в выдаче
  ограничены (50 + честный итог).
- **weak_links**: новые записи `support_changed` и `support_unreviewed`;
  порядок приоритета — refuted → abandoned → cycle → support_changed →
  support_unreviewed → missing_support → no_support → ungrounded_support →
  no_rationale; маркер усечения несёт счётчики причин по всем порождённым
  записям.
- **Merge/импорт**: снимки переносятся вместе с решением, remap id и edge_key
  согласован, содержимое снимка не заменяется текущим; `confirmed_by`
  переписывается в `import`. renameNodeId (repair-ids, resolve_conflict)
  переносит ключи снимка; FK при переименовании переведены на
  `defer_foreign_keys` — rename узла с входящими рёбрами внутри внешней
  транзакции больше не падает.
- **Метрики** (CLI `megamemory stats`, секция Provenance): рёбра по
  происхождению (`created_via`), явно принятые (`accepted_at`), решения с
  живой опорой, решения по состоянию снимка — четыре разных числа, ни одно
  не подменяет другое.

## Fork (2.0.0-fork.1)

Мажор: схема v7, обязательные рационалы у опор, изменение поведения merge и
новые отклонения записей — агенты, работающие по старым правилам, увидят
отказы там, где раньше проходило молча.

### Провенанс: трассировка и аудит

- **`provenance_trace` / `provenance_audit`** — обход по `informed_by` в одну
  сторону: `ancestry` («на чём стоит этот вывод») и `impact` («кто на него
  опирается»).
- Честный контракт полноты: `total_within_depth` считает узлы в пределах
  глубины, причина неполноты — `truncated_by: depth | nodes | scan | null`;
  `in_paths` — число путей в показанном подграфе (путь через неразрешённый
  цикл даёт `null`, число не выдумывается; при потолке — `in_paths_capped`).
- Бюджет сканирования `max_scan_nodes` (по умолчанию 5000) ограничивает и
  выдачу, и работу: при срабатывании `truncated_by = "scan"` и
  `total_exact: false`; тот же бюджет проверяет опоры решений
  (`support_check_truncated` с `checked`/`total`).
- Слабые звенья идут первыми: refuted/abandoned → цикловые компоненты → рёбра
  без рационала → решения без опор (`no_support`), с отсутствующими
  (`missing_support`) или только `ungrounded`-опорами — с числовыми `count` и
  `sample` (первые ≤ 5 id). Весь блок `weak_links` — не больше 8 КБ, при
  усечении маркер `weak_links_truncated` (`shown`/`total`), `note` не длиннее
  300 символов.
- Обход cycle-safe по SCC-конденсации: цикл, принесённый merge, не подвешивает
  обход и новые записи; компонента закрыта для записей только входящих рёбер
  (`needs_merge`), после merge активных рёбер на надгробные узлы и петель не
  остаётся.

### Опоры: `evidence` и автовывод

- **Шорткат `evidence` в `create_concept`:** опоры объявляются в том же
  вызове — `{ref | node, why}`; файл без цитирующего узла получает узел-факт.
  Счётчик в ответе считает уникальные опоры.
- **Автовывод опор из `why` + `file_refs`** (`provenance.auto_ground`) — по
  умолчанию **выключен**: выведенные сервером опоры не выдаются за объявленные
  агентом.
- **Строгий режим `provenance.require_support`** (по умолчанию выключен):
  `decision` без единой опоры (evidence, ребро `informed_by` или автовывод)
  отклоняется с текстом «передай evidence в том же вызове». Флаг читается на
  каждом вызове без рестарта; переопределение окружением
  `MEGAMEMORY_PROVENANCE_REQUIRE_SUPPORT` / `MEGAMEMORY_REQUIRE_SUPPORT`.
  Другие типы узлов, `link` и чтение не затронуты.

### Сигнал «инструкции устарели»

- `install` ставит штамп `<!-- megamemory:instructions vX.Y.Z -->` в блок
  `AGENTS.md`/`CLAUDE.md` и в каждый сгенерированный `commands/*.md`; повторный
  `install` заменяет содержимое между маркерами и обновляет штамп.
- `list_roots` и `understand` возвращают `instructions_stale`,
  `instructions_version`, `server_version`: штамп сверяется с версией сервера
  на каждом вызове. Файла инструкций нет — `stale: false`, версия `null`.
  Агент stderr не видит — сигнал едет в ответе, который он и так читает.

### Гигиена удаления

- Удаление узла, на который опираются другие, отклоняется с подсказкой,
  называющей зависимые узлы; `force` переопределяет. Удаление — надгробие:
  история сохраняется, живые ответы его не видят.

### Поведение merge

- **Надгробие ребра побеждает живую копию** (вышло в 1.9.0-fork.1, включено в
  перечень, т.к. меняет поведение merge): снятая в одной базе связь не
  воскресает от того, что вторая ветка о ней не знает. Вернуть связь можно
  только явным `link`.

### Прочее

- Тест-гигиена: тесты установки больше не пишут в реальный профиль
  пользователя на Windows (`os.homedir()` игнорирует `$HOME`); все пути
  установки учитывают `$HOME`.

## Fork (1.9.0-fork.1)

### Слияние: надгробие ребра побеждает (план-3-fixes-2, F20)

- Если в одной базе ребро снято (надгробие), а в другой живо, merge больше
  не бросает монету: побеждает **надгробие** — снятая связь не воскресает
  от того, что вторая ветка о ней не знает. Вернуть связь можно только
  явным `link`. Ключ дедупликации рёбер теперь JSON-массив — пары id,
  содержащие `|`, больше не коллидируют (F11).
- **`provenance.auto_ground` по умолчанию `false`** (F19): опоры, выведенные
  сервером из `why` + `file_refs`, больше не выдаются за объявленные
  агентом — доля «решений с опорой» меряет работу агента, а не сервера.
  Включается явно в `megamemory.config.json` рядом с базой; выведенные
  опоры по-прежнему помечаются в ответе («Добавил опор по file_refs»).

### Провенанс: связь `informed_by` (план 4, схема v7)

- **Новая семантика `informed_by`** — «from материально опирается на to»
  (решение/вывод → доказательство, допущение, прошлый результат). Слой
  отдельный: `supersedes`/`contradicts` в проверке циклов не участвуют и
  обход `informed_by` не тянет их за собой; `parent_id` тоже.
- **Рационал обязателен и непуст:** в `description` — что именно в узле-to
  поддерживает from. Пустой — отказ («рационал обязателен: что именно в
  узле-to поддерживает from»). Формулировка продублирована в описаниях
  `link` и `create_concept` — это то, что реально видит агент.
- **Строгий DAG.** Отвергается `u → u` и `u → v`, если `v` уже достигает
  `u` по активным `informed_by`. Обход cycle-safe (visited set, без
  рекурсии по графу) — цикл, принесённый merge, не подвешивает новые записи.
- **Проверка и запись — одна транзакция** (`BEGIN IMMEDIATE`): два
  параллельных батча не могут оба пройти по одному снапшоту и вместе
  закоммитить цикл. `create_concept` с массивом рёбер валидируется по
  объединённому графу; нарушение откатывает весь батч — полузаписей нет.
- **Оживление надгробия через тот же чек:** если `u→v` снято, а потом
  добавлено `v→u`, оживление `u→v` отвергается. Re-link — оживление
  существующей строки, на тройку `(from, to, relation)` ровно одна строка.
- **Оба конца живы:** активное ребро на надгробный узел — ошибка, а не
  тихий обрыв (в `link`, в батче `create_concept`).
- **Merge:** файл с живой однострочной петлёй `u→u` отвергается целиком,
  до любых записей; после merge нет активных `u == v` и нет активных рёбер
  на надгробные узлы (такие строки отбрасываются); надгробия переносятся
  как история.
- **Карточка узла** (`get_concept`): блоки `informed_by` (на что опирается)
  и `informed_by_incoming` (кто опирается) с рационалами.
- **Схема v7:** только составные индексы `idx_edges_relation_from` /
  `idx_edges_relation_to` — колонок не добавлено. `PRAGMA user_version` = 7;
  `meta.schema_version` (маркер автоконвертации легаси) не тронут.
  Миграция идемпотентна.
- Чего в этом релизе сознательно нет (следующие этапы после замера
  полезности): `provenance_trace`, `provenance_audit`, отказ при удалении
  опорного узла, принуждение «decision без опоры отклоняется».

## Fork (1.8.0-fork.1)

### Workflow: reasoning trails, role slots, task board (plan 2, schema v6)

- **Цепочки рассуждений (trails):** упорядоченный список узлов + обязательная
  авторская сводка «почему решили так». Отпечаток смысла участника —
  `sha1(summary + epistemic_status + sorted(outgoing informed_by с рационалами))`;
  `name`, `parent_id`, timestamps сознательно исключены (переименование и
  merge не протухают цепочки). При чтении сравниваются с текущим состоянием:
  расхождение → `stale` (можно перечитать и пересобрать), участник удалён
  физически → `broken` (восстанавливать нечего). Откат текста к исходному
  честно возвращает «свежая».
- Инструменты: `trail_save` (сводка обязательна), `trail_get` (по-членно
  state + reason), `trail_refresh` (переснимок после проверки; на broken —
  отказ), `trail_extend`. В карточке узла — блок «участвует в цепочках»
  со state.
- **Новая связь `informed_by`** — провенанс вывода («вывод опирается на факт»),
  входит в отпечаток цепочки.
- Удаление участника цепочки никогда не молчаливо: `remove_concept` помечает
  цепочки устаревшими и перечисляет их в ответе с причиной (аудит B5).
- **Слоты ролей:** у роли ровно один живой держатель. Взятие новым узлом
  пишет ребро `supersedes` старому (старый не отзывается — вчерашняя передача
  смены остаётся правдивым документом); повтор тем же узлом — no-op;
  `release` освобождает роль, узел не трогает; скоуп — проект.
  Гарантия единственности — от сериализованного upsert в одной транзакции.
  Инструменты: `slot_set`, `slot_get`, `slot_release`, `slot_list`.
- **Доска задач:** колонки `task_state` (`open`/`done`) и `due_at` на узлах —
  отдельная ось, не пересекается с жизненным циклом (`status`) и
  эпистемикой (`epistemic_status`). Сортировка по «гниению»:
  `rot = возраст_дней + (изолирован ? 45 : 0) + (просрочена ? 400 : 0)`
  (константы kaeru, не менять без причины). `done` снимает `due_at`.
  Инструменты: `task_add`, `task_done`, `board`.
- Стартовая сводка (`list_roots` compact): слоты идут первыми, затем
  верхушка доски (5 карточек по rot).
- Схема: `PRAGMA user_version` 5 → 6 (таблицы `trails`, `trail_members`,
  `slots`; колонки `nodes.task_state`, `nodes.due_at` с частичными
  индексами). Свежие базы получают колонки сразу в `CREATE TABLE` — паритет
  с мигрированными. Идемпотентна.
- Версия пакета: 1.8.0-fork.1.

## Fork (1.7.0-fork.1)

### Edge tombstones + epistemic status (plan 1, schema v5)

- **Багфикс:** soft-delete узла больше не удаляет его рёбра физически — они
  получают `removed_at` (надгробие) и восстанавливаются вместе с узлом.
  `deleteEdge` (unlink) тоже ставит надгробие вместо стирания истории связи.
- Повторный `link` той же пары после надгробия **оживляет** ту же строку
  (оживление вместо частичного индекса — история одна, дублей нет).
- Все чтения рёбер фильтруют надгробия; `getAllEdgesRaw` остаётся сырым
  (merge/бэкап). `getStats` отдаёт `edges_removed` отдельно. Merge переносит
  `removed_at` и не оживляет надгробия.
- Схема: `PRAGMA user_version` 4 → 5 (`edges.removed_at`,
  `nodes.epistemic_status`, `nodes.status_scope`, `status_history.field`).
  Свежие базы получают все колонки сразу в `CREATE TABLE` — паритет с
  мигрированными. `meta.schema_version` не тронут (это другой штамп).
- **Эпистемическая ось** узлов: `open / validated / refuted / abandoned`
  отдельно от жизненного цикла `active / superseded / deprecated`.
  `validated` требует `status_scope` (JSON с обязательным `artifact` —
  id прогона теста/замера). Переходы валидируются только на границе
  MCP-инструмента (`update_concept`: `epistemic_status` + `epistemic_reason`
  обязательны вместе); внутренние вызовы (soft-delete, merge) идут мимо.
- `refuted` узлы **всегда** видны в `understand` — отдельным блоком `refuted`
  с причиной, мимо фильтра `include_inactive` (антизнание не прячется).
- `create_concept`: опциональные `epistemic_status` (по умолчанию `open`) и
  `status_scope`.
- `doctor`: новая проверка `user_version` против `SCHEMA_VERSION`; счётчик
  надгробий (+ пометка «между живыми узлами»); рассинхрон «живое ребро у
  удалённого узла»; распределение обеих осей статуса; `validated` без
  `status_scope.artifact`; эпистемические переходы без `reason`.
- Версия пакета: 1.7.0-fork.1.
## Fork (1.6.3-fork.4)

- Explorer больше не ходит в CDN: d3 7.9.0 вендорится в `web/vendor/` и раздаётся
  локально через `/vendor/*` (защита от path traversal). Источник настраивается
  env-переменной `MEGAMEMORY_D3_URL` (любой абсолютный URL, по умолчанию — локальный файл).

## Fork (1.6.3-fork.2)

### Explorer UI (U1-U6)

- per-kind node filter with persistence and a visible/total counter
- markdown export from the explorer: bundle JSON and per-node .md downloads
- Health chip and /api/health: vectors, FTS sync, digests, empty ids, orphans, memory
- digest cards reveal source concepts, staleness badge, focus toggle
- status lifecycle history: status_history table (schema v3), timeline status mode, node history
- search budget line shows saved tokens vs full mode
- docs: FORK.md in english, russian version alongside (docs/FORK.ru.md)
- package metadata: repository/homepage/bugs point at the fork; published as @bloodyeagle/megamemory

## Fork (1.6.3-fork.1)

### Behaviour changes (Б11)

- `understand` по умолчанию отвечает в **compact**-режиме: без `why`, summary обрезан до
  240 символов, дети/рёбра — только у первых трёх узлов, выдача ограничена `max_tokens`.
  Это сознательный разрыв формата ответа ради экономии токенов; прежний формат —
  `mode: "full"`. Список вызовов инструментов не менялся.
- `makeId` (v1.1): `a/b` теперь даёт `a-b` (а не `ab`); катакана с дакутэном и хангыль
  сохраняются точно (А1); суффикс коллизий — 8 hex.
- `estimateTokens` (v1.1) считает UTF-8-байты — оценки выросли для не-латиницы (А6).
- `repair-ids` (v1.1) переименовывает и потомков переименованных узлов (каскад), старые id
  разрешаются через таблицу `aliases` (Б12).
- `reembed` (v1.1) при смене модели обнуляет старые векторы и заполняет
  `WHERE embedding IS NULL` (М6).

Fork of upstream v1.6.2 — multilingual, token-economical, visible-in-UI.

- **T0 — Unicode ids**: `makeId` keeps letters of any script (Cyrillic, CJK, Arabic,
  Hebrew), strips diacritics, hash fallback for emoji/punct names, `-<hash4>` collision
  suffix; `megamemory repair-ids` fixes legacy empty/trailing-slash ids (backup first).
- **T0.5 — upstream migration**: additive-only schema upgrade (meta table, status columns,
  FTS index + sync triggers, usage table) with `migrate --dry-run/--apply`, `.bak-<ts>`
  backups (keep 3), automatic at MCP server start; upstream v1.6.2 keeps working with a
  migrated db (downgrade-safe).
- **T1 — multilingual embeddings**: default model `Xenova/multilingual-e5-small`
  (`MEGAMEMORY_EMBED_MODEL`), e5 `passage:`/`query:` prefixes, dimension no longer
  hardcoded, vector search disabled on model mismatch until `megamemory reembed`
  (resumable, batched).
- **T2 — hybrid search**: FTS5 + vector fused with RRF (`MEGAMEMORY_SEARCH=hybrid`),
  per-hit `via` badge in the explorer, optional trigram table for CJK
  (`MEGAMEMORY_FTS_TOKENIZER=trigram`), LIKE fallback for short CJK queries.
- **T3 — context budget**: `understand` defaults to compact mode bounded by
  `max_tokens` (1500) with `meta.returned/dropped/tokens_estimated`; summaries trimmed
  to 240 chars at word boundaries; budgeted `list_roots` overview.
- **T4 — fact freshness**: node `status` (active/superseded/deprecated), `supersedes`
  edges with automatic status flip, `contradicts` surfaced in `list_concepts` conflicts;
  status badges, muted outdated nodes and "show outdated" toggle in the explorer.
- **T5 — consolidation**: embedding-similarity duplicate finder
  (`megamemory consolidate`), merge into the older node with edge transfer; explorer tab.
- **T6 — digest nodes**: per-module compression of ≥5 children into one `digest` node
  (summary ≤800 chars, file_refs ≤10), 0.8 search weight, auto-built after the 5th child,
  `megamemory digest`.
- **T7 — markdown export**: one file per node with frontmatter and wiki-links,
  deterministic order, `megamemory export --md <dir> [--check]` (exit 1 on drift, CI-ready).
- **T8 — token accounting**: every `understand`/`list_roots`/`get_concept` answer is
  measured; 7-day aggregates in `megamemory stats`, `/api/stats` and a Tokens panel
  in the explorer.
- **T9 — doctor**: `megamemory doctor` health-check (schema, model, FTS, ids, vectors,
  orphans, digests) with exit code 1 for CI.

Migration from upstream v1.6.2: run `megamemory migrate --dry-run`, then `--apply`;
data-changing id repair happens with a backup. See `docs/FORK.md`.

## 1.0.0 — Initial Release

### Features

- **MCP server** with 6 tools: `understand`, `create_concept`, `update_concept`, `link`, `remove_concept`, `list_roots`
- **Semantic search** via in-process embeddings (all-MiniLM-L6-v2, 384 dimensions) — no external API calls
- **SQLite persistence** with soft-delete, schema migrations, and WAL mode
- **Web explorer** — browser-based graph visualization with Cytoscape.js at `megamemory serve`
- **CLI** with colored output, graceful error handling, and interactive port conflict resolution
- **`megamemory init`** — one-command setup for opencode (MCP config, AGENTS.md, skill plugin, bootstrap command)
- **Concept kinds**: feature, module, pattern, config, decision, component
- **Relationship types**: connects_to, depends_on, implements, calls, configured_by
- **Knowledge graph** designed for LLM agents — concepts in natural language, not code symbols
