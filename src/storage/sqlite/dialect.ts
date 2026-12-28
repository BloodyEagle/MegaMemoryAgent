/**
 * План 47 §3.1 / S2: SQLite-диалект.
 *
 * Здесь только то, что различается между backend'ами: кавычки, функции
 * времени, upsert/ignore/replace, чтение системного каталога, версия схемы и
 * классификация ошибок. Доменная логика диалект не знает.
 *
 * `PRAGMA` остаётся здесь и больше нигде: в волне W2 сырой SQL уедет из
 * `db.ts`/`migrate-schema.ts`/`doctor.ts` в `src/storage/sqlite/**`, а
 * guard-тест `storage-boundary.test.ts` запретит `pragma(` вне этого каталога.
 */

import type { BackendCapabilities, SqlDialect, SqlExecutor } from "../types.js";

/** Коды ошибок SQLite, при которых повтор транзакции осмыслен. */
const RETRYABLE = new Set(["SQLITE_BUSY", "SQLITE_LOCKED"]);

function isSqliteBusy(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string" && RETRYABLE.has(code)) return true;
  return err.message.includes("SQLITE_BUSY") || err.message.includes("database is locked");
}

/** Целое число для подстановки в SQL-литерал (дни, версия схемы). */
function sqlInt(value: number, what: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`SQLite-диалект: ${what} должно быть целым числом, получено ${value}`);
  }
  return value;
}

/** Идентификатор в кавычках. Каталог — единственный источник имён. */
export function quoteSqliteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function placeholders(count: number): string {
  return new Array(count).fill("?").join(", ");
}

export const sqliteDialect: SqlDialect = {
  id: "sqlite",

  quoteIdent: quoteSqliteIdent,

  nowSql(): string {
    return "datetime('now')";
  },

  nowMinusDaysSql(days: number): string {
    const n = sqlInt(days, "nowMinusDaysSql");
    return `datetime('now', '-${n} days')`;
  },

  expiresOrLaterSql(col: string): string {
    return `julianday(${col}) >= julianday('now')`;
  },

  upsertSql(table: string, key: string[], cols: string[]): string {
    const target = key.map(quoteSqliteIdent).join(", ");
    const assignments = cols
      .filter((col) => !key.includes(col))
      .map((col) => `${quoteSqliteIdent(col)} = excluded.${quoteSqliteIdent(col)}`)
      .join(", ");
    const columns = cols.map(quoteSqliteIdent).join(", ");
    const values = placeholders(cols.length);
    const update = assignments === "" ? "DO NOTHING" : `DO UPDATE SET ${assignments}`;
    return (
      `INSERT INTO ${quoteSqliteIdent(table)} (${columns}) VALUES (${values}) ` +
      `ON CONFLICT (${target}) ${update}`
    );
  },

  insertIgnoreSql(table: string, cols: string[]): string {
    const columns = cols.map(quoteSqliteIdent).join(", ");
    return `INSERT OR IGNORE INTO ${quoteSqliteIdent(table)} (${columns}) VALUES (${placeholders(cols.length)})`;
  },

  /**
   * `INSERT OR REPLACE` — delete+insert: каскады и триггеры срабатывают, а
   * неуказанные колонки теряются. Это ровно нынешнее поведение SQLite; место
   * вызова обязано объявить такую семантику явно (план §4).
   */
  insertReplaceSql(table: string, cols: string[]): string {
    const columns = cols.map(quoteSqliteIdent).join(", ");
    return `INSERT OR REPLACE INTO ${quoteSqliteIdent(table)} (${columns}) VALUES (${placeholders(cols.length)})`;
  },

  async tableExists(exec: SqlExecutor, table: string): Promise<boolean> {
    const row = await exec.first<{ n: number }>(
      `SELECT COUNT(*) AS n FROM sqlite_master WHERE type IN ('table','view') AND name = ?`,
      [table]
    );
    return (row?.n ?? 0) > 0;
  },

  async tableColumns(exec: SqlExecutor, table: string): Promise<string[]> {
    const rows = await exec.query<{ name: string }>(
      `SELECT name FROM pragma_table_info(?)`,
      [table]
    );
    return rows.map((row) => row.name);
  },

  async schemaVersion(exec: SqlExecutor): Promise<number> {
    const row = await exec.first<{ user_version: number }>("PRAGMA user_version");
    const value = row?.user_version;
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
      throw new Error(`SQLite-диалект: user_version не читается (${String(value)})`);
    }
    return value;
  },

  async setSchemaVersion(exec: SqlExecutor, version: number): Promise<void> {
    const n = sqlInt(version, "setSchemaVersion");
    await exec.exec(`PRAGMA user_version = ${n}`);
  },

  async foreignKeyViolations(exec: SqlExecutor): Promise<unknown[]> {
    return exec.query<unknown>("PRAGMA foreign_key_check");
  },

  isRetryable(err: unknown): boolean {
    return isSqliteBusy(err);
  },

  /** `PRAGMA data_version` — меняется при коммите другого соединения. */
  async dataVersion(exec: SqlExecutor): Promise<string | undefined> {
    const row = await exec.first<{ data_version: number }>("PRAGMA data_version");
    const value = row?.data_version;
    return typeof value === "number" ? String(value) : undefined;
  },

  /**
   * `total_changes()` — счётчик соединения, включая триггеры и каскады.
   * Не эквивалент «сколько строк изменил этот запрос»; потребители
   * используют его только как «было/не было изменений».
   */
  async totalChanges(exec: SqlExecutor): Promise<number | undefined> {
    const row = await exec.first<{ n: number }>("SELECT total_changes() AS n");
    return typeof row?.n === "number" ? row.n : undefined;
  },

  /**
   * Отдельного advisory-lock у SQLite нет: `BEGIN IMMEDIATE` уже
   * сериализует всех писателей. Метод оставлен no-op, чтобы доменная логика
   * не ветвилась по диалекту; фактическая блокировка — в `withTransaction`.
   */
  async lockForWrite(_exec: SqlExecutor, _scope: string): Promise<void> {
    /* no-op по устройству SQLite */
  },
};

/** Возможности SQLite/libsql для `doctor` и матрицы совместимости. */
export function sqliteCapabilities(): BackendCapabilities {
  return {
    fts: "fts5",
    vector: "libsql-vector",
    transactions: "immediate",
    deferrableFk: false,
    snapshot: "vacuum-into",
    native: true,
  };
}
