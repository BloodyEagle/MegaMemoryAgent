import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KnowledgeDB, type VectorGeneration } from "../db.js";
import { createConcept, updateConcept, resolveConflict } from "../tools.js";
import { buildDigest } from "../digest.js";
import { mergeNodes } from "../consolidate.js";
import { MODEL_NAME, embeddingProfile, vectorSearchEnabled } from "../embeddings.js";
import { cleanupDir } from "./helpers/cleanup.js";

// План 43, Ф1 (W1.1, W1.2): записи в векторные колонки и nodes_vec.
// Годный узел — публикует вектор с активным поколением (CAS); переход в
// негодное состояние (просрочен/refuted/abandoned/superseded) — гасит вектор
// без version_conflict (исходный баг 2.14.3, Приложение В плана 43).

const DIM = 96;
const PAST = "2020-01-01T00:00:00.000Z";

/** Детерминированный «эмбеддер» — нормализованный мешок слов. */
function bag(text: string): Buffer {
  const vec = new Float32Array(DIM);
  for (const w of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!w) continue;
    let h = 0;
    for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    vec[h % DIM] += 1;
  }
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < DIM; i++) vec[i] /= norm;
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

// Частичный мок: контракт embedForStorage — вектор только при открытом канале.
vi.mock("../embeddings.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../embeddings.js")>();
  return {
    ...actual,
    embedForStorage: vi.fn(
      async (db: KnowledgeDB, text: string) =>
        vectorSearchEnabled(db) ? bag(text) : null
    ),
  };
});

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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-plan43-vector-"));
  const db = new KnowledgeDB(path.join(tmpDir, "knowledge.db"));
  dbs.push(db);
  return db;
}

function enableSemantic(db: KnowledgeDB): VectorGeneration {
  const generation = db.beginVectorGeneration({
    model: MODEL_NAME,
    profile: embeddingProfile(MODEL_NAME),
    dim: DIM,
  });
  db.finishVectorGeneration(generation);
  return generation;
}

function shadowRow(db: KnowledgeDB, id: string): { generation: number | null } | null {
  const has = db.execSqlFirst(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes_vec'"
  );
  if (!has) return null;
  return (db.execSqlFirst(
    "SELECT generation FROM nodes_vec WHERE id = ?",
    id
  ) as { generation: number | null } | undefined) ?? null;
}

function indexedIds(db: KnowledgeDB): string[] {
  return db.getAllActiveNodesWithEmbeddings().map((n) => n.id);
}

/** Вектор снят: колонки NULL, узла нет в годных с эмбеддингами, тени нет. */
function expectVectorCleared(db: KnowledgeDB, id: string): void {
  const node = db.getNode(id)!;
  expect(node.embedding).toBeNull();
  expect(node.embedding_generation).toBeNull();
  expect(indexedIds(db)).not.toContain(id);
  expect(shadowRow(db, id)).toBeNull();
}

function expectVectorPublished(db: KnowledgeDB, id: string): void {
  const node = db.getNode(id)!;
  const active = db.getVectorGeneration()!;
  expect(node.embedding).not.toBeNull();
  expect(node.embedding_generation).toBe(active.generation);
  expect(indexedIds(db)).toContain(id);
  expect(shadowRow(db, id)?.generation).toBe(active.generation);
}

/**
 * Ротация активного поколения на N-м вызове getVectorGeneration: снимок
 * поколения берётся после await, CAS — внутри транзакции; ротация между
 * ними ловится сравнением снапшота.
 */
function rotateGenerationOnCall(db: KnowledgeDB, rotateOnCall: number): void {
  const real = db.getVectorGeneration.bind(db);
  let calls = 0;
  vi.spyOn(db, "getVectorGeneration").mockImplementation(() => {
    calls += 1;
    if (calls === rotateOnCall) {
      // beginVectorGeneration идемпотентен по model+profile — ротация
      // поколения только со сменой модели
      db.beginVectorGeneration({ model: "other-model", profile: embeddingProfile("other-model"), dim: DIM });
    }
    return real();
  });
}

async function createSimple(db: KnowledgeDB, overrides: Record<string, unknown> = {}) {
  return (await createConcept(db, {
    name: "Очередь задач",
    kind: "feature",
    summary: "хранит очередь задач и отдаёт отчёт по расписанию",
    ...overrides,
  })) as { id?: string; warnings?: string[]; message?: string };
}

describe("update_concept: негодные состояния гасят вектор (план 43, V01–V04, V07)", () => {
  it("V01 (K): summary + прошедший valid_until одним вызовом — проходит, вектор снят", async () => {
    const db = newDb();
    enableSemantic(db);
    const created = await createSimple(db);
    const id = created.id!;
    expectVectorPublished(db, id);

    await updateConcept(db, { id, changes: { summary: "читает очередь и пишет журнал", valid_until: PAST } });
    const node = db.getNode(id)!;
    expect(node.summary).toBe("читает очередь и пишет журнал");
    expect(node.valid_until).toBe(PAST);
    expectVectorCleared(db, id);
  });

  it("V02 (K): summary у уже просроченного узла — проходит, вектор снят", async () => {
    const db = newDb();
    enableSemantic(db);
    const created = await createSimple(db);
    const id = created.id!;

    await updateConcept(db, { id, changes: { valid_until: PAST } });
    expectVectorCleared(db, id);

    await updateConcept(db, { id, changes: { summary: "пишет журнал обновлений" } });
    expect(db.getNode(id)!.summary).toBe("пишет журнал обновлений");
    expectVectorCleared(db, id);
  });

  it("V03 (K): summary + refuted одним вызовом — проходит, вектор снят", async () => {
    const db = newDb();
    enableSemantic(db);
    const created = await createSimple(db);
    const id = created.id!;

    await updateConcept(db, {
      id,
      changes: { summary: "блокирует повторную отправку", epistemic_status: "refuted", epistemic_reason: "неверно" },
    });
    expectVectorCleared(db, id);
  });

  it.each(["superseded", "abandoned", "refuted"] as const)(
    "V04 (K): summary у узла в статусе %s — проходит, вектор снят",
    async (status) => {
      const db = newDb();
      enableSemantic(db);
      const created = await createSimple(db);
      const id = created.id!;
      expectVectorPublished(db, id);

      if (status === "superseded") db.setNodeStatus(id, "superseded");
      if (status === "abandoned" || status === "refuted") {
        await updateConcept(db, { id, changes: { epistemic_status: status, epistemic_reason: "тест" } });
        expectVectorCleared(db, id);
        // вернуть годное состояние нельзя — вектор уже снят; создаём второй узел
      }
      await updateConcept(db, { id, changes: { summary: "пишет другой журнал" } });
      expectVectorCleared(db, id);
    }
  );

  it("V07 (K): только прошедший valid_until / только refuted у индексированного узла — старый вектор снят", async () => {
    const db = newDb();
    enableSemantic(db);
    const a = (await createSimple(db)).id!;
    const b = (await createSimple(db, { name: "Кэш путей", summary: "кэширует пути модулей" })).id!;
    expectVectorPublished(db, a);
    expectVectorPublished(db, b);

    await updateConcept(db, { id: a, changes: { valid_until: PAST } });
    expectVectorCleared(db, a);

    await updateConcept(db, { id: b, changes: { epistemic_status: "refuted", epistemic_reason: "устарел" } });
    expectVectorCleared(db, b);
  });
});

describe("create_concept: негодные состояния без конфликта (план 43, V05, V06)", () => {
  it("V05 (K): create с прошедшим valid_until — предупреждение и вектор не публикуется", async () => {
    const db = newDb();
    enableSemantic(db);
    const created = await createSimple(db, { valid_until: PAST });
    const id = created.id!;
    expect(created.warnings?.some((w) => (w as { code?: string }).code === "expired_on_create")).toBe(true);
    expectVectorCleared(db, id);
  });

  it("V06 (K): create с epistemic_status refuted — вектор не публикуется", async () => {
    const db = newDb();
    enableSemantic(db);
    const created = await createSimple(db, { epistemic_status: "refuted" });
    expectVectorCleared(db, created.id!);
  });
});

describe("якоря, resolveConflict, digest — публикация через CAS (план 43, V08–V12)", () => {
  it("V08 (K): create с evidence ref — якорь публикуется с активным поколением, канал on, vectorTopK не null", async () => {
    const db = newDb();
    const active = enableSemantic(db);
    const created = await createSimple(db, {
      evidence: [{ ref: "src/plan43-sample.ts", why: "пример реализации" }],
    });
    const id = created.id!;
    const anchorId = (db.execSqlAll(
      "SELECT to_id FROM edges WHERE from_id = ? AND relation = 'informed_by'",
      id
    ) as Array<{ to_id: string }>)[0].to_id;
    expect(anchorId).toBeTruthy();

    const anchor = db.getNode(anchorId)!;
    expect(anchor.embedding).not.toBeNull();
    expect(anchor.embedding_generation).toBe(active.generation);
    expect(shadowRow(db, anchorId)?.generation).toBe(active.generation);
    expect(db.getVectorGeneration()).not.toBeNull();
    expectVectorPublished(db, id);

    const query = JSON.stringify([...new Float32Array(bag("src/plan43-sample.ts").buffer.slice(0))]);
    expect(db.vectorTopK(query, 10)).not.toBeNull();
  });

  it("V09 (K): resolveConflict при канале on — публикация по итоговому состоянию", async () => {
    const db = newDb();
    const active = enableSemantic(db);
    db.insertNodeRaw({ id: "merge-a", name: "Merge A", kind: "feature", summary: "левая версия", status: "active", merge_group: "g-plan43" });
    db.insertNodeRaw({ id: "merge-b", name: "Merge A", kind: "feature", summary: "правая версия", status: "active", merge_group: "g-plan43" });

    await resolveConflict(db, { merge_group: "g-plan43", resolved: { summary: "объединённая версия" }, reason: "сверено" });
    expect(db.getNode("merge-a")!.embedding_generation).toBe(active.generation);
    expectVectorPublished(db, "merge-a");

    // вариант: resolve в superseded — вектор снят
    db.insertNodeRaw({ id: "merge-c", name: "Merge C", kind: "feature", summary: "третья версия", status: "active", merge_group: "g-plan43-2" });
    db.insertNodeRaw({ id: "merge-d", name: "Merge C", kind: "feature", summary: "устаревшая", status: "superseded", merge_group: "g-plan43-2" });
    await resolveConflict(db, { merge_group: "g-plan43-2", resolved: { summary: "версия после слияния" }, reason: "сверено" });
    expect(db.getNode("merge-c")!.status).toBe("superseded");
    expectVectorCleared(db, "merge-c");
  });

  it("V10 (K): buildDigest публикует вектор с поколением; rebuild обновляет; vectorTopK находит", async () => {
    const db = newDb();
    const active = enableSemantic(db);
    db.insertNode({ id: "mod-queue", name: "Очередь", kind: "module", summary: "очередь задач" });
    db.insertNode({ id: "mod-queue-child", name: "Рабочий", kind: "feature", summary: "забирает письма из очереди", parent_id: "mod-queue" });

    const first = await buildDigest(db, "mod-queue");
    expectVectorPublished(db, first.digestId);
    expect(db.getNode(first.digestId)!.embedding_generation).toBe(active.generation);

    await buildDigest(db, "mod-queue");
    expectVectorPublished(db, first.digestId);

    const query = JSON.stringify([...new Float32Array(bag("Рабочий забирает письма").buffer.slice(0))]);
    const top = db.vectorTopK(query, 50);
    expect(top).not.toBeNull();
    expect(top!.map((h) => h.id)).toContain(first.digestId);
  });

  it("V11 (G/K): смена поколения в полёте — version_conflict и ничего не записано", async () => {
    // create (G): 1-й вызов — vectorSearchEnabled внутри мока, 2-й — снимок
    // поколения, 3-й — CAS. Ротация на 3-м вызове ловится сравнением.
    const db1 = newDb();
    enableSemantic(db1);
    rotateGenerationOnCall(db1, 3);
    await expect(
      createConcept(db1, { name: "Гонка create", kind: "feature", summary: "хранит гонку поколений" })
    ).rejects.toThrow(/version_conflict: vector generation changed during create/);
    expect(db1.nodeExists("гонка-create")).toBe(false);

    // update (G)
    const db2 = newDb();
    enableSemantic(db2);
    const created = await createSimple(db2);
    const id = created.id!;
    rotateGenerationOnCall(db2, 3);
    await expect(
      updateConcept(db2, { id, changes: { summary: "пишет поверх гонки" } })
    ).rejects.toThrow(/version_conflict: vector generation changed during update/);
    expect(db2.getNode(id)!.summary).toBe("хранит очередь задач и отдаёт отчёт по расписанию");

    // resolve (K)
    const db3 = newDb();
    enableSemantic(db3);
    db3.insertNodeRaw({ id: "race-a", name: "Race", kind: "feature", summary: "первая версия", status: "active", merge_group: "g-race" });
    db3.insertNodeRaw({ id: "race-b", name: "Race", kind: "feature", summary: "вторая версия", status: "active", merge_group: "g-race" });
    rotateGenerationOnCall(db3, 3);
    await expect(
      resolveConflict(db3, { merge_group: "g-race", resolved: { summary: "разрешённая версия" }, reason: "тест" })
    ).rejects.toThrow(/version_conflict: vector generation changed during resolve/);
    expect(db3.getNode("race-a")!.summary).toBe("первая версия");

    // digest (K) — rebuild при активном поколении
    const db4 = newDb();
    enableSemantic(db4);
    db4.insertNode({ id: "mod-race", name: "МодульГонки", kind: "module", summary: "модуль гонок" });
    db4.insertNode({ id: "mod-race-child", name: "Потомок", kind: "feature", summary: "пишет в гонку", parent_id: "mod-race" });
    const digest = await buildDigest(db4, "mod-race");
    const before = db4.getNode(digest.digestId)!.summary;
    rotateGenerationOnCall(db4, 3);
    await expect(buildDigest(db4, "mod-race")).rejects.toThrow(/version_conflict: vector generation changed during digest build/);
    expect(db4.getNode(digest.digestId)!.summary).toBe(before);
  });

  it("V12 (G): поколение сменилось между снимками якоря и основного узла — create проходит, вектор якоря не опубликован", async () => {
    const db = newDb();
    const gen1 = enableSemantic(db);
    // 4-й вызов — снимок поколения основного узла (3-й — vectorSearchEnabled
    // внутри его embedForStorage, ротация там выключила бы канал)
    rotateGenerationOnCall(db, 4);
    const created = await createSimple(db, {
      evidence: [{ ref: "src/plan43-race.ts", why: "пример гонки" }],
    });
    const id = created.id!;
    const anchorId = (db.execSqlAll(
      "SELECT to_id FROM edges WHERE from_id = ? AND relation = 'informed_by'",
      id
    ) as Array<{ to_id: string }>)[0].to_id;

    const active = db.getVectorGeneration()!;
    expect(active.generation).not.toBe(gen1.generation);
    // якорь: блоб остался, но без поколения — инертная история (RV-04)
    const anchor = db.getNode(anchorId)!;
    expect(anchor.embedding).not.toBeNull();
    expect(anchor.embedding_generation).toBeNull();
    expect(shadowRow(db, anchorId)).toBeNull();
    // основной узел опубликован с новым поколением
    expectVectorPublished(db, id);
    expect(db.getNode(id)!.embedding_generation).toBe(active.generation);
  });

  it("V13 (G): update только summary у годного узла — вектор переопубликован с активным поколением", async () => {
    const db = newDb();
    enableSemantic(db);
    const created = await createSimple(db);
    const id = created.id!;
    expectVectorPublished(db, id);

    await updateConcept(db, { id, changes: { summary: "читает очередь и отдаёт метрики" } });
    expectVectorPublished(db, id);
  });

  it("V14 (K, RF-1): rebuild дайджеста с embed:false при активном поколении снимает устаревший вектор", async () => {
    const db = newDb();
    enableSemantic(db);
    db.insertNode({ id: "mod-v14", name: "МодульВ14", kind: "module", summary: "модуль дайджестов" });
    db.insertNode({ id: "mod-v14-child", name: "Потомок", kind: "feature", summary: "пишет в дайджест", parent_id: "mod-v14" });

    const first = await buildDigest(db, "mod-v14");
    expectVectorPublished(db, first.digestId);
    const before = db.getNode(first.digestId)!.summary;

    // ребёнок переформулирован → текст дайджеста изменится
    await updateConcept(db, { id: "mod-v14-child", changes: { summary: "пишет в новую формулировку" } });
    const rebuilt = await buildDigest(db, "mod-v14", { embed: false });
    expect(db.getNode(rebuilt.digestId)!.summary).not.toBe(before);
    // текст ушёл, вектор старой формулировки остаться не должен
    expectVectorCleared(db, rebuilt.digestId);
  });

  it("V15 (K, RF-2): консолидация с объединённым summary снимает вектор выжившего", () => {
    const db = newDb();
    const active = enableSemantic(db);
    db.insertNode({ id: "survivor", name: "Выживший", kind: "feature", summary: "хранит очередь задач" });
    db.insertNode({ id: "duplicate", name: "Выживший", kind: "feature", summary: "отдаёт метрики очереди" });
    const vector = bag("хранит очередь задач");
    db.execSqlRun("UPDATE nodes SET embedding=?, embedding_generation=? WHERE id='survivor'", vector, active.generation);
    db.upsertVector("survivor", vector, active.generation);

    const result = mergeNodes(db, "survivor", "duplicate");
    expect(result).toEqual({ survivor: "survivor", removed: "duplicate" });
    const node = db.getNode("survivor")!;
    expect(node.summary).toContain("отдаёт метрики очереди");
    // текст объединён — вектор старой формулировки обслуживаться не должен
    expect(node.embedding).toBeNull();
    expect(node.embedding_generation).toBeNull();
    expect(indexedIds(db)).not.toContain("survivor");
    expect(shadowRow(db, "survivor")).toBeNull();
  });
});
