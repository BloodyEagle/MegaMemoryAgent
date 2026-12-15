import { describe, expect, it, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "libsql";
import { KnowledgeDB, ReadonlyDbError, UpstreamSchemaError, type VectorGeneration } from "../db.js";
import { listConflicts } from "../tools.js";
import { ftsSearch } from "../search.js";
import { MODEL_NAME, embeddingProfile } from "../embeddings.js";
import { cleanupDir } from "./helpers/cleanup.js";

// План 43, Ф2 (db.ts): транзакции, колонки схем, жизненный цикл, векторные
// примитивы и reembed-кандидаты — уровень KnowledgeDB.

const DIM = 96;

function bufferOf(values: number[]): Buffer {
  const buffer = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => buffer.writeFloatLE(value, i * 4));
  return buffer;
}

function bag(text: string, dim = DIM): Buffer {
  const vec = new Float32Array(dim);
  for (const w of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!w) continue;
    let h = 0;
    for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    vec[h % dim] += 1;
  }
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dim; i++) vec[i] /= norm;
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

let tmpDir = "";
const dbs: KnowledgeDB[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of dbs) db.close();
  dbs.length = 0;
  if (tmpDir) await cleanupDir(tmpDir);
  tmpDir = "";
});

function newDb(): KnowledgeDB {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-plan43-db-"));
  const db = new KnowledgeDB(path.join(tmpDir, "knowledge.db"));
  dbs.push(db);
  return db;
}

function enableSemantic(db: KnowledgeDB, dim = DIM): VectorGeneration {
  const generation = db.beginVectorGeneration({ model: MODEL_NAME, profile: embeddingProfile(MODEL_NAME), dim });
  db.finishVectorGeneration(generation);
  return generation;
}

function shadowRow(db: KnowledgeDB, id: string): { generation: number | null } | null {
  const has = db.execSqlFirst("SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes_vec'");
  if (!has) return null;
  return (db.execSqlFirst("SELECT generation FROM nodes_vec WHERE id = ?", id) as { generation: number } | undefined) ?? null;
}

describe("KnowledgeDB: конструктор и транзакции (план 43, D01, D02)", () => {
  it("D01: конструктор бросает UpstreamSchemaError на сырой upstream и ReadonlyDbError на новой схеме", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-plan43-upstream-"));
    tmpDir = dir;

    // контракт: UpstreamSchemaError на сырой upstream-базе (v0 + nodes)
    const upstreamPath = path.join(dir, "upstream.db");
    const raw = new Database(upstreamPath);
    raw.exec("CREATE TABLE nodes (id TEXT)");
    raw.close();
    expect(() => new KnowledgeDB(upstreamPath)).toThrow(UpstreamSchemaError);

    // контракт: слишком новая схема — отказ до миграций
    const tooNewPath = path.join(dir, "too-new.db");
    const newer = new Database(tooNewPath);
    newer.exec("CREATE TABLE nodes (id TEXT)");
    newer.pragma("user_version = 16");
    newer.close();
    expect(() => new KnowledgeDB(tooNewPath)).toThrow(ReadonlyDbError);
    // W2.5: хендл закрывается в guard'е конструктора — замкается повторное
    // открытие тем же процессом. Удаление файла здесь не проверяем: libsql
    // на win32 держит нативные хендлы statement'ов до недетерминированной
    // финализации даже после close() (замер в отчёте плана 43).
    const probe = new Database(tooNewPath);
    probe.exec("BEGIN IMMEDIATE");
    probe.exec("COMMIT");
    probe.close();
  });

  it("D02 (K): COMMIT бросил после неявного отката — наружу исходная ошибка, не ROLLBACK", () => {
    const db = newDb();
    expect(() =>
      db.runInTransaction(() => {
        db.execSql("ROLLBACK"); // транзакция погашена изнутри
        throw new Error("original failure");
      })
    ).toThrow("original failure");
  });
});

describe("KnowledgeDB: схемы v15 и жизненный цикл (план 43, D03, D04)", () => {
  it("D03 (K): insertNodeRaw пишет и getAllActiveNodes читает validation-колонки", () => {
    const db = newDb();
    // v15: колонки в SQL вставки включаются при user_version >= 14
    db.insertNodeRaw({
      id: "val-node",
      name: "Validation",
      kind: "decision",
      summary: "подтверждено прогоном",
      status: "active",
      validation_claim_digest: "claim-d-1",
      validation_scope_digest: "scope-d-1",
    });
    const row = db.getAllActiveNodes().find((n) => n.id === "val-node") as
      | { validation_claim_digest?: string | null; validation_scope_digest?: string | null }
      | undefined;
    expect(row).toBeDefined();
    expect(row!.validation_claim_digest).toBe("claim-d-1");
    expect(row!.validation_scope_digest).toBe("scope-d-1");
  });

  it("D04 (K): mergeLifecycleStatus сравнивает valid_until по моменту, не лексически", () => {
    const later = KnowledgeDB.mergeLifecycleStatus(
      { status: "active", valid_until: "2026-06-01T00:00:00+05:00" },
      { status: "active", valid_until: "2026-05-31T22:00:00Z" }
    );
    // +05:00 делает первую дату МЕНЬШЕ по мгновению (19:00Z против 22:00Z)
    expect(later.valid_until).toBe("2026-05-31T22:00:00Z");
    const tie = KnowledgeDB.mergeLifecycleStatus(
      { status: "active", valid_until: null },
      { status: "deprecated", valid_until: null }
    );
    expect(tie.status).toBe("deprecated");
  });
});

describe("KnowledgeDB: векторные примитивы (план 43, D05–D08, D11)", () => {
  it("D05 (K): vectorTopK на 1100+ валидных узлах — не null (JOIN вместо IN-лимита)", () => {
    const db = newDb();
    const active = enableSemantic(db);
    const total = 1100;
    db.runInTransaction(() => {
      for (let i = 0; i < total; i++) {
        const id = `bulk-${i}`;
        db.insertNode({ id, name: `Bulk ${i}`, kind: "feature", summary: "хранит объём" });
        const vector = bag(`bulk node ${i}`);
        db.execSqlRun("UPDATE nodes SET embedding=?, embedding_generation=? WHERE id=?", vector, active.generation, id);
        db.upsertVector(id, vector, active.generation);
      }
    });
    const query = JSON.stringify([...new Float32Array(bag("bulk node 7").buffer.slice(0))]);
    const top = db.vectorTopK(query, 10);
    expect(top).not.toBeNull();
    expect(top!.length).toBeGreaterThan(0);
    expect(top!.every((hit) => hit.id.startsWith("bulk-"))).toBe(true);
  });

  it("D06 (K): getNodesNeedingReembed — старое поколение, NaN, нулевая норма, чужая размерность — кандидаты", () => {
    const db = newDb();
    const first = enableSemantic(db);
    // beginVectorGeneration идемпотентен по model+profile — новая генерация
    // только со сменой модели
    db.beginVectorGeneration({ model: "other-model", profile: embeddingProfile("other-model"), dim: DIM });
    const active = db.getVectorGeneration()!;
    expect(active.generation).not.toBe(first.generation);

    db.insertNode({ id: "ok-current", name: "Ok", kind: "feature", summary: "хранит годность" });
    db.insertNode({ id: "old-gen", name: "Old", kind: "feature", summary: "хранит историю" });
    db.insertNode({ id: "nan-vec", name: "Nan", kind: "feature", summary: "хранит дефект" });
    db.insertNode({ id: "zero-vec", name: "Zero", kind: "feature", summary: "хранит нули" });
    db.insertNode({ id: "dim-vec", name: "Dim", kind: "feature", summary: "хранит чужую размерность" });

    const good = bag("ok current");
    db.execSqlRun("UPDATE nodes SET embedding=?, embedding_generation=? WHERE id='ok-current'", good, active.generation);
    db.execSqlRun("UPDATE nodes SET embedding=?, embedding_generation=? WHERE id='old-gen'", bag("old generation"), first.generation);
    const nan = Buffer.alloc(DIM * 4);
    nan.writeFloatLE(Number.NaN, 0);
    db.execSqlRun("UPDATE nodes SET embedding=?, embedding_generation=? WHERE id='nan-vec'", nan, active.generation);
    db.execSqlRun("UPDATE nodes SET embedding=?, embedding_generation=? WHERE id='zero-vec'", Buffer.alloc(DIM * 4), active.generation);
    db.execSqlRun("UPDATE nodes SET embedding=?, embedding_generation=? WHERE id='dim-vec'", Buffer.alloc(48 * 4), active.generation);

    const candidates = db.getNodesNeedingReembed(active, 50).map((c) => c.id);
    expect(candidates).not.toContain("ok-current");
    expect(candidates).toEqual(expect.arrayContaining(["old-gen", "nan-vec", "zero-vec", "dim-vec"]));
  });

  it("D07 (K): isVectorEligibleNode — таблица истинности; clearNodeVector чистит колонки и тень", () => {
    const db = newDb();
    const active = enableSemantic(db);
    expect(db.isVectorEligibleNode({ removed_at: null, status: "active", valid_until: null, epistemic_status: null })).toBe(true);
    expect(db.isVectorEligibleNode({ removed_at: null, status: "active", valid_until: "2020-01-01T00:00:00.000Z", epistemic_status: null })).toBe(false);
    expect(db.isVectorEligibleNode({ removed_at: null, status: "superseded", valid_until: null, epistemic_status: null })).toBe(false);
    expect(db.isVectorEligibleNode({ removed_at: null, status: "active", valid_until: null, epistemic_status: "refuted" })).toBe(false);
    expect(db.isVectorEligibleNode({ removed_at: null, status: "active", valid_until: null, epistemic_status: "abandoned" })).toBe(false);
    expect(db.isVectorEligibleNode({ removed_at: "2026-01-01T00:00:00.000Z", status: "active", valid_until: null, epistemic_status: null })).toBe(false);

    db.insertNode({ id: "clear-me", name: "Clear", kind: "feature", summary: "хранит очистку" });
    const vector = bag("clear me");
    db.execSqlRun("UPDATE nodes SET embedding=?, embedding_generation=? WHERE id='clear-me'", vector, active.generation);
    db.upsertVector("clear-me", vector, active.generation);
    expect(shadowRow(db, "clear-me")).not.toBeNull();

    db.clearNodeVector("clear-me");
    const node = db.getNode("clear-me")!;
    expect(node.embedding).toBeNull();
    expect(node.embedding_generation).toBeNull();
    expect(shadowRow(db, "clear-me")).toBeNull();
  });

  it("D08 (G): upsertVector с буфером чужой размерности — без записи и без исключения (RV-05)", () => {
    const db = newDb();
    const active = enableSemantic(db);
    db.insertNode({ id: "dim-node", name: "Dim", kind: "feature", summary: "хранит размерность" });
    const good = bag("dim node");
    db.execSqlRun("UPDATE nodes SET embedding=?, embedding_generation=? WHERE id='dim-node'", good, active.generation);
    db.upsertVector("dim-node", good, active.generation);
    const before = db.vectorTableCount();

    expect(() => db.upsertVector("dim-node", Buffer.alloc(48 * 4), active.generation)).not.toThrow();
    expect(db.vectorTableCount()).toBe(before);
  });

  it("D11 (K): publishNodeEmbedding для мягко удалённого узла — false", () => {
    const db = newDb();
    const active = enableSemantic(db);
    db.insertNode({ id: "soft", name: "Soft", kind: "feature", summary: "хранит удаление" });
    const vector = bag("soft node");
    const expected = { ...active, id: "soft", name: "Soft", kind: "feature", summary: "хранит удаление" };
    expect(db.publishNodeEmbedding(expected, vector)).toBe(true);

    db.softDeleteNode("soft", "тест");
    expect(db.publishNodeEmbedding(expected, vector)).toBe(false);
  });
});

describe("KnowledgeDB: прочие исправления (план 43, D09, D10)", () => {
  it("D09 (K): LIKE-фоллбэк пользуется hasNameNormColumn, не перечитывает pragma", () => {
    const db = newDb();
    db.insertNode({ id: "norm-node", name: "Норм Узел", kind: "feature", summary: "хранит нормализацию" });
    expect(db.hasNameNormColumn).toBe(true); // кэш прогрет при вставке
    const pragmaSpy = vi.spyOn(db, "pragma");
    ftsSearch(db, "узел", 5);
    ftsSearch(db, "норм", 5);
    expect(pragmaSpy).not.toHaveBeenCalledWith("table_info(nodes)");
    pragmaSpy.mockRestore();
  });

  it("R1-1 (K): vectorTopK с не-ISO valid_until у годного узла — не null", () => {
    const db = newDb();
    const active = enableSemantic(db);
    db.insertNode({ id: "plain-a", name: "Plain", kind: "feature", summary: "хранит поиск" });
    db.insertNode({
      id: "freeform-b",
      name: "Freeform",
      kind: "feature",
      summary: "хранит свободную дату",
      // Date.parse парсит, julianday — нет: рассинхрон SQL/JS-гейтов давал null
      valid_until: "December 31, 2030",
    });
    db.runInTransaction(() => {
      for (const [id, text] of [
        ["plain-a", "plain a"],
        ["freeform-b", "freeform b"],
      ] as const) {
        const v = bag(text);
        db.execSqlRun("UPDATE nodes SET embedding=?, embedding_generation=? WHERE id=?", v, active.generation, id);
        db.upsertVector(id, v, active.generation);
      }
    });
    const query = JSON.stringify([...new Float32Array(bag("plain a").buffer.slice(0))]);
    const top = db.vectorTopK(query, 10);
    expect(top).not.toBeNull();
    expect(top!.map((h) => h.id)).toContain("plain-a");
  });

  it("R1-3 (K): listConflicts не падает на битых file_refs конфликтного узла", () => {
    const db = newDb();
    db.insertNodeRaw({ id: "conf::left", name: "Conf", kind: "feature", summary: "левая версия", merge_group: "g-plan43", needs_merge: 1, file_refs: "not-json" });
    db.insertNodeRaw({ id: "conf::right", name: "Conf", kind: "feature", summary: "правая версия", merge_group: "g-plan43", needs_merge: 1 });
    const out = listConflicts(db);
    expect(out.conflicts).toHaveLength(1);
    expect(out.conflicts[0]!.versions.every((v) => v.file_refs === null)).toBe(true);
  });

  it("D10 (K): backfillCreatedViaV2 на file_refs='not-json' — без падения", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-plan43-backfill-"));
    tmpDir = dir;
    const dbPath = path.join(dir, "knowledge.db");
    const first = new KnowledgeDB(dbPath);
    first.insertNodeRaw({ id: "broken-refs", name: "Broken", kind: "feature", summary: "File-fact node for \"Broken\".", file_refs: "not-json" });
    // снять флаг, чтобы бэкфилл выполнился при переоткрытии
    first.execSql("DELETE FROM meta WHERE key='created_via_backfill_v2'");
    first.close();

    const reopened = new KnowledgeDB(dbPath);
    dbs.push(reopened);
    const node = reopened.getNode("broken-refs");
    expect(node).toBeDefined();
    // битые refs не опознаются якорем: бэкфилл не переводит узел в file_ref
    expect(node!.created_via).toBeNull();
  });
});
