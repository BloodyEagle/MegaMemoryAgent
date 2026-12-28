import { describe, expect, it } from "vitest";
import Database from "libsql";
import { KnowledgeDB } from "../db.js";
import { ensureSchema } from "../migrate-schema.js";
import { ftsTriggerDefinitions } from "../storage/sqlite/fts-triggers.js";
import {
  SCHEMA_INDEXES,
  SCHEMA_TABLES,
  SCHEMA_TRIGGERS,
  SCHEMA_VIRTUAL_TABLES,
  schemaTable,
} from "../storage/schema-catalog.js";
import { openSqliteDriver } from "../storage/sqlite/driver.js";
import { applySqliteSchema, normalizeSql } from "../storage/sqlite/schema.js";
import { auditFixture, type AuditFixture } from "./helpers/audit.js";

/**
 * План 47 S2 / инвариант I1: SQLite-рендер из каталога обязан давать ту же
 * схему, что нынешний `KnowledgeDB` + `ensureSchema`. Сравнение
 * нормализованное (комментарии, `IF NOT EXISTS`, кавычки идентификаторов и
 * пробелы вокруг скобок не часть контракта), но полное: объекты
 * `sqlite_master`, колонки, типы, дефолты, состав и уникальность индексов,
 * `user_version`.
 */

interface SchemaObject {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

interface ColumnInfo {
  name: string;
  type: string;
  notnull: number;
  dflt_value: unknown;
  pk: number;
}

interface IndexInfo {
  name: string;
  unique: number;
  partial: number;
  columns: string[];
}

interface SchemaDump {
  objects: SchemaObject[];
  columns: Record<string, ColumnInfo[]>;
  indexes: Record<string, IndexInfo[]>;
  userVersion: number;
}

function dumpSchema(filePath: string): SchemaDump {
  const raw = new Database(filePath, { readonly: true });
  try {
    const objects = raw
      .prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_autoindex_%' ORDER BY type, name"
      )
      .all() as SchemaObject[];
    const tables = objects.filter((object) => object.type === "table" && !object.name.startsWith("sqlite_"));
    const columns: Record<string, ColumnInfo[]> = {};
    const indexes: Record<string, IndexInfo[]> = {};
    for (const table of tables) {
      const quoted = `"${table.name.replace(/"/g, '""')}"`;
      columns[table.name] = raw.prepare(`PRAGMA table_info(${quoted})`).all() as ColumnInfo[];
      indexes[table.name] = (
        raw.prepare(`PRAGMA index_list(${quoted})`).all() as Array<{
          name: string;
          unique: number;
          partial: number;
        }>
      ).map((entry) => ({
        name: entry.name,
        unique: entry.unique,
        partial: entry.partial,
        columns: (
          raw.prepare(`PRAGMA index_info("${entry.name.replace(/"/g, '""')}")`).all() as Array<{
            name: string;
          }>
        ).map((column) => column.name),
      }));
    }
    const userVersion = (
      raw.prepare("PRAGMA user_version").get() as { user_version: number }
    ).user_version;
    return { objects, columns, indexes, userVersion };
  } finally {
    raw.close();
  }
}

/** Нормализованный вид объектов: структура важна, оформление — нет. */
function normalizeObjects(objects: SchemaObject[]): Array<{ type: string; name: string; tbl: string; sql: string | null }> {
  return objects.map((object) => ({
    type: object.type,
    name: object.name,
    tbl: object.tbl_name,
    sql: object.sql === null ? null : normalizeSql(object.sql),
  }));
}

/** Сводная подпись для читаемого диффа при падении. */
function signature(dump: SchemaDump): string {
  return normalizeObjects(dump.objects)
    .map((object) => `${object.type} ${object.name} on ${object.tbl}: ${object.sql ?? "(null)"}`)
    .join("\n");
}

/** База, собранная нынешним кодом: конструктор + ensureSchema + все ленивые таблицы. */
function referenceDatabase(fixture: AuditFixture, name: string): KnowledgeDB {
  const db = fixture.db(name);
  ensureSchema(db);
  // Ленивые таблицы: каждая создаётся по требованию, поэтому свежая база без
  // этих вызовов их не содержит — сравнивать нечего.
  for (const table of [
    "meta",
    "status_history",
    "aliases",
    "usage",
    "provenance_audit_runs",
    "digest_sources",
    "merge_conflicts",
  ] as const) {
    db.ensureSchemaTable(table);
  }
  // `usage.estimated_full_tokens` добавляется лениво при первой записи.
  db.insertUsage({ tool: "schema-catalog-test", nodes: 0, returnedChars: 0, returnedTokens: 0 });
  return db;
}

/** База, собранная каталогом. */
async function catalogDatabase(fixture: AuditFixture, name: string): Promise<void> {
  const filePath = fixture.file(name);
  const driver = openSqliteDriver(filePath);
  try {
    await applySqliteSchema(driver.executor, { lazy: true });
    await driver.executor.exec("PRAGMA user_version = 14");
  } finally {
    driver.close();
  }
}

let fixture: AuditFixture;

describe("storage schema catalog", () => {
  it("render matches the current KnowledgeDB schema (normalized sqlite_master)", async () => {
    fixture = auditFixture();
    try {
      const reference = referenceDatabase(fixture, "reference.db");
      reference.close();
      await catalogDatabase(fixture, "catalog.db");

      const expected = dumpSchema(fixture.file("reference.db"));
      const actual = dumpSchema(fixture.file("catalog.db"));

      expect(actual.userVersion).toBe(expected.userVersion);
      expect(actual.userVersion).toBe(14);

      const expectedSignature = signature(expected);
      const actualSignature = signature(actual);
      if (expectedSignature !== actualSignature) {
        const expectedLines = expectedSignature.split("\n");
        const actualLines = actualSignature.split("\n");
        const diff = expectedLines
          .filter((line) => !actualLines.includes(line))
          .concat(actualLines.filter((line) => !expectedLines.includes(line)));
        throw new Error(
          `Схема из каталога расходится с нынешней:\n${diff.join("\n")}\n` +
            `(объектов: эталон ${expected.objects.length}, каталог ${actual.objects.length})`
        );
      }
      expect(normalizeObjects(actual.objects)).toEqual(normalizeObjects(expected.objects));

      // Колонки: порядок, типы, NOT NULL, дефолты, PK.
      expect(Object.keys(actual.columns).sort()).toEqual(Object.keys(expected.columns).sort());
      for (const table of Object.keys(expected.columns)) {
        expect(actual.columns[table], `колонки ${table}`).toEqual(expected.columns[table]);
      }

      // Индексы: набор, уникальность, частичность, состав колонок.
      for (const table of Object.keys(expected.indexes)) {
        const sortByName = (a: IndexInfo, b: IndexInfo): number => a.name.localeCompare(b.name);
        expect(
          [...actual.indexes[table]].sort(sortByName),
          `индексы ${table}`
        ).toEqual([...expected.indexes[table]].sort(sortByName));
      }
    } finally {
      await fixture.close();
    }
  });

  it("catalog declares every table the reference database creates", async () => {
    fixture = auditFixture();
    try {
      const reference = referenceDatabase(fixture, "reference.db");
      reference.close();
      const dump = dumpSchema(fixture.file("reference.db"));
      const realTables = dump.objects
        .filter((object) => object.type === "table" && !object.name.startsWith("sqlite_"))
        .map((object) => object.name)
        .filter((name) => !name.startsWith("nodes_fts"));
      const catalogTables = SCHEMA_TABLES.map((table) => table.name);
      expect(realTables.sort()).toEqual(catalogTables.sort());
    } finally {
      await fixture.close();
    }
  });

  it("apply is idempotent on an existing database", async () => {
    fixture = auditFixture();
    try {
      const filePath = fixture.file("twice.db");

      const first = openSqliteDriver(filePath);
      try {
        await applySqliteSchema(first.executor, { lazy: true });
      } finally {
        first.close();
      }
      const before = dumpSchema(filePath);

      // Повторное применение: CREATE … IF NOT EXISTS и guarded ALTER не падают
      // и не меняют схему. Это контракт для W2, где база уже существует.
      const second = openSqliteDriver(filePath);
      try {
        await applySqliteSchema(second.executor, { lazy: true });
      } finally {
        second.close();
      }
      const after = dumpSchema(filePath);

      expect(normalizeObjects(after.objects)).toEqual(normalizeObjects(before.objects));
      expect(after.columns).toEqual(before.columns);
    } finally {
      await fixture.close();
    }
  });

  it("triggers in the catalog are exactly ftsTriggerDefinitions()", () => {
    for (const trigram of [false, true]) {
      const expected = ftsTriggerDefinitions(trigram);
      const actual = Object.fromEntries(
        SCHEMA_TRIGGERS.filter((trigger) => Boolean(trigger.trigram) === trigram).map((trigger) => [
          trigger.name,
          `CREATE TRIGGER ${trigger.name} AFTER ${trigger.event} ON ${trigger.table} BEGIN ${trigger.body}; END`,
        ])
      );
      expect(actual).toEqual(expected);
    }
  });

  it("catalog indexes and virtual tables are internally consistent", () => {
    const tables = new Set(SCHEMA_TABLES.map((table) => table.name));
    for (const index of SCHEMA_INDEXES) {
      expect(tables.has(index.table), `индекс ${index.name}: таблица ${index.table}`).toBe(true);
      const table = schemaTable(index.table);
      expect(table).toBeDefined();
      const columns = new Set([...(table?.columns ?? []), ...(table?.appendedColumns ?? [])].map((c) => c.name));
      for (const column of index.columns) {
        expect(columns.has(column), `индекс ${index.name}: колонка ${column}`).toBe(true);
      }
      if (index.where) {
        for (const column of index.where.match(/[a-z_]+/gi) ?? []) {
          if (column.toLowerCase() === "is" || column.toLowerCase() === "not" || column.toLowerCase() === "null") continue;
          expect(columns.has(column), `индекс ${index.name}: WHERE ${column}`).toBe(true);
        }
      }
    }
    for (const virtual of SCHEMA_VIRTUAL_TABLES) {
      expect(virtual.module).toBe("fts5");
      expect(virtual.args.length).toBeGreaterThan(0);
    }
  });
});
