import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KnowledgeDB } from "../db.js";
import { createConcept, removeConcept } from "../tools.js";
import { cleanupDir } from "./helpers/cleanup.js";

// План 43, Ф7 (W2.3): removeConcept атомарен — проверка supporters и все
// записи в одном BEGIN IMMEDIATE; сбой на любом шаге откатывает удаление.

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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-plan43-atomic-"));
  const db = new KnowledgeDB(path.join(tmpDir, "knowledge.db"));
  dbs.push(db);
  return db;
}

async function createSimple(db: KnowledgeDB, name: string, summary: string): Promise<string> {
  const created = (await createConcept(db, { name, kind: "feature", summary })) as { id: string };
  return created.id;
}

describe("removeConcept: атомарность (план 43, Ф7; W2.3)", () => {
  it("T01 (K): setTrailStale бросает — soft delete откачан, узел жив", async () => {
    const db = newDb();
    const id = await createSimple(db, "Атомарный узел", "хранит атомарность удаления");
    db.insertTrail({ id: "trail-t01", name: "T01", summary: "цепочка", node_ids: [id] });

    vi.spyOn(db, "setTrailStale").mockImplementation(() => {
      throw new Error("setTrailStale failed");
    });

    expect(() => removeConcept(db, { id, reason: "тест" })).toThrow("setTrailStale failed");

    const node = db.getNode(id);
    expect(node).toBeDefined();
    expect(node!.removed_at).toBeNull();
    expect(node!.status ?? "active").toBe("active");
    expect(db.getTrail("trail-t01")!.stale).toBe(0);
  });

  it("T02 (K): проверка supporters выполняется при открытом BEGIN IMMEDIATE", async () => {
    const db = newDb();
    const target = await createSimple(db, "Цель удаления", "хранит цель удаления");
    await createConcept(db, {
      name: "Опирающееся решение",
      kind: "decision",
      summary: "решение опирается на цель и хранит её основание",
      edges: [{ to: target, relation: "informed_by", description: "цель подтверждает решение" }],
    });

    const realEdges = db.getIncomingEdges.bind(db);
    let depthAtCheck = -1;
    vi.spyOn(db, "getIncomingEdges").mockImplementation((id: string) => {
      depthAtCheck = (db as unknown as { _txDepth: number })._txDepth;
      return realEdges(id);
    });

    expect(() => removeConcept(db, { id: target, reason: "тест" })).toThrow(/держатся 1 активных решений/);
    // до W2.3 проверка supporters шла вне транзакции (depth 0)
    expect(depthAtCheck).toBe(1);
  });
});
