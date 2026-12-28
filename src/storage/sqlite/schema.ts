/**
 * План 47 §3.1 / S2: рендер SQLite-DDL из декларативного каталога.
 *
 * Контракт (инвариант I1): свежая база, собранная этим рендером, обязана
 * совпадать с нынешней по нормализованному дампу `sqlite_master` — таблицы,
 * индексы, триггеры, колонки, типы, дефолты, `user_version`. Сравнение
 * нормализованное, а не побайтовое: SQLite хранит текст `CREATE`-утверждения
 * как его написали, поэтому перенос строк и комментарии не часть контракта.
 *
 * Колонки из `appendedColumns` рендерятся отдельными `ALTER TABLE` — именно
 * так их добавляет нынешняя миграция (v13/v14), и именно так они выглядят в
 * `sqlite_master`. Сворачивание их в `CREATE TABLE` дало бы ту же таблицу, но
 * другой текст.
 */

import {
  SCHEMA_INDEXES,
  SCHEMA_TABLES,
  SCHEMA_TRIGGERS,
  SCHEMA_VIRTUAL_TABLES,
  type ColumnDef,
  type IndexDef,
  type TableDef,
  type TriggerDef,
  type VirtualTableDef,
} from "../schema-catalog.js";
import type { SqlExecutor } from "../types.js";
import { quoteSqliteIdent } from "./dialect.js";

/**
 * Нормализация SQL для сравнения: комментарии и `IF NOT EXISTS` сняты,
 * кавычки вокруг простых идентификаторов убраны, пробелы свёрнуты и сняты
 * вокруг скобок и запятых, регистр приведён к нижнему.
 *
 * Почему именно так: SQLite хранит текст `CREATE` как его написали, а
 * контракт — структура. Кавычки вокруг идентификаторов (`"nodes"` и `nodes`)
 * и отступы внутри скобок — оформление; строковые литералы (`'active'`,
 * `content='nodes'`, `tokenize="unicode61 …"`) не трогаются, потому что
 * кавычить их не тем символом и внутри они есть пробелы.
 */
export function normalizeSql(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\bIF\s+NOT\s+EXISTS\b/gi, " ")
    .replace(/"([A-Za-z_][A-Za-z0-9_]*)"/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/\s*([(),])\s*/g, "$1")
    .trim()
    .replace(/;$/, "")
    .toLowerCase();
}

/** Колонка в теле `CREATE TABLE`. */
export function renderColumn(column: ColumnDef): string {
  const parts = [quoteSqliteIdent(column.name), column.type];
  if (column.primaryKey) {
    parts.push("PRIMARY KEY");
    if (column.autoincrement) parts.push("AUTOINCREMENT");
  }
  if (column.notNull) parts.push("NOT NULL");
  if (column.defaultSql !== undefined) parts.push("DEFAULT", column.defaultSql);
  if (column.references) {
    const ref = column.references;
    parts.push(
      `REFERENCES ${quoteSqliteIdent(ref.table)} (${ref.columns.map(quoteSqliteIdent).join(", ")})`
    );
    if (ref.onDelete) parts.push("ON DELETE", ref.onDelete);
  }
  return parts.join(" ");
}

/** `CREATE TABLE IF NOT EXISTS` по описанию таблицы (без `appendedColumns`). */
export function renderCreateTable(table: TableDef): string {
  const items = table.columns.map(renderColumn);
  if (table.primaryKey && table.primaryKey.length > 0) {
    items.push(`PRIMARY KEY (${table.primaryKey.map(quoteSqliteIdent).join(", ")})`);
  }
  for (const fk of table.foreignKeys ?? []) {
    const cols = fk.columns.map(quoteSqliteIdent).join(", ");
    const refs = fk.refColumns.map(quoteSqliteIdent).join(", ");
    const onDelete = fk.onDelete ? ` ON DELETE ${fk.onDelete}` : "";
    items.push(`FOREIGN KEY (${cols}) REFERENCES ${quoteSqliteIdent(fk.refTable)} (${refs})${onDelete}`);
  }
  return `CREATE TABLE IF NOT EXISTS ${quoteSqliteIdent(table.name)} (\n  ${items.join(",\n  ")}\n)`;
}

/**
 * `ALTER TABLE … ADD COLUMN` для одной отложенной колонки.
 *
 * Утверждение НЕ идемпотентно: вызывающий обязан проверить наличие колонки
 * (`tableColumns`), как это делает нынешняя миграция v13/v14 и
 * `applySqliteSchema` ниже.
 */
export function renderColumnUpgrade(tableName: string, column: ColumnDef): string {
  return `ALTER TABLE ${quoteSqliteIdent(tableName)} ADD COLUMN ${renderColumn(column)}`;
}

/** `CREATE [UNIQUE] INDEX IF NOT EXISTS`. */
export function renderIndex(index: IndexDef): string {
  const unique = index.unique ? "UNIQUE " : "";
  const where = index.where ? ` WHERE ${index.where}` : "";
  return (
    `CREATE ${unique}INDEX IF NOT EXISTS ${quoteSqliteIdent(index.name)} ` +
    `ON ${quoteSqliteIdent(index.table)} (${index.columns.map(quoteSqliteIdent).join(", ")})${where}`
  );
}

/** `CREATE TRIGGER … AFTER <EVENT> ON <table> BEGIN … END`. */
export function renderTrigger(trigger: TriggerDef): string {
  return (
    `CREATE TRIGGER ${quoteSqliteIdent(trigger.name)} AFTER ${trigger.event} ` +
    `ON ${quoteSqliteIdent(trigger.table)} BEGIN ${trigger.body}; END`
  );
}

/** `CREATE VIRTUAL TABLE … USING fts5(...)`. */
export function renderVirtualTable(table: VirtualTableDef): string {
  return (
    `CREATE VIRTUAL TABLE IF NOT EXISTS ${quoteSqliteIdent(table.name)} ` +
    `USING ${table.module}(${table.args.join(", ")})`
  );
}

export interface RenderSchemaOptions {
  /** Включить ленивые таблицы (`SCHEMA14_LAZY_DDL`) и их индексы. */
  lazy?: boolean;
  /** Включить trigram-таблицу `nodes_fts_tri` и её триггеры. */
  trigram?: boolean;
}

interface SchemaParts {
  tables: TableDef[];
  tablesDdl: string[];
  indexes: string[];
  virtualTables: string[];
  /** Триггеры отдельно: `CREATE TRIGGER` не умеет `IF NOT EXISTS`. */
  triggers: Array<{ name: string; sql: string }>;
}

/**
 * Состав схемы, разбитый по  kind'ам. Общий источник для чистого рендера
 * (`renderSqliteSchema`) и применения (`applySqliteSchema`), чтобы порядок и
 * набор утверждений не разъехались между тестом и работой.
 */
function schemaParts(options: RenderSchemaOptions): SchemaParts {
  const includeLazy = options.lazy === true;
  const includeTrigram = options.trigram === true;
  const tables = SCHEMA_TABLES.filter((table) => includeLazy || !table.lazy);
  const names = new Set(tables.map((table) => table.name));

  return {
    tables,
    tablesDdl: tables.map(renderCreateTable),
    indexes: SCHEMA_INDEXES.filter((index) => names.has(index.table)).map(renderIndex),
    virtualTables: SCHEMA_VIRTUAL_TABLES.filter(
      (virtual) => includeTrigram || !virtual.trigram
    ).map(renderVirtualTable),
    triggers: SCHEMA_TRIGGERS.filter(
      (trigger) => (includeTrigram || !trigger.trigram) && names.has(trigger.table)
    ).map((trigger) => ({ name: trigger.name, sql: renderTrigger(trigger) })),
  };
}

/**
 * Плоский упорядоченный список утверждений схемы v14 (без `ALTER`).
 *
 * Порядок: таблицы → индексы → FTS-таблицы → триггеры. Отложенные колонки
 * (`appendedColumns`) сюда не входят: `ALTER TABLE ADD COLUMN` не идемпотентен,
 * поэтому их выпускает `applySqliteSchema` после проверки наличия.
 */
export function renderSqliteSchema(options: RenderSchemaOptions = {}): string[] {
  const parts = schemaParts(options);
  return [
    ...parts.tablesDdl,
    ...parts.indexes,
    ...parts.virtualTables,
    ...parts.triggers.map((trigger) => trigger.sql),
  ];
}

/**
 * Применить рендер к открытому исполнителю.
 *
 * Идемпотентно, и это не удобство, а требование волны W2: `KnowledgeDB` будет
 * открывать базу уже существующей схемы. Значит:
 * - `CREATE TABLE/INDEX/VIRTUAL TABLE` идут с `IF NOT EXISTS`;
 * - `ALTER TABLE ADD COLUMN` — только для отсутствующей колонки (иначе
 *   «duplicate column name»);
 * - `CREATE TRIGGER` не умеет `IF NOT EXISTS`, поэтому наличие триггера
 *   проверяется по `sqlite_master`.
 */
export async function applySqliteSchema(
  exec: SqlExecutor,
  options: RenderSchemaOptions = {}
): Promise<void> {
  const parts = schemaParts(options);

  for (const statement of parts.tablesDdl) await exec.exec(statement);

  for (const table of parts.tables) {
    if (!table.appendedColumns || table.appendedColumns.length === 0) continue;
    const existing = new Set(
      (
        await exec.query<{ name: string }>("SELECT name FROM pragma_table_info(?)", [table.name])
      ).map((row) => row.name)
    );
    for (const column of table.appendedColumns) {
      if (existing.has(column.name)) continue;
      await exec.exec(renderColumnUpgrade(table.name, column));
    }
  }

  for (const statement of parts.indexes) await exec.exec(statement);
  for (const statement of parts.virtualTables) await exec.exec(statement);

  const existingTriggers = new Set(
    (
      await exec.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'trigger'"
      )
    ).map((row) => row.name)
  );
  for (const trigger of parts.triggers) {
    if (existingTriggers.has(trigger.name)) continue;
    await exec.exec(trigger.sql);
  }
}
