import { describe, expect, it } from "vitest";
import fs from "node:fs";
import { ReadonlyDbError } from "../storage/errors.js";
import {
  openSqliteDriver,
  type OpenedSqliteDriver,
  type OpenSqliteOptions,
} from "../storage/sqlite/driver.js";
import { applySqliteSchema } from "../storage/sqlite/schema.js";
import { keysetAfter, namedToPositional, placeholders } from "../storage/sql-utils.js";
import { auditFixture, type AuditFixture } from "./helpers/audit.js";

/**
 * План 47 S2: драйвер — единственное место, где новые backend'ы получают
 * SQL-примитивы. Проверяются именно контракты, на которых держится W3:
 * позиционные параметры, кэш statements, семантика вложенных транзакций,
 * сериализация внешних транзакций на одном соединении, страж фикстур.
 *
 * Все драйверы открываются через `withDriver`: на Windows libsql отпускает
 * нативный handle только после GC, а `auditFixture.close()` живёт в той же
 * области видимости, что и `const driver` в тесте. Пока ссылка жива, каталог
 * не удаляется — поэтому время жизни драйвера ограничено вызовом хелпера.
 */

let fixture: AuditFixture;

async function withDriver<T>(
  name: string,
  fn: (driver: OpenedSqliteDriver) => Promise<T> | T,
  options?: OpenSqliteOptions
): Promise<T> {
  const driver = openSqliteDriver(fixture.file(name), options);
  try {
    return await fn(driver);
  } finally {
    driver.close();
  }
}

describe("sql-utils", () => {
  it("placeholders renders positional markers", () => {
    expect(placeholders(0)).toBe("");
    expect(placeholders(1)).toBe("?");
    expect(placeholders(3)).toBe("?, ?, ?");
    expect(() => placeholders(-1)).toThrow(/некорректное число/);
  });

  it("namedToPositional rewrites @name and repeats repeated names", () => {
    const result = namedToPositional(
      "UPDATE nodes SET name = @name WHERE id = @id OR parent_id = @id",
      { id: "n1", name: "N" }
    );
    expect(result.sql).toBe("UPDATE nodes SET name = ? WHERE id = ? OR parent_id = ?");
    // Три `?` — три значения: позиционный драйвер имён не знает.
    expect(result.params).toEqual(["N", "n1", "n1"]);
  });

  it("namedToPositional leaves literals and comments alone", () => {
    const result = namedToPositional(
      "SELECT '@not_a_param', \"@ident\" FROM t -- @comment\n/* @block */ WHERE id = @id",
      { id: 1 }
    );
    expect(result.sql).toContain("'@not_a_param'");
    expect(result.sql).toContain('"@ident"');
    expect(result.sql).toContain("-- @comment");
    expect(result.sql).toContain("/* @block */");
    expect(result.params).toEqual([1]);
  });

  it("namedToPositional rejects a missing parameter", () => {
    expect(() => namedToPositional("SELECT @missing", {})).toThrow(/@missing не передан/);
  });

  it("keysetAfter builds a row-value comparison", () => {
    expect(keysetAfter(["a", "b"], undefined)).toEqual({ where: null, params: [] });
    expect(keysetAfter(["a", "b"], ["x", 2])).toEqual({
      where: "(a, b) > (?, ?)",
      params: ["x", 2],
    });
    expect(() => keysetAfter(["a", "b"], ["x"])).toThrow(/колонок ключа/);
  });
});

describe("sqlite driver", () => {
  it("caches prepared statements with an LRU bound", async () => {
    fixture = auditFixture();
    try {
      await withDriver("cache.db", (driver) => {
        driver.sync.all("SELECT 1 AS n");
        driver.sync.all("SELECT 1 AS n");
        expect(driver.sync.cachedStatements).toBe(1);

        for (let i = 0; i < 5; i += 1) driver.sync.all(`SELECT ${i} AS n`);
        // `SELECT 1 AS n` уже в кэше, поэтому новых пять, а не шесть.
        expect(driver.sync.cachedStatements).toBe(5);
      });

      // Достигнут потолок — вытесняется наименее недавно использовавшийся.
      await withDriver(
        "small.db",
        (small) => {
          small.sync.all("SELECT 1 AS n");
          small.sync.all("SELECT 2 AS n");
          small.sync.all("SELECT 3 AS n");
          expect(small.sync.cachedStatements).toBe(2);
          // Повторный доступ к вытесненному пересоздаёт statement.
          small.sync.all("SELECT 1 AS n");
          expect(small.sync.cachedStatements).toBe(2);
        },
        { maxCachedStatements: 2 }
      );
    } finally {
      await fixture.close();
    }
  });

  it("runs query/first/run/exec and reports changes", async () => {
    fixture = auditFixture();
    try {
      await withDriver("basic.db", async (driver) => {
        await applySqliteSchema(driver.executor, {});
        const inserted = await driver.executor.run(
          "INSERT INTO nodes (id, name, kind, summary) VALUES (?, ?, ?, ?)",
          ["a", "A", "feature", "s"]
        );
        expect(inserted.changes).toBe(1);
        expect(inserted.lastInsertId).toBeDefined();

        const row = await driver.executor.first<{ name: string }>(
          "SELECT name FROM nodes WHERE id = ?",
          ["a"]
        );
        expect(row?.name).toBe("A");
        expect(
          await driver.executor.first("SELECT name FROM nodes WHERE id = ?", ["missing"])
        ).toBeUndefined();

        const all = await driver.executor.query<{ id: string }>("SELECT id FROM nodes ORDER BY id");
        expect(all).toEqual([{ id: "a" }]);

        await driver.executor.exec("CREATE TABLE probe (x INTEGER)");
        expect(await driver.dialect.tableExists(driver.executor, "probe")).toBe(true);
        expect(await driver.dialect.tableColumns(driver.executor, "probe")).toEqual(["x"]);
        expect(await driver.dialect.tableExists(driver.executor, "nope")).toBe(false);
      });
    } finally {
      await fixture.close();
    }
  });

  it("dialect reports schema version, data version, changes and FK violations", async () => {
    fixture = auditFixture();
    try {
      await withDriver("dialect.db", async (driver) => {
        const { dialect, executor } = driver;
        expect(dialect.id).toBe("sqlite");

        await applySqliteSchema(executor, {});
        await dialect.setSchemaVersion(executor, 14);
        expect(await dialect.schemaVersion(executor)).toBe(14);

        // dataVersion — строка-инвалидатор; totalChanges — счётчик соединения.
        expect(typeof (await dialect.dataVersion?.(executor))).toBe("string");
        await executor.run(
          "INSERT INTO nodes (id, name, kind, summary) VALUES ('a','A','feature','s')"
        );
        expect(await dialect.totalChanges?.(executor)).toBeGreaterThan(0);

        // FK-нарушение видно через диалект, а не через частный PRAGMA.
        // На целой базе нарушений нет: отклонённая вставка их не создаёт.
        expect(await dialect.foreignKeyViolations(executor)).toEqual([]);
        // Нарушение создаётся только с выключенной проверкой — сам SQLite
        // такую строку не пропустит.
        await executor.exec("PRAGMA foreign_keys = OFF");
        await executor.run(
          "INSERT INTO edges (from_id, to_id, relation) VALUES ('a','missing','connects_to')"
        );
        await executor.exec("PRAGMA foreign_keys = ON");
        const violations = await dialect.foreignKeyViolations(executor);
        expect(violations.length).toBe(1);

        // isRetryable распознаёт только busy/locked, не любую ошибку.
        expect(dialect.isRetryable(new Error("SQLITE_BUSY: database is locked"))).toBe(true);
        expect(dialect.isRetryable(new Error("FOREIGN KEY constraint failed"))).toBe(false);

        // Диалектные генераторы: позиционные плейсхолдеры и семантика replace.
        expect(dialect.insertIgnoreSql("nodes", ["id", "name"])).toBe(
          'INSERT OR IGNORE INTO "nodes" ("id", "name") VALUES (?, ?)'
        );
        expect(dialect.upsertSql("meta", ["key"], ["key", "value"])).toBe(
          'INSERT INTO "meta" ("key", "value") VALUES (?, ?) ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"'
        );
        expect(dialect.nowMinusDaysSql(90)).toBe("datetime('now', '-90 days')");
        expect(() => dialect.nowMinusDaysSql(1.5)).toThrow(/целым числом/);
      });
    } finally {
      await fixture.close();
    }
  });

  it("commits the outer transaction and rolls back on error", async () => {
    fixture = auditFixture();
    try {
      await withDriver("tx.db", async (driver) => {
        await applySqliteSchema(driver.executor, {});

        await driver.executor.withTransaction(async (tx) => {
          await tx.run(
            "INSERT INTO nodes (id, name, kind, summary) VALUES ('a','A','feature','s')"
          );
        });
        expect((await driver.executor.query("SELECT id FROM nodes")).length).toBe(1);

        await expect(
          driver.executor.withTransaction(async (tx) => {
            await tx.run(
              "INSERT INTO nodes (id, name, kind, summary) VALUES ('b','B','feature','s')"
            );
            throw new Error("boom");
          })
        ).rejects.toThrow("boom");

        expect((await driver.executor.query("SELECT id FROM nodes")).length).toBe(1);
      });
    } finally {
      await fixture.close();
    }
  });

  it("joins a nested transaction into the outer one", async () => {
    fixture = auditFixture();
    try {
      await withDriver("nested.db", async (driver) => {
        await applySqliteSchema(driver.executor, {});

        await driver.executor.withTransaction(async (outer) => {
          await outer.run("INSERT INTO nodes (id, name, kind, summary) VALUES ('a','A','feature','s')");
          await outer.withTransaction(async (inner) => {
            // Вложенный вызов не открывает свою транзакцию: то же соединение.
            await inner.run(
              "INSERT INTO nodes (id, name, kind, summary) VALUES ('b','B','feature','s')"
            );
          });
        });

        const ids = (
          await driver.executor.query<{ id: string }>("SELECT id FROM nodes ORDER BY id")
        ).map((row) => row.id);
        expect(ids).toEqual(["a", "b"]);

        // Ошибка во вложенном callback откатывает всё: у общей транзакции нет
        // способа откатить частично.
        await expect(
          driver.executor.withTransaction(async (outer) => {
            await outer.withTransaction(async (inner) => {
              await inner.run(
                "INSERT INTO nodes (id, name, kind, summary) VALUES ('c','C','feature','s')"
              );
              throw new Error("inner boom");
            });
          })
        ).rejects.toThrow("inner boom");
        expect((await driver.executor.query("SELECT id FROM nodes")).length).toBe(2);
      });
    } finally {
      await fixture.close();
    }
  });

  it("serializes concurrent outer transactions on one connection", async () => {
    fixture = auditFixture();
    try {
      await withDriver("concurrent.db", async (driver) => {
        await applySqliteSchema(driver.executor, {});
        const order: string[] = [];

        await Promise.all([
          driver.executor.withTransaction(async (tx) => {
            order.push("first:start");
            await new Promise((resolve) => setTimeout(resolve, 10));
            await tx.run("INSERT INTO nodes (id, name, kind, summary) VALUES ('a','A','feature','s')");
            order.push("first:end");
          }),
          driver.executor.withTransaction(async (tx) => {
            order.push("second:start");
            await tx.run("INSERT INTO nodes (id, name, kind, summary) VALUES ('b','B','feature','s')");
            order.push("second:end");
          }),
        ]);

        // Второй BEGIN не упал и не перемешал порядок: цепочка промисов.
        expect(order).toEqual(["first:start", "first:end", "second:start", "second:end"]);
        expect((await driver.executor.query("SELECT id FROM nodes")).length).toBe(2);
      });
    } finally {
      await fixture.close();
    }
  });

  it("rejects write-through in readonly mode at the connection level", async () => {
    fixture = auditFixture();
    try {
      await withDriver("ro.db", (driver) => applySqliteSchema(driver.executor, {}));

      await withDriver(
        "ro.db",
        (reader) => {
          expect(reader.readonly).toBe(true);
          expect(() => reader.sync.run("INSERT INTO nodes (id) VALUES ('x')")).toThrow();
        },
        { readonly: true }
      );

      expect(() => openSqliteDriver(fixture.file("absent.db"), { readonly: true })).toThrow(
        ReadonlyDbError
      );
    } finally {
      await fixture.close();
    }
  });

  it("refuses a read-write open inside the fixtures directory", async () => {
    fixture = auditFixture();
    const previous = process.env.MEGAMEMORY_FIXTURES_DIR;
    try {
      const guardDir = fixture.file("fixtures");
      fs.mkdirSync(guardDir, { recursive: true });
      const target = `${guardDir}/reference.db`;
      // Сначала создаём базу, пока страж не включён: readonly-открытие
      // существующего файла должно остаться разрешённым.
      const created = openSqliteDriver(target);
      try {
        await applySqliteSchema(created.executor, {});
      } finally {
        created.close();
      }

      process.env.MEGAMEMORY_FIXTURES_DIR = guardDir;
      expect(() => openSqliteDriver(target)).toThrow(ReadonlyDbError);
      try {
        openSqliteDriver(target);
      } catch (err) {
        expect((err as ReadonlyDbError).code).toBe("FIXTURE_WRITE_FORBIDDEN");
      }

      const reader = openSqliteDriver(target, { readonly: true });
      reader.close();
    } finally {
      if (previous === undefined) delete process.env.MEGAMEMORY_FIXTURES_DIR;
      else process.env.MEGAMEMORY_FIXTURES_DIR = previous;
      await fixture.close();
    }
  });
});
