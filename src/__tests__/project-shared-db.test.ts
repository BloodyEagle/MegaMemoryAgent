import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KnowledgeDB } from "../db.js";
import { createConcept, link, slotSet, slotGet, slotList, slotRelease, taskAdd, understand, projectInfo } from "../tools.js";
import { provenanceTrace } from "../provenance.js";
import { cleanupDir } from "./helpers/cleanup.js";

// Эмбеддинги мокаются как в create-concept.test.ts: тяжёлую модель подменяем,
// остальное (MODEL_NAME, vectorSearchEnabled, каналы) — реальные.
vi.mock("../embeddings.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../embeddings.js")>();
  const fakeBuffer = (): Buffer => {
    const embedding = new Float32Array([1, 0, 0]);
    return Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength);
  };
  return {
    ...actual,
    embed: vi.fn(async () => fakeBuffer()),
    queryText: vi.fn(async () => fakeBuffer()),
    embedForStorage: vi.fn(async () => fakeBuffer()),
    findTopK: vi.fn(() => []),
  };
});

// План 46 §5 / инварианты I2–I6: одна база, два projectKey — общая база
// нескольких проектов без фильтрации данных.

let tmpDir: string | undefined;
const dbFile = () => path.join(tmpDir!, "knowledge.db");

function openWithKey(key: string): KnowledgeDB {
  return new KnowledgeDB(dbFile(), { projectKey: key });
}

afterEach(async () => {
  if (tmpDir) await cleanupDir(tmpDir);
  tmpDir = undefined;
});

function freshDir(): string {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-shared-db-"));
  return tmpDir;
}

describe("shared db: two projects, one file (план 46 I2–I6)", () => {
  it("I2: without MEGAMEMORY_PROJECT no id changes", async () => {
    freshDir();
    const db = openWithKey("");
    const created = await createConcept(db, {
      name: "Auth Module",
      kind: "module",
      summary: "Old-style node in a no-project process",
    });
    expect(created.id).toBe("auth-module");
    const task = taskAdd(db, "Ship it");
    expect(task.id).toBe("ship-it");
    await db.close();
  });

  it("I3: same names and file refs in two projects get distinct prefixed ids", async () => {
    freshDir();
    const kaeru = openWithKey("kaeru");
    const kaeruAuth = await createConcept(kaeru, {
      name: "Auth Module",
      kind: "module",
      summary: "Kaeru authentication module: token issuance, refresh rotation and CLI login session storage.",
    });
    expect(kaeruAuth.id).toBe("kaeru:auth-module");
    // Якорь-опора обязан быть в namespace проекта (план 46 S2).
    const kaeruAnchor = await createConcept(kaeru, {
      name: "Kaeru Decision",
      kind: "decision",
      summary:
        "Kaeru keeps evidence anchors namespaced per project so two repositories citing the same relative path never overwrite each other's supports.",
      evidence: [{ ref: "src/db.ts:120", why: "insertEdge checks both endpoints here" }],
    });
    expect(kaeruAnchor.id).toBe("kaeru:kaeru-decision");
    const anchorRow = kaeru.getNode("kaeru:src-dbts120");
    expect(anchorRow).toBeTruthy();
    await kaeru.close();

    // Тот же файл, другой ключ: те же имена → свои ID, дедуп не срабатывает.
    const mega = openWithKey("megamemory");
    const megaAuth = await createConcept(mega, {
      name: "Auth Module",
      kind: "module",
      summary: "MegaMemory authentication module: token issuance, refresh rotation and CLI login session storage.",
    });
    expect(megaAuth.id).toBe("megamemory:auth-module");
    expect("duplicate_of" in megaAuth).toBe(false);
    const megaAnchor = await createConcept(mega, {
      name: "Kaeru Decision",
      kind: "decision",
      summary:
        "MegaMemory mirrors the kaeru decision: evidence anchors stay namespaced per project so identical relative paths remain distinct supports.",
      evidence: [{ ref: "src/db.ts:120", why: "same relative path, own namespace" }],
    });
    expect(megaAnchor.id).toBe("megamemory:kaeru-decision");
    // Четыре узла живы: 2 концепта + 2 якоря, чужой якорь не переиспользован.
    for (const id of ["kaeru:auth-module", "megamemory:auth-module", "kaeru:src-dbts120", "megamemory:src-dbts120"]) {
      expect(mega.nodeExists(id)).toBe(true);
    }
    // Повторный evidence в своём проекте резолвится в СВОЙ якорь — новых
    // якорей (disambiguate-суффиксов) не появляется.
    await createConcept(mega, {
      name: "Second Decision",
      kind: "decision",
      summary:
        "Second MegaMemory decision re-resolves its evidence to the project-local anchor, proving namespace-scoped reuse without new disambiguated ids.",
      evidence: [{ ref: "src/db.ts:120", why: "same project anchor reuse" }],
    });
    const anchors = mega.execSqlAll(
      "SELECT id FROM nodes WHERE file_refs LIKE '%db.ts:120%' AND removed_at IS NULL"
    ) as Array<{ id: string }>;
    expect(anchors.map((a) => a.id).sort()).toEqual([
      "kaeru:src-dbts120",
      "megamemory:src-dbts120",
    ]);
    expect(mega.nodeExists("kaeru:kaeru-decision")).toBe(true);
    await mega.close();
  });

  it("I4: cross-project informed_by bridge works, provenance sees it, cycles still rejected", async () => {
    freshDir();
    const kaeru = openWithKey("kaeru");
    const kaeruNode = await createConcept(kaeru, {
      name: "Kaeru Plan",
      kind: "decision",
      summary:
        "Kaeru release checklist leans on the bridge target's analysis; the cross-project informed_by bridge must stay visible in provenance ancestry.",
    });
    expect(kaeruNode.id).toBe("kaeru:kaeru-plan");
    await kaeru.close();

    const mega = openWithKey("megamemory");
    const megaNode = await createConcept(mega, {
      name: "Bridge Target",
      kind: "decision",
      summary:
        "Bridge target: the megamemory-side migration analysis that kaeru's release checklist cites across the project boundary.",
      // edges на существующий узел чужого проекта — легальный мост.
      edges: [{ to: "kaeru:kaeru-plan", relation: "informed_by", description: "kaeru leans on megamemory analysis" }],
    });
    expect(megaNode.id).toBe("megamemory:bridge-target");

    // bridge informed_by kaeru-plan: ancestry моста проходит через чужой проект.
    const trace = provenanceTrace(mega, { node_id: "megamemory:bridge-target", direction: "ancestry" });
    expect(JSON.stringify(trace)).toContain("kaeru:kaeru-plan");

    // Обратное informed_by замкнуло бы цикл — отказ и в межпроектном случае.
    expect(() =>
      link(mega, {
        from: "kaeru:kaeru-plan",
        to: "megamemory:bridge-target",
        relation: "informed_by",
        description: "would close a cross-project cycle",
      })
    ).toThrow(/cycle rejected/);
    await mega.close();
  });

  it("I5: slots are scoped per project key in one file", async () => {
    freshDir();
    const kaeru = openWithKey("kaeru");
    const kaeruHolder = await createConcept(kaeru, { name: "Kaeru Handoff", kind: "journal", summary: "kaeru holder" });
    slotSet(kaeru, "handoff", kaeruHolder.id!);
    expect(slotGet(kaeru, "handoff").message).toContain("kaeru:kaeru-handoff");
    await kaeru.close();

    const mega = openWithKey("megamemory");
    // Слот kaeru не виден из megamemory.
    expect(slotGet(mega, "handoff").message).toContain("not held");
    expect(slotList(mega).slots).toHaveLength(0);
    const megaHolder = await createConcept(mega, { name: "Mega Handoff", kind: "journal", summary: "mega holder" });
    slotSet(mega, "handoff", megaHolder.id!);
    expect(slotGet(mega, "handoff").message).toContain("megamemory:mega-handoff");
    await mega.close();

    const kaeruAgain = openWithKey("kaeru");
    expect(slotList(kaeruAgain).slots).toHaveLength(1);
    expect(slotList(kaeruAgain).slots[0]!.node_id).toBe("kaeru:kaeru-handoff");
    slotRelease(kaeruAgain, "handoff");
    expect(slotGet(kaeruAgain, "handoff").message).toContain("not held");
    // Слот megamemory не задет релизом kaeru.
    const megaCheck = openWithKey("megamemory");
    expect(slotGet(megaCheck, "handoff").message).toContain("megamemory:mega-handoff");
    await megaCheck.close();
    await kaeruAgain.close();
  });

  it("I6: FTS/understand find nodes of both projects", async () => {
    freshDir();
    const db = openWithKey("kaeru");
    await createConcept(db, {
      name: "Zebra Module",
      kind: "module",
      summary: "kaeru zebra pipeline with distinctive wording",
    });
    await db.close();
    const mega = openWithKey("megamemory");
    await createConcept(mega, {
      name: "Zebra Module",
      kind: "module",
      summary: "megamemory zebra pipeline with distinctive wording",
    });
    const result = await understand(mega, { query: "zebra" });
    const text = JSON.stringify(result);
    expect(text).toContain("kaeru:zebra-module");
    expect(text).toContain("megamemory:zebra-module");
    await mega.close();
  });

  it("project_info: passport counts per namespace, cross edges, no filtering", async () => {
    freshDir();
    const db = openWithKey("kaeru");
    db.insertNode({ id: "kaeru:a", name: "A", kind: "feature", summary: "kaeru node a" });
    db.insertNode({ id: "kaeru:b", name: "B", kind: "feature", summary: "kaeru node b" });
    db.insertNode({ id: "plain", name: "Plain", kind: "feature", summary: "unprefixed legacy node" });
    db.insertNode({ id: "megamemory:m", name: "M", kind: "feature", summary: "mega node m" });
    db.insertEdge({ from_id: "kaeru:a", to_id: "kaeru:b", relation: "connects_to", description: "same project" });
    db.insertEdge({ from_id: "kaeru:a", to_id: "megamemory:m", relation: "connects_to", description: "cross-project bridge" });
    const info = projectInfo(db, "C:/repo/kaeru");
    expect(info.project_key).toBe("kaeru");
    expect(info.db_path).toBe(db.dbPath);
    expect(info.repo_path).toBe("C:/repo/kaeru");
    expect(info.nodes_in_project).toBe(2);
    expect(info.cross_project_edges).toBe(1);
    expect(info.projects).toEqual([
      { key: "kaeru", nodes: 2 },
      { key: "megamemory", nodes: 1 },
    ]);
    // Процесс без проекта видит ту же базу без фильтров, «свой» скоп — беспрефиксный.
    const plain = openWithKey("");
    const infoPlain = projectInfo(plain, "C:/repo/kaeru");
    expect(infoPlain.project_key).toBe("");
    expect(infoPlain.nodes_in_project).toBe(1);
    expect(infoPlain.cross_project_edges).toBe(1);
    await plain.close();
    await db.close();
  });
});
