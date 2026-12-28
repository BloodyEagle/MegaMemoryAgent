/**
 * План 47 §3.1 / S2: декларативный каталог схемы — единственный источник
 * описания таблиц, колонок, индексов, триггеров и FTS-таблиц.
 *
 * Зачем: сегодня DDL размазан по `db.ts` (migrate, SCHEMA14_LAZY_DDL),
 * `migrate-schema.ts` (ensureSchema, FTS) и `fts-triggers.ts`. Перенос в
 * каталог нужен не ради красоты: PostgreSQL (волна W4) обязан получить ту же
 * схему, а единый описатель — единственный способ не рассинхронизировать два
 * диалекта.
 *
 * Как читать каталог:
 * - `columns` — колонки, создаваемые вместе с таблицей, в порядке объявления
 *   (порядок важен: `PRAGMA table_info` и `SELECT *` его наблюдают);
 * - `appendedColumns` — колонки, добавленные позже через `ALTER TABLE`
 *   (схема 14 и v13 для `node_artifacts.repo_path`). SQLite-рендер обязан
 *   выпустить их отдельными `ALTER`, иначе текст в `sqlite_master` разойдётся
 *   с нынешним — а он часть контракта I1;
 * - `lazy` — таблица создаётся по требованию (`SCHEMA14_LAZY_DDL`), а не
 *  миграцией;
 * - `since` — версия схемы, в которой объект появился.
 *
 * Волна W1 каталог только объявляет и проверяет эквивалентность рендера
 * (тест `storage-schema-catalog.test.ts`); боевой DDL продолжает жить в
 * `db.ts`/`migrate-schema.ts` до W2 (S3). Так рефакторинг идёт шагами, а не
 * одной правкой на 4400 строк.
 */

/** Колонка таблицы. `type` — SQL-тип без модификаторов. */
export interface ColumnDef {
  name: string;
  type: string;
  notNull?: boolean;
  /** SQL-выражение дефолта как есть: `(datetime('now'))`, `'active'`, `0`, `NULL`. */
  defaultSql?: string;
  /** Инлайн-первичный ключ колонки (`id TEXT PRIMARY KEY`). */
  primaryKey?: boolean;
  /** Только для `INTEGER PRIMARY KEY AUTOINCREMENT`. */
  autoincrement?: boolean;
  /** Инлайн-ссылка (`trail_id TEXT NOT NULL REFERENCES trails(id) ON DELETE CASCADE`). */
  references?: ColumnReference;
}

export interface ColumnReference {
  table: string;
  columns: string[];
  onDelete?: "CASCADE" | "SET NULL" | "RESTRICT" | "NO ACTION";
}

/** Табличное FK-ограничение (рендерится после колонок). */
export interface ForeignKeyDef {
  columns: string[];
  refTable: string;
  refColumns: string[];
  onDelete?: "CASCADE" | "SET NULL" | "RESTRICT" | "NO ACTION";
}

export interface TableDef {
  name: string;
  columns: ColumnDef[];
  /** Составной PK табличным ограничением (`PRIMARY KEY (a, b)`). */
  primaryKey?: string[];
  foreignKeys?: ForeignKeyDef[];
  /**
   * Колонки, добавленные `ALTER TABLE` после создания. SQLite-рендер выпускает
   * их отдельными шагами — так `sqlite_master` совпадает с нынешним побайтово
   * (с точностью до нормализации).
   */
  appendedColumns?: ColumnDef[];
  /** Создаётся по требованию, не миграцией (`SCHEMA14_LAZY_DDL`). */
  lazy?: boolean;
  /** Версия схемы, в которой таблица появилась. */
  since: number;
  doc?: string;
}

export interface IndexDef {
  name: string;
  table: string;
  columns: string[];
  unique?: boolean;
  /** Частичный индекс: `WHERE <where>`. */
  where?: string;
  since: number;
}

export interface TriggerDef {
  name: string;
  table: string;
  event: "INSERT" | "DELETE" | "UPDATE";
  /** Тело после `BEGIN` … `END` (без обрамляющих слов). */
  body: string;
  /** Относится к trigram-таблице `nodes_fts_tri`. */
  trigram?: boolean;
}

/** FTS5-таблица: виртуальная, со своими аргументами и триггерами. */
export interface VirtualTableDef {
  name: string;
  module: "fts5";
  /** Аргументы `USING fts5(...)`: колонки, content, tokenize. */
  args: string[];
  trigram?: boolean;
  since: number;
}

const now = "(datetime('now'))";

// ---- Таблицы ----

const NODES: TableDef = {
  name: "nodes",
  since: 1,
  doc: "Узлы графа. Все форк-колонки объявлены здесь же: свежая и мигрированная база обязаны совпадать по составу и порядку колонок.",
  columns: [
    { name: "id", type: "TEXT", primaryKey: true },
    { name: "name", type: "TEXT", notNull: true },
    { name: "kind", type: "TEXT", notNull: true },
    { name: "summary", type: "TEXT", notNull: true },
    { name: "why", type: "TEXT" },
    { name: "file_refs", type: "TEXT" },
    { name: "parent_id", type: "TEXT" },
    { name: "created_by_task", type: "TEXT" },
    { name: "created_at", type: "TEXT", defaultSql: now },
    { name: "updated_at", type: "TEXT", defaultSql: now },
    { name: "removed_at", type: "TEXT" },
    { name: "removed_reason", type: "TEXT" },
    { name: "embedding", type: "BLOB" },
    { name: "merge_group", type: "TEXT" },
    { name: "needs_merge", type: "INTEGER", defaultSql: "0" },
    { name: "source_branch", type: "TEXT" },
    { name: "merge_timestamp", type: "TEXT" },
    { name: "status", type: "TEXT", notNull: true, defaultSql: "'active'" },
    { name: "valid_from", type: "TEXT" },
    { name: "valid_until", type: "TEXT" },
    { name: "name_norm", type: "TEXT", notNull: true, defaultSql: "''" },
    { name: "epistemic_status", type: "TEXT" },
    { name: "status_scope", type: "TEXT" },
    { name: "task_state", type: "TEXT" },
    { name: "due_at", type: "TEXT" },
    { name: "claim_digest", type: "TEXT" },
    { name: "claim_digest_at", type: "TEXT" },
    { name: "created_via", type: "TEXT" },
  ],
  foreignKeys: [
    { columns: ["parent_id"], refTable: "nodes", refColumns: ["id"], onDelete: "SET NULL" },
  ],
  appendedColumns: [
    { name: "validation_claim_digest", type: "TEXT" },
    { name: "validation_scope_digest", type: "TEXT" },
    { name: "embedding_generation", type: "INTEGER" },
  ],
};

const EDGES: TableDef = {
  name: "edges",
  since: 1,
  doc: "Рёбра. `created_via` и `accepted_at` — кто и когда подтвердил авто-вывод; NOT NULL DEFAULT 'unknown' честно помечает импорт.",
  columns: [
    { name: "id", type: "INTEGER", primaryKey: true, autoincrement: true },
    { name: "from_id", type: "TEXT", notNull: true },
    { name: "to_id", type: "TEXT", notNull: true },
    { name: "relation", type: "TEXT", notNull: true },
    { name: "description", type: "TEXT" },
    { name: "created_at", type: "TEXT", defaultSql: now },
    { name: "merge_group", type: "TEXT" },
    { name: "needs_merge", type: "INTEGER", defaultSql: "0" },
    { name: "source_branch", type: "TEXT" },
    { name: "merge_timestamp", type: "TEXT" },
    { name: "removed_at", type: "TEXT", defaultSql: "NULL" },
    { name: "created_via", type: "TEXT", notNull: true, defaultSql: "'unknown'" },
    { name: "accepted_at", type: "TEXT" },
  ],
  foreignKeys: [
    { columns: ["from_id"], refTable: "nodes", refColumns: ["id"], onDelete: "CASCADE" },
    { columns: ["to_id"], refTable: "nodes", refColumns: ["id"], onDelete: "CASCADE" },
  ],
};

const TIMELINE: TableDef = {
  name: "timeline",
  since: 3,
  doc: "Журнал вызовов инструментов. Телеметрия, не знание: в sync-обмен не входит.",
  columns: [
    { name: "seq", type: "INTEGER", primaryKey: true, autoincrement: true },
    { name: "timestamp", type: "TEXT", defaultSql: now },
    { name: "tool", type: "TEXT", notNull: true },
    { name: "params", type: "TEXT", notNull: true },
    { name: "result_summary", type: "TEXT", notNull: true },
    { name: "is_write", type: "INTEGER", notNull: true },
    { name: "is_error", type: "INTEGER", notNull: true },
    { name: "affected_ids", type: "TEXT", notNull: true },
  ],
};

const TRAILS: TableDef = {
  name: "trails",
  since: 6,
  doc: "Цепочки рассуждений: состав и отпечатки участников, по которым читается свежесть.",
  columns: [
    { name: "id", type: "TEXT", primaryKey: true },
    { name: "name", type: "TEXT", notNull: true },
    { name: "summary", type: "TEXT", notNull: true },
    { name: "stale", type: "INTEGER", notNull: true, defaultSql: "0" },
    { name: "created_at", type: "TEXT", notNull: true, defaultSql: now },
    { name: "updated_at", type: "TEXT" },
  ],
};

const TRAIL_MEMBERS: TableDef = {
  name: "trail_members",
  since: 6,
  columns: [
    {
      name: "trail_id",
      type: "TEXT",
      notNull: true,
      references: { table: "trails", columns: ["id"], onDelete: "CASCADE" },
    },
    { name: "position", type: "INTEGER", notNull: true },
    { name: "node_id", type: "TEXT", notNull: true },
    { name: "fingerprint", type: "TEXT", notNull: true },
  ],
  primaryKey: ["trail_id", "position"],
};

const SLOTS: TableDef = {
  name: "slots",
  since: 6,
  doc: "Роли проекта (handoff/entrypoint/…). Ключ — пара (project, role).",
  columns: [
    { name: "project", type: "TEXT", notNull: true, defaultSql: "''" },
    { name: "role", type: "TEXT", notNull: true },
    { name: "node_id", type: "TEXT", notNull: true },
    { name: "updated_at", type: "TEXT", notNull: true, defaultSql: now },
  ],
  primaryKey: ["project", "role"],
};

const SUPPORT_BASELINES: TableDef = {
  name: "support_baselines",
  since: 8,
  doc: "Снимок обоснования решения: по строке на подтверждённую пару «решение — опора». Без FK и каскадов намеренно: удаление узла не должно стирать историю подтверждения.",
  columns: [
    { name: "decision_id", type: "TEXT", notNull: true },
    { name: "support_id", type: "TEXT", notNull: true },
    { name: "edge_key", type: "TEXT", notNull: true },
    { name: "claim_digest", type: "TEXT", notNull: true },
    { name: "status_digest", type: "TEXT", notNull: true },
    { name: "edge_digest", type: "TEXT", notNull: true },
    { name: "format_version", type: "INTEGER", notNull: true },
    { name: "confirmed_at", type: "TEXT", notNull: true },
    { name: "confirmed_by", type: "TEXT", notNull: true },
    { name: "superseded_at", type: "TEXT" },
    { name: "artifacts_digest", type: "TEXT" },
  ],
  primaryKey: ["decision_id", "support_id", "edge_key"],
  appendedColumns: [{ name: "decision_claim_digest", type: "TEXT" }],
};

const SUPPORT_REVISIONS: TableDef = {
  name: "support_revisions",
  since: 11,
  doc: "Журнал версий подтверждённых опор: какая формулировка подтверждалась и когда.",
  columns: [
    { name: "id", type: "INTEGER", primaryKey: true },
    { name: "decision_id", type: "TEXT", notNull: true },
    { name: "support_id", type: "TEXT", notNull: true },
    { name: "edge_key", type: "TEXT", notNull: true },
    { name: "claim_digest", type: "TEXT", notNull: true },
    { name: "status_digest", type: "TEXT", notNull: true },
    { name: "edge_digest", type: "TEXT", notNull: true },
    { name: "format_version", type: "INTEGER", notNull: true },
    { name: "confirmed_at", type: "TEXT", notNull: true },
    { name: "recorded_at", type: "TEXT", notNull: true },
    { name: "source", type: "TEXT", notNull: true },
    { name: "reason", type: "TEXT" },
  ],
  appendedColumns: [
    { name: "artifacts_digest", type: "TEXT" },
    { name: "decision_claim_digest", type: "TEXT" },
    { name: "confirmed_by", type: "TEXT" },
    { name: "superseded_at", type: "TEXT" },
  ],
};

const NODE_ARTIFACTS: TableDef = {
  name: "node_artifacts",
  since: 11,
  doc: "Наблюдения внешних артефактов узла (файлы, git-blob'ы). `repo_path` добавлен в v13: где именно резолвился git:-ref.",
  columns: [
    { name: "node_id", type: "TEXT", notNull: true },
    { name: "kind", type: "TEXT", notNull: true },
    { name: "ref", type: "TEXT", notNull: true },
    { name: "digest", type: "TEXT" },
    { name: "prev_digest", type: "TEXT" },
    { name: "size_bytes", type: "INTEGER" },
    { name: "checked_at", type: "TEXT", notNull: true },
    { name: "changed_at", type: "TEXT" },
    { name: "checked_by", type: "TEXT", notNull: true },
  ],
  primaryKey: ["node_id", "kind", "ref"],
  appendedColumns: [{ name: "repo_path", type: "TEXT" }],
};

const META: TableDef = {
  name: "meta",
  since: 1,
  lazy: true,
  doc: "Ключ-значение: маркер конверсии, поколение векторов, модель эмбеддингов. Версия схемы здесь НЕ живёт — её несёт user_version.",
  columns: [
    { name: "key", type: "TEXT", primaryKey: true },
    { name: "value", type: "TEXT", notNull: true },
  ],
};

const STATUS_HISTORY: TableDef = {
  name: "status_history",
  since: 5,
  lazy: true,
  doc: "История переходов осей статуса (field отделяет lifecycle от эпистемической).",
  columns: [
    { name: "id", type: "INTEGER", primaryKey: true, autoincrement: true },
    { name: "node_id", type: "TEXT", notNull: true },
    { name: "from_status", type: "TEXT" },
    { name: "to_status", type: "TEXT", notNull: true },
    { name: "reason", type: "TEXT" },
    { name: "field", type: "TEXT", notNull: true, defaultSql: "'status'" },
    { name: "at", type: "TEXT", notNull: true, defaultSql: now },
    { name: "claim_digest", type: "TEXT" },
    { name: "scope_digest", type: "TEXT" },
    { name: "status_scope", type: "TEXT" },
  ],
};

const ALIASES: TableDef = {
  name: "aliases",
  since: 5,
  lazy: true,
  doc: "Старые id остаются разрешимыми после repair-ids (до 8 переходов).",
  columns: [
    { name: "old_id", type: "TEXT", primaryKey: true },
    { name: "new_id", type: "TEXT", notNull: true },
    { name: "renamed_at", type: "TEXT", notNull: true, defaultSql: now },
  ],
};

const USAGE: TableDef = {
  name: "usage",
  since: 5,
  lazy: true,
  doc: "Учёт токенов по вызовам. `estimated_full_tokens` добавлен позже (В15) — рендер обязан выпустить его ALTER'ом.",
  columns: [
    { name: "id", type: "INTEGER", primaryKey: true, autoincrement: true },
    { name: "at", type: "TEXT", defaultSql: now },
    { name: "tool", type: "TEXT", notNull: true },
    { name: "query", type: "TEXT" },
    { name: "nodes", type: "INTEGER", notNull: true },
    { name: "returned_chars", type: "INTEGER", notNull: true },
    { name: "returned_tokens", type: "INTEGER", notNull: true },
  ],
  appendedColumns: [
    { name: "estimated_full_tokens", type: "INTEGER", notNull: true, defaultSql: "0" },
  ],
};

const PROVENANCE_AUDIT_RUNS: TableDef = {
  name: "provenance_audit_runs",
  since: 5,
  lazy: true,
  doc: "Журнал прогонов provenance_audit: последние 200 на корень, не старше 90 дней.",
  columns: [
    { name: "id", type: "INTEGER", primaryKey: true, autoincrement: true },
    { name: "root_id", type: "TEXT", notNull: true },
    { name: "direction", type: "TEXT", notNull: true },
    { name: "params", type: "TEXT" },
    { name: "result", type: "TEXT" },
    { name: "created_at", type: "TEXT", notNull: true, defaultSql: now },
  ],
};

const DIGEST_SOURCES: TableDef = {
  name: "digest_sources",
  since: 5,
  lazy: true,
  columns: [
    { name: "digest_id", type: "TEXT", primaryKey: true },
    { name: "sources", type: "TEXT", notNull: true },
    { name: "format_version", type: "INTEGER", notNull: true, defaultSql: "1" },
  ],
};

const MERGE_CONFLICTS: TableDef = {
  name: "merge_conflicts",
  since: 5,
  lazy: true,
  columns: [
    { name: "id", type: "INTEGER", primaryKey: true, autoincrement: true },
    { name: "merge_group", type: "TEXT", notNull: true },
    { name: "object_kind", type: "TEXT", notNull: true },
    { name: "object_key", type: "TEXT", notNull: true },
    { name: "format_version", type: "INTEGER", notNull: true, defaultSql: "1" },
    { name: "left_payload", type: "TEXT", notNull: true },
    { name: "right_payload", type: "TEXT", notNull: true },
    { name: "mapping_json", type: "TEXT", notNull: true },
    { name: "state", type: "TEXT", notNull: true, defaultSql: "'unresolved'" },
    { name: "created_at", type: "TEXT", notNull: true, defaultSql: now },
    { name: "resolved_at", type: "TEXT" },
    { name: "resolution_json", type: "TEXT" },
  ],
};

export const SCHEMA_TABLES: readonly TableDef[] = [
  NODES,
  EDGES,
  TIMELINE,
  TRAILS,
  TRAIL_MEMBERS,
  SLOTS,
  SUPPORT_BASELINES,
  SUPPORT_REVISIONS,
  NODE_ARTIFACTS,
  META,
  STATUS_HISTORY,
  ALIASES,
  USAGE,
  PROVENANCE_AUDIT_RUNS,
  DIGEST_SOURCES,
  MERGE_CONFLICTS,
];

// ---- Индексы ----

export const SCHEMA_INDEXES: readonly IndexDef[] = [
  { name: "idx_nodes_parent", table: "nodes", columns: ["parent_id"], since: 1 },
  { name: "idx_nodes_kind", table: "nodes", columns: ["kind"], since: 1 },
  { name: "idx_nodes_removed", table: "nodes", columns: ["removed_at"], since: 1 },
  { name: "idx_nodes_merge_group", table: "nodes", columns: ["merge_group"], since: 2 },
  { name: "idx_nodes_needs_merge", table: "nodes", columns: ["needs_merge"], since: 2 },
  { name: "idx_nodes_status", table: "nodes", columns: ["status"], since: 1 },
  { name: "idx_nodes_name_norm", table: "nodes", columns: ["name_norm"], since: 1 },
  {
    name: "idx_nodes_task",
    table: "nodes",
    columns: ["task_state"],
    where: "task_state IS NOT NULL",
    since: 6,
  },
  { name: "idx_nodes_due", table: "nodes", columns: ["due_at"], where: "due_at IS NOT NULL", since: 6 },
  { name: "idx_edges_from", table: "edges", columns: ["from_id"], since: 1 },
  { name: "idx_edges_to", table: "edges", columns: ["to_id"], since: 1 },
  { name: "idx_edges_relation", table: "edges", columns: ["relation"], since: 1 },
  { name: "idx_edges_merge_group", table: "edges", columns: ["merge_group"], since: 2 },
  { name: "idx_edges_needs_merge", table: "edges", columns: ["needs_merge"], since: 2 },
  { name: "idx_edges_removed", table: "edges", columns: ["removed_at"], since: 5 },
  { name: "idx_edges_unique", table: "edges", columns: ["from_id", "to_id", "relation"], unique: true, since: 4 },
  { name: "idx_edges_relation_from", table: "edges", columns: ["relation", "from_id"], since: 7 },
  { name: "idx_edges_relation_to", table: "edges", columns: ["relation", "to_id"], since: 7 },
  { name: "idx_edges_created_via", table: "edges", columns: ["created_via"], since: 8 },
  {
    name: "idx_edges_live_from_to",
    table: "edges",
    columns: ["from_id", "relation", "removed_at", "to_id"],
    since: 10,
  },
  { name: "idx_timeline_timestamp", table: "timeline", columns: ["timestamp"], since: 3 },
  { name: "idx_timeline_tool", table: "timeline", columns: ["tool"], since: 3 },
  { name: "idx_timeline_is_write", table: "timeline", columns: ["is_write"], since: 3 },
  { name: "idx_timeline_is_error", table: "timeline", columns: ["is_error"], since: 3 },
  { name: "idx_baselines_decision", table: "support_baselines", columns: ["decision_id"], since: 8 },
  {
    name: "idx_support_revisions_pair",
    table: "support_revisions",
    columns: ["decision_id", "support_id", "recorded_at"],
    since: 11,
  },
  { name: "idx_status_history_node", table: "status_history", columns: ["node_id"], since: 5 },
  { name: "idx_audit_root", table: "provenance_audit_runs", columns: ["root_id", "created_at"], since: 5 },
  {
    name: "idx_merge_conflicts_group",
    table: "merge_conflicts",
    columns: ["merge_group", "state"],
    since: 5,
  },
];

// ---- FTS5 и синхронные триггеры ----

export const SCHEMA_VIRTUAL_TABLES: readonly VirtualTableDef[] = [
  {
    name: "nodes_fts",
    module: "fts5",
    since: 1,
    args: [
      "name",
      "summary",
      "why",
      "content='nodes'",
      "content_rowid='rowid'",
      'tokenize="unicode61 remove_diacritics 2"',
    ],
  },
  {
    name: "nodes_fts_tri",
    module: "fts5",
    since: 1,
    trigram: true,
    args: ["name", "summary", "why", "content='nodes'", "content_rowid='rowid'", 'tokenize="trigram"'],
  },
];

/**
 * Триггеры FTS — ровно те определения, что в `fts-triggers.ts`. Дублирование
 * осознанное на время W1: каталог не должен зависеть от легаси-модуля, а
 * расхождение ловит тест `storage-schema-catalog.test.ts` (сравнение с
 * `ftsTriggerDefinitions`). В W2 определения переедут сюда окончательно.
 */
export const SCHEMA_TRIGGERS: readonly TriggerDef[] = [
  {
    name: "nodes_ai",
    table: "nodes",
    event: "INSERT",
    body: "INSERT INTO nodes_fts(rowid,name,summary,why) VALUES(new.rowid,new.name,new.summary,new.why)",
  },
  {
    name: "nodes_ad",
    table: "nodes",
    event: "DELETE",
    body: "INSERT INTO nodes_fts(nodes_fts,rowid,name,summary,why) VALUES('delete',old.rowid,old.name,old.summary,old.why)",
  },
  {
    name: "nodes_au",
    table: "nodes",
    event: "UPDATE",
    body:
      "INSERT INTO nodes_fts(nodes_fts,rowid,name,summary,why) VALUES('delete',old.rowid,old.name,old.summary,old.why); " +
      "INSERT INTO nodes_fts(rowid,name,summary,why) VALUES(new.rowid,new.name,new.summary,new.why)",
  },
  {
    name: "nodes_tri_ai",
    table: "nodes",
    event: "INSERT",
    trigram: true,
    body: "INSERT INTO nodes_fts_tri(rowid,name,summary,why) VALUES(new.rowid,new.name,new.summary,new.why)",
  },
  {
    name: "nodes_tri_ad",
    table: "nodes",
    event: "DELETE",
    trigram: true,
    body:
      "INSERT INTO nodes_fts_tri(nodes_fts_tri,rowid,name,summary,why) VALUES('delete',old.rowid,old.name,old.summary,old.why)",
  },
  {
    name: "nodes_tri_au",
    table: "nodes",
    event: "UPDATE",
    trigram: true,
    body:
      "INSERT INTO nodes_fts_tri(nodes_fts_tri,rowid,name,summary,why) VALUES('delete',old.rowid,old.name,old.summary,old.why); " +
      "INSERT INTO nodes_fts_tri(rowid,name,summary,why) VALUES(new.rowid,new.name,new.summary,new.why)",
  },
];

/** Имена всех таблиц каталога — для проверок «таблица известна» без SQL. */
export const SCHEMA_TABLE_NAMES: ReadonlySet<string> = new Set(
  SCHEMA_TABLES.map((table) => table.name)
);

/** Таблица по имени; `undefined` — имя не из каталога (не интерполировать в SQL). */
export function schemaTable(name: string): TableDef | undefined {
  return SCHEMA_TABLES.find((table) => table.name === name);
}

/**
 * Шаблон `nodes_vec` (libsql-вектор). Размерность известна только во время
 * выполнения, поэтому это функция, а не статическая декларация.
 */
export function nodesVecDdl(dim: number): string {
  if (!Number.isSafeInteger(dim) || dim <= 0) {
    throw new Error(`nodes_vec: некорректная размерность ${dim}`);
  }
  return `CREATE TABLE nodes_vec (id TEXT PRIMARY KEY, embedding F32_BLOB(${dim}), generation INTEGER)`;
}
