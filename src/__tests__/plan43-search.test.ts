import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KnowledgeDB } from "../db.js";
import { ensureSchema } from "../migrate-schema.js";
import { ftsSearch } from "../search.js";
import { cleanupDir } from "./helpers/cleanup.js";

// План 43, Ф3 (W1.3): мягко удалённые узлы не возвращаются ни одной веткой
// поиска; wildcards литеральны в LIKE-фоллбэке; trigram уважает removed_at.
// На свежей базе FTS-таблиц нет — ftsSearch идёт в LIKE-фоллбэк; FTS/trigram
// создаёт ensureSchema (env MEGAMEMORY_FTS_TOKENIZER=trigram).

let tmpDir = "";
const dbs: KnowledgeDB[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const db of dbs) db.close();
  dbs.length = 0;
  if (tmpDir) await cleanupDir(tmpDir);
  tmpDir = "";
});

function newDb(): KnowledgeDB {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-plan43-search-"));
  const db = new KnowledgeDB(path.join(tmpDir, "knowledge.db"));
  dbs.push(db);
  return db;
}

describe("ftsSearch: удалённые, литеральные wildcards, trigram (план 43, Ф3)", () => {
  it("S01 (K): 60 мягко удалённых и 1 живой с тем же словом → только живой", () => {
    const db = newDb();
    db.insertNode({
      id: "live-one",
      name: "планировщик задач",
      kind: "feature",
      summary: "очередь планирует задачи",
    });
    for (let i = 0; i < 60; i++) {
      const id = `gone-${i}`;
      db.insertNode({
        id,
        name: `планировщик дубль ${i}`,
        kind: "feature",
        summary: "очередь планирует задачи",
      });
      db.softDeleteNode(id, "test");
    }
    const hits = ftsSearch(db, "планировщик", 50);
    expect(hits.map((h) => h.id)).toEqual(["live-one"]);
    expect(hits[0].via).toBe("fts");
  });

  it("S02 (K): дефолтная LIKE-ветка: «a_b» матчит «a_b», не матчит «axb»; «50%_off» не матчит «50Xoff»", () => {
    const db = newDb();
    db.insertNode({ id: "u", name: "a_b", kind: "feature", summary: "x" });
    db.insertNode({ id: "v", name: "axb", kind: "feature", summary: "x" });
    db.insertNode({ id: "w", name: "50%_off", kind: "feature", summary: "x" });
    db.insertNode({ id: "z", name: "50Xoff", kind: "feature", summary: "x" });
    const ids = (q: string) => ftsSearch(db, q, 50).map((h) => h.id);
    expect(ids("a_b")).toEqual(["u"]);
    expect(ids("50%_off")).toEqual(["w"]);
  });

  it("S03 (K): match any (LIKE) исключает удалённые", () => {
    const db = newDb();
    db.insertNode({ id: "mail", name: "очередь писем", kind: "feature", summary: "s" });
    db.insertNode({ id: "cache", name: "кэш путей", kind: "feature", summary: "s" });
    db.insertNode({ id: "gone-cache", name: "кэш удалённый", kind: "feature", summary: "s" });
    db.softDeleteNode("gone-cache", "test");
    const ids = ftsSearch(db, "кэш писем", 50, { any: true }).map((h) => h.id);
    expect(ids).toContain("mail");
    expect(ids).toContain("cache");
    expect(ids).not.toContain("gone-cache");
  });

  it("S04 (K): trigram-запрос (CJK ≥ 3): удалённые исключены, выдача по rank", () => {
    const original = process.env.MEGAMEMORY_FTS_TOKENIZER;
    process.env.MEGAMEMORY_FTS_TOKENIZER = "trigram";
    try {
      const db = newDb();
      ensureSchema(db);
      expect(
        db.execSqlFirst("SELECT 1 FROM sqlite_master WHERE name='nodes_fts_tri'")
      ).toBeTruthy();
      db.insertNode({ id: "cjk-live", name: "データベース接続", kind: "feature", summary: "s" });
      db.insertNode({ id: "cjk-gone", name: "データベース切断", kind: "feature", summary: "s" });
      db.softDeleteNode("cjk-gone", "test");
      const hits = ftsSearch(db, "データベース", 50);
      expect(hits.map((h) => h.id)).toEqual(["cjk-live"]);
      expect(hits[0].via).toBe("fts");
    } finally {
      if (original === undefined) delete process.env.MEGAMEMORY_FTS_TOKENIZER;
      else process.env.MEGAMEMORY_FTS_TOKENIZER = original;
    }
  });
});
