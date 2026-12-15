import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KnowledgeDB } from "../db.js";
import type { NodeRow } from "../types.js";
import { renderNodeMarkdown } from "../export.js";
import { readRefLines } from "../source-reader.js";
import { resolveFileRef } from "../provenance.js";
import { cleanupDir } from "./helpers/cleanup.js";

// План 43, Ф8 (W2.4): экранирование YAML-фронматтера, эллипсис child-сводок,
// честный truncated за EOF, resolveFileRef на путях с :lines и backslash.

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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-plan43-export-"));
  const db = new KnowledgeDB(path.join(tmpDir, "knowledge.db"));
  dbs.push(db);
  return db;
}

function row(partial: Partial<NodeRow> & { id: string; name: string; kind: string; summary: string }): NodeRow {
  return {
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

describe("export: фронматтер и child-сводки (план 43, Ф8; W2.4)", () => {
  it("X01 (K): многострочный why в informed_by экранируется — YAML остаётся валидным", () => {
    const node = row({ id: "x-node", name: "X", kind: "feature", summary: "хранит экспорт" });
    const md = renderNodeMarkdown(node, [
      { relation: "informed_by", to_id: "sup-1", description: "строка1\nстрока2" },
    ], []);
    // значение уходит в JSON-строку: перенос экранирован, фронматтер однострочный
    expect(md).toContain('why: "строка1\\nстрока2"');
    // прежняя сырая запись рвала YAML переносом внутри значения
    expect(md).not.toContain("why: строка1\nстрока2");
  });

  it("X02 (K): child-сводка 200 символов → эллипсис, длина ≤ 160 (RV-07)", () => {
    const db = newDb();
    const longSummary = "б".repeat(200);
    db.insertNode({ id: "parent-x", name: "Родитель", kind: "module", summary: "хранит детей" });
    db.insertNode({ id: "child-x", name: "Дитя", kind: "feature", summary: longSummary, parent_id: "parent-x" });

    const files = renderAllMarkdownDb(db);
    const parentFile = [...files.entries()].find(([rel]) => rel.includes("parent"))!;
    const childLine = parentFile[1].split("\n").find((l) => l.startsWith("- [["))!;
    const summaryPart = childLine.slice(childLine.indexOf("— ") + 2);
    expect(summaryPart.length).toBeLessThanOrEqual(160);
    expect(summaryPart.endsWith("…")).toBe(true);
  });
});

// renderAllMarkdown импортируется отдельно, чтобы assert-хелпер не тянул
// лишнего в другие тесты файла.
import { renderAllMarkdown as renderAllMarkdownDb } from "../export.js";

describe("source-reader: truncated за EOF (план 43, X03)", () => {
  it("X03 (K): диапазон 1-50 на 10-строчном файле → ok, 10 строк, truncated: true", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-plan43-reader-"));
    tmpDir = dir;
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src", "x.ts"),
      Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") + "\n",
      "utf8"
    );
    const result = readRefLines(dir, "src/x.ts:1-50", 200);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.lines).toHaveLength(10);
      expect(result.truncated).toBe(true);
    }
  });
});

describe("resolveFileRef (план 43, X04; R2-2)", () => {
  it("X04 (K): находит ref с :lines, с backslash и basename с подчёркиванием", () => {
    const db = newDb();
    db.insertNode({ id: "a-lines", name: "A", kind: "feature", summary: "хранит строки", file_refs: ["src/a.ts:10-20"] });
    db.insertNode({ id: "a-back", name: "A2", kind: "feature", summary: "хранит виндовые пути", file_refs: ["sub\\a.ts"] });
    db.insertNode({ id: "a-underscore", name: "A3", kind: "feature", summary: "хранит подчёркивание", file_refs: ["lib/my_file.ts"] });

    expect(resolveFileRef(db, "src/a.ts")?.id).toBe("a-lines");
    expect(resolveFileRef(db, "sub/a.ts")?.id).toBe("a-back");
    expect(resolveFileRef(db, "lib/my_file.ts")?.id).toBe("a-underscore");
    // тот же узел находится и через тот же ref с локатором
    expect(resolveFileRef(db, "src/a.ts:5")?.id).toBe("a-lines");
  });

  it("R2-2 (K): пустой и разделительный ref — undefined без скана таблицы", () => {
    const db = newDb();
    db.insertNode({ id: "plain", name: "P", kind: "feature", summary: "хранит пустые ref" });
    const spy = vi.spyOn(db, "execSqlAll");
    expect(resolveFileRef(db, "")).toBeUndefined();
    expect(resolveFileRef(db, "/")).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
