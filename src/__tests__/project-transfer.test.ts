import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { KnowledgeDB } from "../db.js";
import { runProject } from "../project-cli.js";
import { cleanupDir } from "./helpers/cleanup.js";

// План 46 §5 / S9, инварианты I11 и I12: push переносит полный граф проекта
// в общую базу (источник не меняется, повтор идемпотентен); pull выгружает
// только namespace проекта + памятки о межпроектных мостах, чужие узлы не
// копируются, foreign_key_check пуст.

let tmpDir: string | undefined;

function freshDir(): string {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-project-transfer-"));
  return tmpDir;
}

afterEach(async () => {
  if (tmpDir) await cleanupDir(tmpDir);
  tmpDir = undefined;
});

/** Проектная база «как до плана 46»: беспрефиксные узлы, ребро, слот, наблюдение. */
function seedProject(file: string): KnowledgeDB {
  const db = new KnowledgeDB(file);
  db.insertNode({
    id: "auth-module",
    name: "Auth Module",
    kind: "module",
    summary: "Token issuance, refresh rotation and session storage for the CLI login flow.",
  });
  db.insertNode({
    id: "auth-module/login-flow",
    name: "Login Flow",
    kind: "feature",
    summary: "Login flow steps stored under the auth module parent.",
  });
  db.insertEdge({
    from_id: "auth-module",
    to_id: "auth-module/login-flow",
    relation: "connects_to",
    description: "module owns feature",
  });
  db.setSlot("", "handoff", "auth-module");
  db.upsertNodeArtifact({
    node_id: "auth-module",
    kind: "file",
    ref: "src/auth.ts",
    digest: "a".repeat(64),
    prev_digest: null,
    size_bytes: 42,
    checked_at: "2026-12-25T00:00:00.000Z",
    changed_at: null,
    checked_by: "agent",
    repo_path: "",
  });
  return db;
}

describe("project push (S9.1, I11)", () => {
  it("pushes the full project graph into a shared db; re-push is idempotent", async () => {
    freshDir();
    const projectFile = path.join(tmpDir!, "project.db");
    seedProject(projectFile).close();
    const shared = path.join(tmpDir!, "shared.db");

    await runProject(["push", "--project", "kaeru", "--from", projectFile, "--into", shared]);

    const check = new KnowledgeDB(shared, { readonly: true });
    try {
      expect(check.getAllNodesRaw().map((n) => n.id).sort()).toEqual([
        "kaeru",
        "kaeru:auth-module",
        "kaeru:auth-module/login-flow",
      ]);
      // Внутреннее ребро переписано на префиксованные ID.
      const edges = check.execSqlAll(
        "SELECT from_id, to_id FROM edges WHERE removed_at IS NULL"
      ) as Array<{ from_id: string; to_id: string }>;
      expect(edges).toEqual([{ from_id: "kaeru:auth-module", to_id: "kaeru:auth-module/login-flow" }]);
      // Слот перевешен на ключ проекта.
      expect(check.execSqlAll("SELECT project, node_id FROM slots")).toEqual([
        { project: "kaeru", node_id: "kaeru:auth-module" },
      ]);
      // Наблюдение перенесено за узлом.
      expect(check.getNodeArtifacts("kaeru:auth-module")).toHaveLength(1);
      expect(check.execSqlAll("PRAGMA foreign_key_check")).toEqual([]);
    } finally {
      check.close();
    }

    // Повторный push: то же множество, без дублей и конфликтов.
    await runProject(["push", "--project", "kaeru", "--from", projectFile, "--into", shared]);
    const recheck = new KnowledgeDB(shared, { readonly: true });
    try {
      expect(recheck.getAllNodesRaw().map((n) => n.id).sort()).toEqual([
        "kaeru",
        "kaeru:auth-module",
        "kaeru:auth-module/login-flow",
      ]);
    } finally {
      recheck.close();
    }
  });
});

describe("project pull (S9.2, I12)", () => {
  it("pulls only the project namespace plus border memos; foreign nodes stay behind", async () => {
    freshDir();
    const projectFile = path.join(tmpDir!, "project.db");
    seedProject(projectFile).close();
    const shared = path.join(tmpDir!, "shared.db");
    await runProject(["push", "--project", "kaeru", "--from", projectFile, "--into", shared]);

    // Чужой узел и межпроектный мост дописываются в общую базу напрямую —
    // как это делает другой проект того же shared.db.
    const sharedRw = new KnowledgeDB(shared);
    try {
      sharedRw.insertNode({
        id: "megamemory:migration",
        name: "Migration Notes",
        kind: "decision",
        summary: "The megamemory-side migration analysis kaeru cites across the boundary.",
      });
      sharedRw.insertEdge({
        from_id: "kaeru:auth-module",
        to_id: "megamemory:migration",
        relation: "informed_by",
        description: "kaeru leans on megamemory analysis",
      });
    } finally {
      sharedRw.close();
    }

    // Чистая проектная база другой машины — цель pull.
    const target = path.join(tmpDir!, "target.db");
    new KnowledgeDB(target).close();

    // Детерминированный id памятки — та же формула, что в project-transfer.
    const memoId = `kaeru:cross-ref-${createHash("sha1")
      .update("kaeru:auth-module|informed_by|megamemory:migration")
      .digest("hex")
      .slice(0, 8)}`;

    await runProject(["pull", "--project", "kaeru", "--from", shared, "--into", target]);

    const check = new KnowledgeDB(target, { readonly: true });
    try {
      const ids = check.getAllNodesRaw().map((n) => n.id).sort();
      // Свой namespace целиком + ОДНА памятка о мосте; чужой узел не скопирован.
      expect(ids).toEqual(
        ["kaeru", "kaeru:auth-module", "kaeru:auth-module/login-flow", memoId].sort()
      );
      expect(ids.some((id) => id.startsWith("megamemory:"))).toBe(false);
      // Памятка ведёт ребром к локальному концу моста; чужой ID — только в тексте.
      const memo = check.getAllNodesRaw().find((n) => n.id === memoId)!;
      expect(memo.summary).toContain("megamemory:migration");
      const memoEdges = check.execSqlAll(
        "SELECT from_id, to_id, relation FROM edges WHERE removed_at IS NULL ORDER BY from_id"
      ) as Array<{ from_id: string; to_id: string; relation: string }>;
      expect(memoEdges.some((e) => e.from_id === memoId && e.to_id === "kaeru:auth-module")).toBe(true);
      // Никакого ребра прямо на чужой узел нет.
      expect(memoEdges.some((e) => e.to_id === "megamemory:migration")).toBe(false);
      // Слот и наблюдение проекта приехали.
      expect(check.execSqlAll("SELECT project, node_id FROM slots")).toEqual([
        { project: "kaeru", node_id: "kaeru:auth-module" },
      ]);
      expect(check.getNodeArtifacts("kaeru:auth-module")).toHaveLength(1);
      expect(check.execSqlAll("PRAGMA foreign_key_check")).toEqual([]);
    } finally {
      check.close();
    }

    // Повторный pull идемпотентен: ни дублей узлов, ни дублей pointer-рёбер.
    await runProject(["pull", "--project", "kaeru", "--from", shared, "--into", target]);
    const recheck = new KnowledgeDB(target, { readonly: true });
    try {
      expect(recheck.getAllNodesRaw().map((n) => n.id).sort()).toEqual(
        ["kaeru", "kaeru:auth-module", "kaeru:auth-module/login-flow", memoId].sort()
      );
      expect(
        recheck.execSqlAll("SELECT 1 FROM edges WHERE from_id = ?", memoId) as unknown[]
      ).toHaveLength(1);
    } finally {
      recheck.close();
    }
  });

  it("local node versions win over differing shared content and are counted", async () => {
    freshDir();
    const projectFile = path.join(tmpDir!, "project.db");
    seedProject(projectFile).close();
    const shared = path.join(tmpDir!, "shared.db");
    await runProject(["push", "--project", "kaeru", "--from", projectFile, "--into", shared]);

    const target = path.join(tmpDir!, "target.db");
    new KnowledgeDB(target).close();
    await runProject(["pull", "--project", "kaeru", "--from", shared, "--into", target]);

    // Локальная правка узла после первого pull.
    const targetRw = new KnowledgeDB(target);
    try {
      targetRw.execSqlRun(
        "UPDATE nodes SET summary = ? WHERE id = ?",
        "Local rewrite: the auth module moved to plugin-based token issuance.",
        "kaeru:auth-module"
      );
    } finally {
      targetRw.close();
    }

    await runProject(["pull", "--project", "kaeru", "--from", shared, "--into", target]);
    const check = new KnowledgeDB(target, { readonly: true });
    try {
      // Локальная версия сохранилась (pull не переписывает существующие узлы).
      expect(check.getNode("kaeru:auth-module")?.summary).toContain("Local rewrite");
    } finally {
      check.close();
    }
  });
});
