/**
 * План 47 §3.1 / S2: SQLite-драйвер — синхронное ядро и асинхронный порт.
 *
 * Два адаптера над одним соединением (решение Р1 плана):
 * - `SqliteSyncExecutor` — внутренний синхронный драйвер: `prepare/all/get/
 *   run/exec/pragma/transaction`. На нём в W2 построится `SqliteKnowledgeCore`
 *   (221 доменный метод без Promise), а существующий `KnowledgeDB` станет
 *   тонким фасадом. Горячий путь SQLite остаётся синхронным — ни одного
 *   `await` на SQL-вызове;
 * - `SqliteAsyncExecutor` — реализация порта `SqlExecutor` для волны W3:
 *   `Promise` на границе порта, транзакции через `AsyncLocalStorage`.
 *
 * Кэш prepared statements (LRU ≤256, очистка в `close()`) — общий для обоих
 * адаптеров: сегодня `prepare` вызывается на каждый вызов, и это заметная
 * доля времени горячих путей (план S7). Контракты `prepareCount` из
 * `list-roots-batching.test.ts` и `db-schema-snapshot.test.ts` касаются
 * `KnowledgeDB`, а не этого драйвера, и в W1 не затрагиваются.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import Database from "libsql";
import type { SqlExecutor, SqlParams, SqlRunResult, TransactionOptions } from "../types.js";
import {
  ReadonlyDbError,
  fixtureWriteForbiddenMessage,
  isUnderFixturesDir,
} from "../errors.js";
import { sqliteDialect } from "./dialect.js";

/** Параметры: позиционный массив или именованный объект (`@name` внутри SQLite). */
export type SyncSqlParams = SqlParams | Readonly<Record<string, unknown>>;

const DEFAULT_MAX_CACHED_STATEMENTS = 256;
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const MAX_RETRIES = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Ошибка «база занята» — единственный класс, который имеет смысл повторять. */
export function isBusyError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return true;
  return err.message.includes("SQLITE_BUSY") || err.message.includes("database is locked");
}

/**
 * Синхронный исполнитель над одним соединением libsql.
 *
 * LRU-кэш: `Map` сохраняет порядок вставки; повторный доступ переставляет
 * запись в конец, поэтому вытесняется наименее недавно использовавшаяся.
 * Размер ограничен — иначе кэш растёт вместе с числом уникальных SQL-строк
 * (их около 400 в `db.ts`, но пользовательские запросы тоже попадают сюда).
 */
export class SqliteSyncExecutor {
  private readonly cache = new Map<string, Database.Statement>();
  private readonly maxCachedStatements: number;
  private txDepth = 0;
  private closed = false;

  constructor(
    private readonly raw: Database.Database,
    options: { maxCachedStatements?: number } = {}
  ) {
    this.maxCachedStatements = options.maxCachedStatements ?? DEFAULT_MAX_CACHED_STATEMENTS;
    if (!Number.isSafeInteger(this.maxCachedStatements) || this.maxCachedStatements < 0) {
      throw new Error(`Некорректный размер кэш statements: ${this.maxCachedStatements}`);
    }
  }

  /** Соединение libsql — только для SQLite-специфичных операций внутри слоя. */
  get database(): Database.Database {
    return this.raw;
  }

  /** Число закешированных statements — для тестов и диагностики. */
  get cachedStatements(): number {
    return this.cache.size;
  }

  /** Глубина вложенных транзакций — совместима с `_txDepth` в `KnowledgeDB`. */
  get transactionDepth(): number {
    return this.txDepth;
  }

  /** Prepared statement из LRU-кэша (или новый, с вытеснением старшего). */
  prepare(sql: string): Database.Statement {
    const cached = this.cache.get(sql);
    if (cached !== undefined) {
      this.cache.delete(sql);
      this.cache.set(sql, cached);
      return cached;
    }
    const statement = this.raw.prepare(sql) as unknown as Database.Statement;
    if (this.maxCachedStatements > 0) {
      this.cache.set(sql, statement);
      if (this.cache.size > this.maxCachedStatements) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
    }
    return statement;
  }

  /** Позиционные и именованные параметры — тем же порядком, что ждёт libsql. */
  private bind(params: SyncSqlParams | undefined): unknown[] {
    if (params === undefined) return [];
    if (Array.isArray(params)) return params as unknown[];
    return [params as Record<string, unknown>];
  }

  all<T>(sql: string, params?: SyncSqlParams): T[] {
    return this.prepare(sql).all(...this.bind(params)) as T[];
  }

  get<T>(sql: string, params?: SyncSqlParams): T | undefined {
    return this.prepare(sql).get(...this.bind(params)) as T | undefined;
  }

  run(sql: string, params?: SyncSqlParams): { changes: number; lastInsertRowid: number | bigint } {
    return this.prepare(sql).run(...this.bind(params)) as {
      changes: number;
      lastInsertRowid: number | bigint;
    };
  }

  /** Одно или несколько утверждений (DDL, PRAGMA). */
  exec(sql: string): void {
    this.raw.exec(sql);
  }

  pragma(source: string, options?: Database.PragmaOptions): unknown {
    return this.raw.pragma(source, options);
  }

  /**
   * Вложенная транзакция присоединяется к внешней (как `_txDepth` в
   * `KnowledgeDB`): внутренний вызов не открывает свою. `write` — BEGIN
   * IMMEDIATE, иначе BEGIN.
   */
  transaction<T>(fn: () => T, opts: { write?: boolean } = {}): T {
    if (this.txDepth > 0) {
      this.txDepth += 1;
      try {
        return fn();
      } finally {
        this.txDepth -= 1;
      }
    }
    this.txDepth += 1;
    try {
      this.raw.exec(opts.write === false ? "BEGIN" : "BEGIN IMMEDIATE");
      try {
        const result = fn();
        this.raw.exec("COMMIT");
        return result;
      } catch (err) {
        // ROLLBACK не должен затирать исходную ошибку.
        try {
          this.raw.exec("ROLLBACK");
        } catch {
          /* транзакция уже неактивна — сохраняем исходную ошибку */
        }
        throw err;
      }
    } finally {
      this.txDepth -= 1;
    }
  }

  /** Очистить кэш и закрыть соединение. Идемпотентно. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cache.clear();
    this.raw.close();
  }
}

interface TxStore {
  depth: number;
}

/**
 * Асинхронный порт над `SqliteSyncExecutor`.
 *
 * Транзакция пинит контекст через `AsyncLocalStorage`: вложенные вызовы из
 * callback видят store и присоединяются к внешней транзакции. Внешние
 * транзакции сериализуются цепочкой промисов — иначе второе `BEGIN` на одном
 * соединении упало бы «cannot start a transaction within a transaction».
 */
export class SqliteAsyncExecutor implements SqlExecutor {
  private readonly tx = new AsyncLocalStorage<TxStore>();
  private tail: Promise<unknown> = Promise.resolve();

  constructor(readonly sync: SqliteSyncExecutor) {}

  async query<T>(sql: string, params?: SqlParams): Promise<T[]> {
    return this.sync.all<T>(sql, params);
  }

  async first<T>(sql: string, params?: SqlParams): Promise<T | undefined> {
    return this.sync.get<T>(sql, params);
  }

  async run(sql: string, params?: SqlParams): Promise<SqlRunResult> {
    const result = this.sync.run(sql, params);
    const lastInsertId =
      typeof result.lastInsertRowid === "bigint"
        ? String(result.lastInsertRowid)
        : result.lastInsertRowid;
    return { changes: result.changes, lastInsertId };
  }

  async exec(sql: string): Promise<void> {
    this.sync.exec(sql);
  }

  async withTransaction<T>(
    fn: (tx: SqlExecutor) => Promise<T>,
    opts: TransactionOptions = {}
  ): Promise<T> {
    const outer = this.tx.getStore();
    if (outer !== undefined) {
      outer.depth += 1;
      try {
        return await fn(this);
      } finally {
        outer.depth -= 1;
      }
    }

    const write = opts.write !== false;
    const attempt = async (): Promise<T> => {
      this.sync.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
      const store: TxStore = { depth: 1 };
      try {
        const result = await this.tx.run(store, () => fn(this));
        this.sync.exec("COMMIT");
        return result;
      } catch (err) {
        try {
          this.sync.exec("ROLLBACK");
        } catch {
          /* транзакция уже неактивна — сохраняем исходную ошибку */
        }
        throw err;
      }
    };

    // Повтор — только вокруг callback транзакции: побочные эффекты (логи,
    // usage-строки, файлы) в него не помещаются (план §3.3).
    const runWithRetry = async (): Promise<T> => {
      for (let retry = 0; ; retry += 1) {
        try {
          return await attempt();
        } catch (err) {
          if (!isBusyError(err) || retry >= MAX_RETRIES) throw err;
          await sleep(50 * 2 ** retry);
        }
      }
    };

    const promise = this.tail.then(runWithRetry, runWithRetry);
    this.tail = promise.then(
      () => undefined,
      () => undefined
    );
    return promise;
  }

  async close(): Promise<void> {
    this.sync.close();
  }
}

export interface OpenSqliteOptions {
  readonly?: boolean;
  /** `wal` (дефолт для RW) или `delete`. В readonly не применяется. */
  journalMode?: "wal" | "delete";
  busyTimeoutMs?: number;
  maxCachedStatements?: number;
}

export interface OpenedSqliteDriver {
  readonly raw: Database.Database;
  readonly sync: SqliteSyncExecutor;
  readonly executor: SqliteAsyncExecutor;
  readonly dialect: typeof sqliteDialect;
  readonly filePath: string;
  readonly readonly: boolean;
  close(): void;
}

/**
 * Открыть SQLite-базу и вернуть оба адаптера.
 *
 * Правила открытия повторяют `KnowledgeDB`: фикстуры — только readonly,
 * readonly не создаёт базу по опечатке, каталог создаётся для RW. Это не
 * «удобство», а инвариант: молчаливо созданная пустая база выглядит как
 * «память пуста».
 */
export function openSqliteDriver(
  dbPath: string,
  options: OpenSqliteOptions = {}
): OpenedSqliteDriver {
  const readonly = options.readonly === true;
  const absolute = path.resolve(dbPath);

  if (!readonly && isUnderFixturesDir(absolute)) {
    throw new ReadonlyDbError("FIXTURE_WRITE_FORBIDDEN", fixtureWriteForbiddenMessage(absolute));
  }
  if (readonly && !fs.existsSync(absolute)) {
    throw new ReadonlyDbError("DB_MISSING_READONLY", `База не найдена: ${absolute}.`);
  }
  if (!readonly && !fs.existsSync(path.dirname(absolute))) {
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
  }

  const raw = new Database(absolute, { readonly });
  // query_only — страховка от записи даже при случайно RW-открытом соединении.
  raw.pragma(`query_only = ${readonly ? "ON" : "OFF"}`);
  raw.pragma("foreign_keys = ON");
  raw.pragma(`busy_timeout = ${options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS}`);
  if (!readonly) {
    raw.pragma(`journal_mode = ${options.journalMode === "delete" ? "DELETE" : "WAL"}`);
    raw.pragma("synchronous = NORMAL");
  }

  const sync = new SqliteSyncExecutor(raw, {
    maxCachedStatements: options.maxCachedStatements,
  });

  let closed = false;
  return {
    raw,
    sync,
    executor: new SqliteAsyncExecutor(sync),
    dialect: sqliteDialect,
    filePath: absolute,
    readonly,
    close(): void {
      if (closed) return;
      closed = true;
      sync.close();
    },
  };
}
