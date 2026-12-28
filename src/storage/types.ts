/**
 * План 47 §3.2: порты хранилища.
 *
 * Здесь — только транспортный слой: исполнение SQL, диалект, поиск, вектор и
 * адрес базы. Доменный интерфейс `KnowledgeStore` (асинхронные эквиваленты
 * 221 метода `KnowledgeDB`) появляется в волне W3 (S4) и намеренно не
 * объявлен здесь: контракт, которого ещё нет реализации, читатель принял бы
 * за факт. До тех пор единственный потребитель портов — новый
 * SQLite-адаптер, а существующий `KnowledgeDB` работает как раньше.
 *
 * `StorageDriver.open` вернёт `{store, dialect, search, vector, location}`
 * вместе с `KnowledgeStore`; до W3 результат открытия у нового драйвера свой —
 * `OpenedSqliteDriver` в `sqlite/driver.ts`.
 *
 * Почему порт асинхронный (план §1, Р1): синхронный API совместим только со
 * встроенными SQLite-подобными драйверами; PostgreSQL и MySQL дают лишь
 * асинхронные. Синхронный мост через worker + `Atomics.wait` блокирует event
 * loop и ломается на Windows, поэтому отвергнут.
 */

/** Адрес хранилища: путь к файлу или DSN серверной БД. */
export interface StoreLocation {
  backend: "sqlite" | "postgres" | "mysql";
  /** Путь к файлу или DSN с замаскированным паролем — для логов и doctor. */
  display: string;
  /** Каталог для `megamemory.config.json` (у серверных БД — configDir/cwd). */
  configDir: string;
  /** Бывший `path.dirname(dbPath)`: корень по умолчанию для git-опор. */
  repoDefault: string;
  readonly: boolean;
}

/** Позиционные `?`-параметры. Именованные `@name` живут только внутри SQLite-слоя. */
export type SqlParams = readonly unknown[];

/** Результат записи: `changes` — затронутые строки, `lastInsertId` — rowid/identity. */
export interface SqlRunResult {
  changes: number;
  lastInsertId?: number | string;
}

/** Опции транзакции: `write` — BEGIN IMMEDIATE/REPEATABLE READ, `lock` — advisory-lock. */
export interface TransactionOptions {
  write?: boolean;
  lock?: string;
}

/**
 * Асинхронный SQL-примитив. `withTransaction` пинит соединение и маршрутизирует
 * вызовы из callback в него через `AsyncLocalStorage` (общий модуль, не только
 * конкретный store), поэтому вложенные вызовы присоединяются к внешней
 * транзакции — семантика сохранена относительно `_txDepth` в `KnowledgeDB`.
 */
export interface SqlExecutor {
  query<T>(sql: string, params?: SqlParams): Promise<T[]>;
  first<T>(sql: string, params?: SqlParams): Promise<T | undefined>;
  run(sql: string, params?: SqlParams): Promise<SqlRunResult>;
  exec(sql: string): Promise<void>;
  withTransaction<T>(fn: (tx: SqlExecutor) => Promise<T>, opts?: TransactionOptions): Promise<T>;
  close(): Promise<void>;
}

/**
 * Диалектные соответствия (план §4). Каждый метод — маленький генератор или
 * запрос к системному каталогу; доменная логика их не переопределяет.
 */
export interface SqlDialect {
  readonly id: "sqlite" | "postgres" | "mysql";
  quoteIdent(name: string): string;
  nowSql(): string;
  nowMinusDaysSql(days: number): string;
  expiresOrLaterSql(col: string): string;
  upsertSql(table: string, key: string[], cols: string[]): string;
  insertIgnoreSql(table: string, cols: string[]): string;
  /**
   * Семантика «замена строки» различается: SQLite/MySQL — delete+insert
   * (каскады, потеря неуказанных колонок), PG — update. Место вызова объявляет
   * нужную семантику явно, общий генератор её не выбирает за него.
   */
  insertReplaceSql(table: string, cols: string[]): string;
  tableExists(exec: SqlExecutor, table: string): Promise<boolean>;
  tableColumns(exec: SqlExecutor, table: string): Promise<string[]>;
  schemaVersion(exec: SqlExecutor): Promise<number>;
  setSchemaVersion(exec: SqlExecutor, version: number): Promise<void>;
  foreignKeyViolations(exec: SqlExecutor): Promise<unknown[]>;
  isRetryable(err: unknown): boolean;
  /**
   * Инвалидатор кэшей. У PG прямого эквивалента `PRAGMA data_version` нет —
   * возвращается `undefined`, и кэши инвалидируются всегда (инвариант I15).
   */
  dataVersion?(exec: SqlExecutor): Promise<string | undefined>;
  /** Счётчик изменений соединения. Не эквивалент `total_changes()`: триггеры и каскады. */
  totalChanges?(exec: SqlExecutor): Promise<number | undefined>;
  lockForWrite(exec: SqlExecutor, scope: string): Promise<void>;
}

/** Состояние FTS-индекса — общий формат для всех backend'ов. */
export interface FtsHealth {
  rows: number;
  nodes: number;
  in_sync: boolean;
  status: "healthy" | "out_of_sync" | "unknown" | "absent";
  checked: number;
  misses: number;
  completeness: "complete" | "truncated" | "unknown";
  detail: string | null;
}

/**
 * Полнотекстовый канал. `native=false` — документированный фолбэк (LIKE);
 * `doctor` показывает это явно, молчаливой деградации ранжирования нет.
 */
export interface SearchBackend {
  readonly kind: "fts5" | "tsvector" | "fulltext" | "like";
  readonly native: boolean;
  search(
    exec: SqlExecutor,
    query: string,
    opts: { any: boolean; limit: number }
  ): Promise<Array<{ id: string }>>;
  rebuild(exec: SqlExecutor): Promise<void>;
  health(exec: SqlExecutor): Promise<FtsHealth>;
}

/**
 * Векторный канал. `topK` возвращает `null`, когда нативная теневая таблица
 * неполна — вызывающий обязан откатиться на JS-косинус, а не отдать частичный
 * результат за полный.
 */
export interface VectorBackend {
  readonly kind: "libsql-vector" | "pgvector" | "mysql-vector" | "js-cosine";
  readonly native: boolean;
  ensureSchema(exec: SqlExecutor, dim: number): Promise<void>;
  upsert(exec: SqlExecutor, id: string, vec: Float32Array, generation: number): Promise<void>;
  delete(exec: SqlExecutor, id: string): Promise<void>;
  clear(exec: SqlExecutor): Promise<void>;
  topK(
    exec: SqlExecutor,
    query: Float32Array,
    generation: number,
    limit: number
  ): Promise<Array<{ id: string; similarity: number }> | null>;
  count(exec: SqlExecutor): Promise<number>;
}

/**
 * Возможности backend'а (план §1, Р3). Отсутствие нативной возможности — не
 * ошибка: включается документированный фолбэк, и `doctor` это печатает.
 */
export interface BackendCapabilities {
  fts: "fts5" | "tsvector" | "fulltext" | "like";
  vector: "libsql-vector" | "pgvector" | "mysql-vector" | "js-cosine";
  transactions: "immediate" | "advisory-lock" | "serializable";
  deferrableFk: boolean;
  snapshot: "vacuum-into" | "logical-export";
  /** Нативная реализация или фолбэк — одной строкой для doctor. */
  native: boolean;
}
