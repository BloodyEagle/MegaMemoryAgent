import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KnowledgeDB } from "../db.js";
import { runProject } from "../project-cli.js";
import { projectKeyFromConfig, writeProjectKeyConfig } from "../project-key.js";
import { cleanupDir } from "./helpers/cleanup.js";

// План 46 §5 / S7, инварианты I5 (merge-часть), I7, I9: перелив двух
// независимых проектных баз с одинаковыми именами в одну общую.

let tmpDir: string | undefined;

function freshDir(): string {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-project-import-"));
  return tmpDir;
}

afterEach(async () => {
  if (tmpDir) await cleanupDir(tmpDir);
  tmpDir = undefined;
});

/** Фикстура проектной базы: два узла (модуль + ребёнок), ребро, слот без проекта. */
function seedProjectDb(file: string): KnowledgeDB {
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
  return db;
}

function sharedFile(): string {
  return path.join(tmpDir!, "shared.db");
}

describe("project import (план 46 S7)", () => {
  it("I9: two same-named project bases merge into one shared db, 0 conflicts", async () => {
    freshDir();
    seedProjectDb(path.join(tmpDir!, "a.db")).close();
    seedProjectDb(path.join(tmpDir!, "b.db")).close();

    const shared = sharedFile();
    await runProject(["import", path.join(tmpDir!, "a.db"), "--key", "kaeru", "--into", shared]);
    await runProject(["import", path.join(tmpDir!, "b.db"), "--key", "megamemory", "--into", shared]);

    const check = new KnowledgeDB(shared, { readonly: true });
    try {
      const ids = check.getAllNodesRaw().map((n) => n.id).sort();
      expect(ids).toEqual([
        "kaeru",
        "kaeru:auth-module",
        "kaeru:auth-module/login-flow",
        "megamemory",
        "megamemory:auth-module",
        "megamemory:auth-module/login-flow",
      ]);
      // Рёбра переписаны на новые ID.
      const edges = check.execSqlAll(
        "SELECT from_id, to_id FROM edges WHERE removed_at IS NULL ORDER BY from_id"
      ) as Array<{ from_id: string; to_id: string }>;
      expect(edges).toEqual([
        { from_id: "kaeru:auth-module", to_id: "kaeru:auth-module/login-flow" },
        { from_id: "megamemory:auth-module", to_id: "megamemory:auth-module/login-flow" },
      ]);
      // I5: слоты двух проектов живут рядом, каждый в своём скопе.
      const slots = check.execSqlAll(
        "SELECT project, role, node_id FROM slots ORDER BY project"
      ) as Array<{ project: string; role: string; node_id: string }>;
      expect(slots).toEqual([
        { project: "kaeru", role: "handoff", node_id: "kaeru:auth-module" },
        { project: "megamemory", role: "handoff", node_id: "megamemory:auth-module" },
      ]);
      // Приёмка I9: целостность ссылок.
      expect(check.execSqlAll("PRAGMA foreign_key_check")).toEqual([]);
    } finally {
      check.close();
    }
  });

  it("re-import is idempotent: same node set, no duplicates", async () => {
    freshDir();
    seedProjectDb(path.join(tmpDir!, "a.db")).close();
    const shared = sharedFile();
    await runProject(["import", path.join(tmpDir!, "a.db"), "--key", "kaeru", "--into", shared]);
    const firstDb = new KnowledgeDB(shared, { readonly: true });
    const first = firstDb.getAllNodesRaw().map((n) => n.id).sort();
    firstDb.close();

    await runProject(["import", path.join(tmpDir!, "a.db"), "--key", "kaeru", "--into", shared]);
    const check = new KnowledgeDB(shared, { readonly: true });
    try {
      expect(check.getAllNodesRaw().map((n) => n.id).sort()).toEqual(first);
      expect(check.getAllNodesRaw().filter((n) => n.id.startsWith("kaeru:")).length).toBe(2);
    } finally {
      check.close();
    }
  });

  it("--dry-run prints counts and writes nothing", async () => {
    freshDir();
    seedProjectDb(path.join(tmpDir!, "a.db")).close();
    const shared = sharedFile();
    await runProject(["import", path.join(tmpDir!, "a.db"), "--key", "kaeru", "--into", shared, "--dry-run"]);
    expect(fs.existsSync(shared)).toBe(false);
  });

  it("source db is not modified by import", async () => {
    freshDir();
    seedProjectDb(path.join(tmpDir!, "a.db")).close();
    const before = fs.readFileSync(path.join(tmpDir!, "a.db"));
    const shared = sharedFile();
    await runProject(["import", path.join(tmpDir!, "a.db"), "--key", "kaeru", "--into", shared]);
    const after = fs.readFileSync(path.join(tmpDir!, "a.db"));
    expect(after.equals(before)).toBe(true);
  });

  it("old-schema source refuses the import before any write", async () => {
    freshDir();
    const old = new KnowledgeDB(path.join(tmpDir!, "old.db"), { autoMigrate: false });
    old.execSql("CREATE TABLE nodes (id TEXT PRIMARY KEY, name TEXT)");
    old.execSql("PRAGMA user_version = 1");
    old.close();
    const shared = sharedFile();
    // CLI отказывает с exit 1 (версия схемы источника != SCHEMA_VERSION);
    // process.exit в тестовом процессе подменяется явным броском.
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code ?? 0}`);
    }) as never);
    try {
      await expect(
        runProject(["import", path.join(tmpDir!, "old.db"), "--key", "kaeru", "--into", shared])
      ).rejects.toThrow("EXIT:1");
    } finally {
      exitSpy.mockRestore();
    }
    expect(fs.existsSync(shared)).toBe(false);
  });

  it("project init writes config key, keeps expiry section, creates the root node", async () => {
    freshDir();
    const dbPath = path.join(tmpDir!, "p.db");
    new KnowledgeDB(dbPath).close();
    fs.writeFileSync(
      path.join(tmpDir!, "megamemory.config.json"),
      JSON.stringify({ expiry: { journal_days: 7 } }),
      "utf-8"
    );
    await runProject(["init", "kaeru", "--db", dbPath]);
    expect(projectKeyFromConfig(dbPath)).toBe("kaeru");
    const parsed = JSON.parse(
      fs.readFileSync(path.join(tmpDir!, "megamemory.config.json"), "utf-8")
    ) as { expiry?: { journal_days?: number }; project?: { key?: string } };
    expect(parsed.expiry?.journal_days).toBe(7);
    const check = new KnowledgeDB(dbPath, { readonly: true });
    expect(check.getNode("kaeru")?.kind).toBe("module");
    check.close();

    // Повторный init не дублирует корень.
    await runProject(["init", "kaeru", "--db", dbPath]);
    const recount = new KnowledgeDB(dbPath, { readonly: true });
    expect(recount.getAllNodesRaw().filter((n) => n.id === "kaeru")).toHaveLength(1);
    recount.close();
  });

  it("writeProjectKeyConfig co-exists with hooks section (I7)", async () => {
    freshDir();
    const dbPath = path.join(tmpDir!, "p.db");
    fs.writeFileSync(
      path.join(tmpDir!, "megamemory.config.json"),
      JSON.stringify({ hooks: { save: true, commit_msg: false } }),
      "utf-8"
    );
    writeProjectKeyConfig(dbPath, "omniroute");
    const parsed = JSON.parse(
      fs.readFileSync(path.join(tmpDir!, "megamemory.config.json"), "utf-8")
    ) as { hooks?: Record<string, unknown>; project?: { key?: string } };
    expect(parsed.hooks?.save).toBe(true);
    expect(parsed.hooks?.commit_msg).toBe(false);
    expect(parsed.project?.key).toBe("omniroute");
  });
});
