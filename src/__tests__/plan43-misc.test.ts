import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KnowledgeDB } from "../db.js";
import type { NodeRow } from "../types.js";
import { checkArtifacts } from "../artifacts.js";
import { observeGitState } from "../freshness.js";
import { parsedSourceRefs, sourceVersion } from "../digest-sources.js";
import { planConsolidation, type ConsolidationPlanInput } from "../consolidate.js";
import { isTechnicalRefAnchor } from "../stub.js";
import { collectTaskBoost } from "../task-context.js";
import { cleanupDir } from "./helpers/cleanup.js";

// План 43, Ф10: артефакты на битых путях, двухполевой формат R/C в git
// status, деградация потребителей на нечитаемых file_refs (R01).

// runGit модуля artifacts подменяется для observeGitState (F01); для A01
// по умолчанию делегирует настоящей реализации.
const runGitMock = vi.hoisted(() => vi.fn());
vi.mock("../artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../artifacts.js")>();
  runGitMock.mockImplementation(
    (args: string[], cwd: string, maxBuffer: number) => actual.runGit(args, cwd, maxBuffer)
  );
  return { ...actual, runGit: runGitMock };
});

let tmpDir = "";
const dbs: KnowledgeDB[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of dbs) db.close();
  dbs.length = 0;
  runGitMock.mockReset();
  runGitMock.mockImplementation(() => {
    throw new Error("runGit not stubbed for this test");
  });
  if (tmpDir) await cleanupDir(tmpDir);
  tmpDir = "";
});

function newDb(): KnowledgeDB {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-plan43-misc-"));
  const db = new KnowledgeDB(path.join(tmpDir, "knowledge.db"));
  dbs.push(db);
  return db;
}

function nodeRow(partial: Partial<NodeRow> & { id: string; name: string; summary: string }): NodeRow {
  return {
    kind: "feature",
    why: null,
    file_refs: null,
    parent_id: null,
    created_by_task: null,
    created_at: "2026-12-01 00:00:00",
    updated_at: "2026-12-01 00:00:00",
    removed_at: null,
    removed_reason: null,
    merge_group: null,
    needs_merge: 0,
    source_branch: null,
    merge_timestamp: null,
    status: "active",
    valid_from: null,
    valid_until: null,
    epistemic_status: null,
    status_scope: null,
    claim_digest: null,
    claim_digest_at: null,
    created_via: "agent",
    task_state: null,
    due_at: null,
    validation_claim_digest: null,
    validation_scope_digest: null,
    embedding_generation: null,
    ...partial,
  } as unknown as NodeRow;
}

describe("check_artifacts: отсутствующий каталог (план 43, A01; W3.3)", () => {
  it("A01 (K): несуществующий cwd с git_blob-ref — missing, а не «git не найден»", async () => {
    const db = newDb();
    db.insertNode({ id: "git-node", name: "Git", kind: "feature", summary: "хранит git-опору", file_refs: ["HEAD:src/plan43.ts"] });
    const missingDir = path.join(tmpDir, "no-such-repo");
    const output = await checkArtifacts(db, { node_ids: ["git-node"], cwd: missingDir });
    // до W3.3 исключение «git не найден в системе» приходило и на отсутствующий каталог
    expect(output.missing.length).toBeGreaterThan(0);
    expect(output.checked).toBeGreaterThan(0);
  });
});

describe("observeGitState: двухполевый формат R/C (план 43, F01; RV-10)", () => {
  it("F01 (K): копия (C) в -z — два поля, следующий элемент не теряется", async () => {
    runGitMock.mockImplementation((args: string[]) => {
      if (args[0] === "rev-parse") return Promise.resolve(Buffer.from("a".repeat(40), "utf8"));
      const payload = [
        "C  src/copied.ts",
        "src/original.ts",
        " M src/modified.ts",
        "",
      ].join("\0");
      return Promise.resolve(Buffer.from(payload, "utf8"));
    });
    const state = await observeGitState("C:/tmp/repo");
    expect(state.renamed).toContain("src/original.ts -> src/copied.ts");
    // без двухполевой обработки C следующий элемент съедается сдвигом
    expect(state.unstaged).toContain("src/modified.ts");
    expect(state.byPath.get("src/copied.ts")).toBeTruthy();
    expect(state.byPath.get("src/original.ts")).toBeTruthy();
    expect(state.byPath.get("src/modified.ts")).toBe(" M");
  });

  it("F01 (K): переименование (R) по-прежнему двухполевое", async () => {
    runGitMock.mockImplementation((args: string[]) => {
      if (args[0] === "rev-parse") return Promise.resolve(Buffer.from("b".repeat(40), "utf8"));
      const payload = ["R  src/new.ts", "src/old.ts", ""].join("\0");
      return Promise.resolve(Buffer.from(payload, "utf8"));
    });
    const state = await observeGitState("C:/tmp/repo");
    expect(state.renamed).toContain("src/old.ts -> src/new.ts");
    expect(state.byPath.get("src/old.ts")).toBe("R ");
  });
});

describe("потребители на нечитаемых file_refs (план 43, R01; RV-02)", () => {
  it("digest-sources: смешанный массив — источник недоступен (parsedSourceRefs → undefined)", () => {
    expect(parsedSourceRefs(nodeRow({ id: "c", name: "C", summary: "s", file_refs: "[1,2]" }))).toBeUndefined();
    expect(parsedSourceRefs(nodeRow({ id: "c", name: "C", summary: "s", file_refs: '["a",5]' }))).toBeUndefined();
    expect(parsedSourceRefs(nodeRow({ id: "c", name: "C", summary: "s", file_refs: "not-json" }))).toBeUndefined();
    expect(parsedSourceRefs(nodeRow({ id: "c", name: "C", summary: "s", file_refs: null }))).toBeNull();
    expect(
      sourceVersion(nodeRow({ id: "c", name: "C", summary: "s", file_refs: '["a",5]' }))
    ).toBeNull();
    expect(sourceVersion(nodeRow({ id: "c", name: "C", summary: "s", file_refs: '["a.ts"]' }))).not.toBeNull();
  });

  it("consolidate: план слияния с битыми refs отклонён с прежним сообщением", () => {
    const survivor = nodeRow({ id: "keep", name: "Keep", summary: "хранит слияние" });
    const other = nodeRow({ id: "dup", name: "Dup", summary: "хранит дубль", file_refs: "not-json" });
    const plan = planConsolidation({
      survivor,
      other,
      nodes: [survivor, other],
      edges: [],
      workflow: { slots: [], trailMembers: 0, artifacts: 0, baselines: 0 },
    } as ConsolidationPlanInput);
    expect(plan.rejection).toContain('Unsupported file_refs payload for "dup"');
    expect(plan.edgesToMove).toEqual([]);
  });

  it("stub: якорь с битыми refs не опознаётся, без исключения", () => {
    expect(
      isTechnicalRefAnchor({
        created_via: "file_ref",
        summary: 'File-fact node for "lib/x.ts".',
        name: "lib/x.ts",
        file_refs: '["lib/x.ts",5]',
      })
    ).toBe(false);
    expect(
      isTechnicalRefAnchor({
        created_via: "file_ref",
        summary: 'File-fact node for "lib/x.ts".',
        name: "lib/x.ts",
        file_refs: "not-json",
      })
    ).toBe(false);
    expect(
      isTechnicalRefAnchor({
        created_via: "file_ref",
        summary: 'File-fact node for "lib/x.ts".',
        name: "lib/x.ts",
        file_refs: '["lib/x.ts"]',
      })
    ).toBe(true);
  });

  it("task-context: тестовый узел со смешанными refs не попадает в буст тестов", () => {
    const db = newDb();
    // citesTaskFile мягкий — видит src/a.test.ts даже в смешанном массиве;
    // testCiting строгий — смешанный массив тестом не считается
    db.insertNode({ id: "mixed-test", name: "Mixed", kind: "feature", summary: "тест на src/a.test.ts" });
    db.execSqlRun("UPDATE nodes SET file_refs=? WHERE id='mixed-test'", '["src/a.test.ts:1-2"]');
    db.insertNode({ id: "broken-test", name: "Broken", kind: "feature", summary: "тест на src/a.test.ts" });
    db.execSqlRun("UPDATE nodes SET file_refs=? WHERE id='broken-test'", '["src/a.test.ts",5]');

    const boost = collectTaskBoost(
      db,
      { kind: "prepare_edit", files: ["src/a.test.ts"], goal: "правка" } as Parameters<typeof collectTaskBoost>[1],
      new Set<string>()
    );
    expect(boost.tests.map((n) => n.id)).toEqual(["mixed-test"]);
    expect(boost.tests.map((n) => n.id)).not.toContain("broken-test");
  });
});
