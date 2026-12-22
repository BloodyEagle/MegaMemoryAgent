import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "libsql";
import { afterEach, describe, expect, it } from "vitest";
import { KnowledgeDB, SCHEMA_VERSION } from "../db.js";
import { writeProjectHooksConfig } from "../hooks-config.js";
import { snapshotDb } from "../migrate.js";
import { resolveSyncPaths, syncHookRun, syncPull, syncPush, syncStatus } from "../sync.js";
import { syncInit } from "../sync-init.js";
import { cleanupDir } from "./helpers/cleanup.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "mm-sync-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[], allowFail = false): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    timeout: 30_000,
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Sync Test",
      GIT_AUTHOR_EMAIL: "sync@test.local",
      GIT_COMMITTER_NAME: "Sync Test",
      GIT_COMMITTER_EMAIL: "sync@test.local",
    },
  });
  if (res.error) throw res.error;
  if (!allowFail && res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr}`);
  }
  return { status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function createTwoClones(): { root: string; bare: string; cloneA: string; cloneB: string } {
  const root = makeTempDir("mm-sync-clones-");
  const bare = path.join(root, "remote.git");
  const cloneA = path.join(root, "clone-a");
  const cloneB = path.join(root, "clone-b");
  git(root, ["init", "--bare", bare]);
  git(root, ["clone", bare, cloneA]);
  git(cloneA, ["config", "user.name", "Machine A"]);
  git(cloneA, ["config", "user.email", "a@test.local"]);
  fs.writeFileSync(path.join(cloneA, "README.md"), "init\n");
  git(cloneA, ["add", "README.md"]);
  git(cloneA, ["commit", "-m", "init"]);
  git(cloneA, ["push", "-u", "origin", "HEAD"]);

  git(root, ["clone", bare, cloneB]);
  git(cloneB, ["config", "user.name", "Machine B"]);
  git(cloneB, ["config", "user.email", "b@test.local"]);
  return { root, bare, cloneA, cloneB };
}

function insertNode(dbPath: string, id: string, name: string, summary: string): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new KnowledgeDB(dbPath);
  try {
    db.insertNode({
      id,
      name,
      kind: "feature",
      summary,
      why: "test",
      file_refs: null,
      parent_id: null,
      created_by_task: null,
      embedding: null,
    });
  } finally {
    db.close();
  }
}

function updateNodeSummary(dbPath: string, id: string, summary: string): void {
  const db = new KnowledgeDB(dbPath);
  try {
    db.updateNode(id, { summary });
  } finally {
    db.close();
  }
}

function readNodeSummaries(dbPath: string): Map<string, string> {
  const db = new KnowledgeDB(dbPath, { readonly: true });
  try {
    const rows = db.execSqlAll("SELECT id, summary FROM nodes WHERE removed_at IS NULL") as Array<{
      id: string;
      summary: string;
    }>;
    return new Map(rows.map((r) => [r.id, r.summary]));
  } finally {
    db.close();
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await cleanupDir(tempDirs.pop()!);
  }
});

describe("sync pull/push/status (Plan 44 S3)", () => {
  it("1. A init+push+commit -> B clone+init+pull keeps both A nodes and B pre-existing local nodes", async () => {
    const { cloneA, cloneB } = createTwoClones();
    const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
    const dbB = path.join(cloneB, ".megamemory", "knowledge.db");

    insertNode(dbA, "node-a", "Node A", "From machine A");
    syncInit({ repoPath: cloneA });
    git(cloneA, ["add", ".gitignore", ".gitattributes", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "chore: init sync"]);
    git(cloneA, ["push"]);

    // B has a local node created before pulling A's shared.db
    insertNode(dbB, "node-b", "Node B", "Local on B before pull");
    git(cloneB, ["pull"]);
    syncInit({ repoPath: cloneB });
    const pullRes = await syncPull({ dbPath: dbB });

    expect(pullRes.action).toBe("applied");
    const summariesB = readNodeSummaries(dbB);
    expect(summariesB.get("node-a")).toBe("From machine A");
    expect(summariesB.get("node-b")).toBe("Local on B before pull");
  });

  it("2. pull when shared == base is a no-op with no backup and no write", async () => {
    const dir = makeTempDir("mm-sync-noop-");
    const livePath = path.join(dir, ".megamemory", "knowledge.db");
    const paths = resolveSyncPaths(livePath);

    insertNode(livePath, "n1", "N1", "Initial");
    syncPush({ dbPath: livePath });

    const res = await syncPull({ dbPath: livePath });
    expect(res.action).toBe("up_to_date");
    expect(fs.existsSync(paths.backupsDir)).toBe(false);
  });

  it("3. push refuses when shared != base; succeeds after pull and strips timeline/usage", async () => {
    const { cloneA, cloneB } = createTwoClones();
    const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
    const dbB = path.join(cloneB, ".megamemory", "knowledge.db");

    insertNode(dbA, "n1", "N1", "v1");
    syncPush({ dbPath: dbA });
    git(cloneA, ["add", "-f", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "share v1"]);
    git(cloneA, ["push"]);

    git(cloneB, ["pull"]);
    await syncPull({ dbPath: dbB });

    // A updates and pushes v2
    updateNodeSummary(dbA, "n1", "v2");
    syncPush({ dbPath: dbA });
    git(cloneA, ["add", "-f", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "share v2"]);
    git(cloneA, ["push"]);

    // B fetches v2 into shared.db without running sync pull
    git(cloneB, ["pull"]);
    // Add telemetry rows to B live DB to verify they are stripped on push
    const rawB = new Database(dbB);
    try {
      rawB.exec(
        "CREATE TABLE IF NOT EXISTS usage (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT DEFAULT (datetime('now')), "
        + "tool TEXT NOT NULL, query TEXT, nodes INTEGER NOT NULL, returned_chars INTEGER NOT NULL, returned_tokens INTEGER NOT NULL)",
      );
      rawB.exec(
        "INSERT INTO timeline(tool, params, result_summary, is_write, is_error, affected_ids) "
        + "VALUES ('understand', '{}', 'ok', 0, 0, '[]')",
      );
      rawB.exec(
        "INSERT INTO usage(tool, query, nodes, returned_chars, returned_tokens) "
        + "VALUES ('understand', 'q', 1, 10, 3)",
      );
    } finally {
      rawB.close();
    }

    expect(() => syncPush({ dbPath: dbB })).toThrow(/sync pull/);

    const pullRes = await syncPull({ dbPath: dbB });
    expect(pullRes.action).toBe("applied");

    const pushRes = syncPush({ dbPath: dbB });
    expect(pushRes.action).toBe("pushed");

    // Verify shared.db has 0 rows in timeline and usage
    const sharedRaw = new Database(resolveSyncPaths(dbB).sharedPath, { readonly: true, fileMustExist: true });
    try {
      const tl = (sharedRaw.prepare("SELECT COUNT(*) AS n FROM timeline").get() as { n: number }).n;
      const us = (sharedRaw.prepare("SELECT COUNT(*) AS n FROM usage").get() as { n: number }).n;
      expect(tl).toBe(0);
      expect(us).toBe(0);
    } finally {
      sharedRaw.close();
    }
  });

  it("4. full roundtrip A push -> B pull -> B push -> A pull produces zero false conflicts", async () => {
    const { cloneA, cloneB } = createTwoClones();
    const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
    const dbB = path.join(cloneB, ".megamemory", "knowledge.db");

    insertNode(dbA, "shared-node", "Shared", "v1");
    syncPush({ dbPath: dbA });
    git(cloneA, ["add", "-f", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "a1"]);
    git(cloneA, ["push"]);

    git(cloneB, ["pull"]);
    await syncPull({ dbPath: dbB });

    // B edits shared-node and adds node-b
    updateNodeSummary(dbB, "shared-node", "v2-by-B");
    insertNode(dbB, "node-b", "Node B", "added by B");
    syncPush({ dbPath: dbB });
    git(cloneB, ["add", "-f", ".megamemory/shared.db"]);
    git(cloneB, ["commit", "-m", "b1"]);
    git(cloneB, ["push"]);

    // A adds its own independent node-a, then pulls B's changes
    insertNode(dbA, "node-a", "Node A", "added by A");
    git(cloneA, ["pull"]);
    const pullA = await syncPull({ dbPath: dbA });
    expect(pullA.action).toBe("applied");
    expect(pullA.merge?.conceptConflicts).toBe(0);
    expect(pullA.merge?.edgeConflicts).toBe(0);

    const mapA = readNodeSummaries(dbA);
    expect(mapA.get("shared-node")).toBe("v2-by-B");
    expect(mapA.get("node-a")).toBe("added by A");
    expect(mapA.get("node-b")).toBe("added by B");
  });

  it("5. true conflict creates merge_group visible to conflicts query", async () => {
    const { cloneA, cloneB } = createTwoClones();
    const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
    const dbB = path.join(cloneB, ".megamemory", "knowledge.db");

    insertNode(dbA, "c1", "Conflict Node", "base summary");
    syncPush({ dbPath: dbA });
    git(cloneA, ["add", "-f", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "base"]);
    git(cloneA, ["push"]);

    git(cloneB, ["pull"]);
    await syncPull({ dbPath: dbB });

    // Both A and B edit c1 differently
    updateNodeSummary(dbA, "c1", "A summary");
    syncPush({ dbPath: dbA });
    git(cloneA, ["add", "-f", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "A edit"]);
    git(cloneA, ["push"]);

    updateNodeSummary(dbB, "c1", "B summary");
    git(cloneB, ["pull"]);
    const pullB = await syncPull({ dbPath: dbB });

    expect(pullB.action).toBe("applied");
    expect(pullB.merge?.conceptConflicts).toBe(1);

    const statusB = syncStatus(dbB, cloneB);
    expect(statusB.unresolvedConflicts).toBe(1);
  });

  it("6. --dry-run reports plan without modifying live DB, base.db, or creating backups", async () => {
    const dir = makeTempDir("mm-sync-dryrun-");
    const livePath = path.join(dir, ".megamemory", "knowledge.db");
    const paths = resolveSyncPaths(livePath);

    insertNode(livePath, "local-1", "Local 1", "stays");
    const remoteSource = path.join(dir, "remote.db");
    insertNode(remoteSource, "remote-1", "Remote 1", "incoming");
    snapshotDb(remoteSource, paths.sharedPath);

    const res = await syncPull({ dbPath: livePath, dryRun: true });
    expect(res.action).toBe("dry_run");
    expect(res.plan?.inserted).toBeGreaterThan(0);
    expect(fs.existsSync(paths.basePath)).toBe(false);
    expect(fs.existsSync(paths.backupsDir)).toBe(false);

    const summaries = readNodeSummaries(livePath);
    expect(summaries.has("remote-1")).toBe(false);
    expect(summaries.get("local-1")).toBe("stays");
  });

  it("7. refuses when shared.db schema is older or newer, leaving live DB untouched", async () => {
    const dir = makeTempDir("mm-sync-schema-");
    const livePath = path.join(dir, ".megamemory", "knowledge.db");
    const paths = resolveSyncPaths(livePath);

    insertNode(livePath, "keep", "Keep", "untouched");
    syncPush({ dbPath: livePath });

    // Older schema
    const oldDb = new Database(paths.sharedPath);
    oldDb.pragma(`user_version = ${SCHEMA_VERSION - 1}`);
    oldDb.close();
    await expect(syncPull({ dbPath: livePath })).rejects.toThrow(/старее/);

    // Newer schema
    const newDb = new Database(paths.sharedPath);
    newDb.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    newDb.close();
    await expect(syncPull({ dbPath: livePath })).rejects.toThrow(/новее/);

    expect(readNodeSummaries(livePath).get("keep")).toBe("untouched");
  });

  it("8. --resolve-conflict handles git conflict on shared.db in both merge and rebase flows", async () => {
    for (const mode of ["merge", "rebase"] as const) {
      const { cloneA, cloneB } = createTwoClones();
      const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
      const dbB = path.join(cloneB, ".megamemory", "knowledge.db");

      insertNode(dbA, "base-node", "Base", "initial");
      syncPush({ dbPath: dbA });
      git(cloneA, ["add", "-f", ".megamemory/shared.db"]);
      git(cloneA, ["commit", "-m", "base shared"]);
      git(cloneA, ["push"]);

      git(cloneB, ["pull"]);
      await syncPull({ dbPath: dbB });

      // A adds node-a and pushes
      insertNode(dbA, "node-a", "Node A", "from A");
      syncPush({ dbPath: dbA });
      git(cloneA, ["add", "-f", ".megamemory/shared.db"]);
      git(cloneA, ["commit", "-m", "A commit"]);
      git(cloneA, ["push"]);

      // B adds node-b, pushes to shared.db, and commits locally (divergent branch)
      insertNode(dbB, "node-b", "Node B", "from B");
      syncPush({ dbPath: dbB });
      git(cloneB, ["add", "-f", ".megamemory/shared.db"]);
      git(cloneB, ["commit", "-m", "B commit"]);

      // Trigger binary conflict on shared.db
      const pullArgs = mode === "rebase" ? ["pull", "--rebase"] : ["pull", "--no-rebase"];
      const gitRes = git(cloneB, pullArgs, true);
      expect(gitRes.status).not.toBe(0);

      const resolved = await syncPull({ dbPath: dbB, repoPath: cloneB, resolveConflict: true });
      expect(resolved.action).toBe("conflict_resolved");

      const mapB = readNodeSummaries(dbB);
      expect(mapB.get("base-node")).toBe("initial");
      expect(mapB.get("node-a")).toBe("from A");
      expect(mapB.get("node-b")).toBe("from B");
    }
  });

  it("9. --adopt-base updates base.db from shared.db without touching live DB", async () => {
    const dir = makeTempDir("mm-sync-adopt-");
    const livePath = path.join(dir, ".megamemory", "knowledge.db");
    const paths = resolveSyncPaths(livePath);

    insertNode(livePath, "n1", "N1", "local-version");
    const sharedSrc = path.join(dir, "shared-src.db");
    insertNode(sharedSrc, "n1", "N1", "shared-version");
    snapshotDb(sharedSrc, paths.sharedPath);

    const res = await syncPull({ dbPath: livePath, adoptBase: true });
    expect(res.action).toBe("adopted");
    expect(res.divergedNodes).toBe(1);
    expect(fs.existsSync(paths.basePath)).toBe(true);
    expect(readNodeSummaries(livePath).get("n1")).toBe("local-version");
    expect(readNodeSummaries(paths.basePath).get("n1")).toBe("shared-version");
  });

  it("10. fresh clone without live DB: pull creates live DB via startup path and populates it", async () => {
    const dir = makeTempDir("mm-sync-fresh-");
    const livePath = path.join(dir, ".megamemory", "knowledge.db");
    const paths = resolveSyncPaths(livePath);
    fs.mkdirSync(paths.dir, { recursive: true });

    const src = path.join(dir, "src.db");
    insertNode(src, "fresh-1", "Fresh 1", "from shared");
    snapshotDb(src, paths.sharedPath);

    expect(fs.existsSync(livePath)).toBe(false);
    const res = await syncPull({ dbPath: livePath });
    expect(res.action).toBe("applied");
    expect(fs.existsSync(livePath)).toBe(true);
    expect(readNodeSummaries(livePath).get("fresh-1")).toBe("from shared");
  });

  it("11. status is strictly read-only and writes nothing to live DB", () => {
    const dir = makeTempDir("mm-sync-status-");
    const livePath = path.join(dir, ".megamemory", "knowledge.db");
    insertNode(livePath, "s1", "Status Node", "ok");
    syncPush({ dbPath: livePath });

    const readCounters = () => {
      const db = new Database(livePath, { readonly: true, fileMustExist: true });
      try {
        const hasUsage = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage'").get();
        return {
          tl: (db.prepare("SELECT COUNT(*) AS n FROM timeline").get() as { n: number }).n,
          us: hasUsage ? (db.prepare("SELECT COUNT(*) AS n FROM usage").get() as { n: number }).n : 0,
          meta: db.prepare("SELECT key, value FROM meta ORDER BY key").all(),
        };
      } finally {
        db.close();
      }
    };
    const countBefore = readCounters();

    const report = syncStatus(livePath);
    expect(report.exists.live).toBe(true);
    expect(report.exists.shared).toBe(true);
    expect(report.exists.base).toBe(true);

    const countAfter = readCounters();
    expect(countAfter).toEqual(countBefore);
  });

  it("12. refuses with SQLITE_BUSY error when another writer holds an open transaction, keeping writer data intact", async () => {
    const dir = makeTempDir("mm-sync-busy-");
    const livePath = path.join(dir, ".megamemory", "knowledge.db");
    const paths = resolveSyncPaths(livePath);

    insertNode(livePath, "existing", "Existing", "v1");
    const src = path.join(dir, "src.db");
    insertNode(src, "incoming", "Incoming", "from remote");
    snapshotDb(src, paths.sharedPath);

    const writer = new Database(livePath);
    writer.pragma("journal_mode = WAL");
    writer.exec("BEGIN IMMEDIATE");
    writer
      .prepare("UPDATE nodes SET summary = ? WHERE id = ?")
      .run("writer-uncommitted-then-committed", "existing");

    try {
      await expect(syncPull({ dbPath: livePath })).rejects.toThrow(/SQLITE_BUSY|занята/);
      writer.exec("COMMIT");
    } finally {
      writer.close();
    }

    const map = readNodeSummaries(livePath);
    expect(map.get("existing")).toBe("writer-uncommitted-then-committed");
    expect(map.has("incoming")).toBe(false);
  }, 60_000);

  it("13. P0-1: --resolve-conflict uses git stage :1: ancestor — preserves local edits and detects true conflicts", async () => {
    // Subcase A: B edits existing node X while A adds Z (leaving X unchanged) -> B's edit X="vB" must survive!
    {
      const { cloneA, cloneB } = createTwoClones();
      const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
      const dbB = path.join(cloneB, ".megamemory", "knowledge.db");

      insertNode(dbA, "x", "Node X", "v0");
      syncPush({ dbPath: dbA });
      git(cloneA, ["add", "-f", ".megamemory/shared.db"]);
      git(cloneA, ["commit", "-m", "base"]);
      git(cloneA, ["push"]);

      git(cloneB, ["pull"]);
      await syncPull({ dbPath: dbB });

      // A adds Z without touching X
      insertNode(dbA, "z", "Node Z", "fromA");
      syncPush({ dbPath: dbA });
      git(cloneA, ["add", "-f", ".megamemory/shared.db"]);
      git(cloneA, ["commit", "-m", "A adds Z"]);
      git(cloneA, ["push"]);

      // B edits X -> "vB" and pushes to shared.db
      updateNodeSummary(dbB, "x", "vB");
      syncPush({ dbPath: dbB });
      git(cloneB, ["add", "-f", ".megamemory/shared.db"]);
      git(cloneB, ["commit", "-m", "B edits X"]);

      const pullRes = git(cloneB, ["pull", "--no-rebase"], true);
      expect(pullRes.status).not.toBe(0);

      const resolved = await syncPull({ dbPath: dbB, repoPath: cloneB, resolveConflict: true });
      expect(resolved.action).toBe("conflict_resolved");
      expect(resolved.merge?.conceptConflicts).toBe(0);

      const mapB = readNodeSummaries(dbB);
      expect(mapB.get("x")).toBe("vB");
      expect(mapB.get("z")).toBe("fromA");
    }

    // Subcase B: Both A and B edit X differently -> must create a real conflict group (I6)
    {
      const { cloneA, cloneB } = createTwoClones();
      const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
      const dbB = path.join(cloneB, ".megamemory", "knowledge.db");

      insertNode(dbA, "x", "Node X", "v0");
      syncPush({ dbPath: dbA });
      git(cloneA, ["add", "-f", ".megamemory/shared.db"]);
      git(cloneA, ["commit", "-m", "base"]);
      git(cloneA, ["push"]);

      git(cloneB, ["pull"]);
      await syncPull({ dbPath: dbB });

      updateNodeSummary(dbA, "x", "vA");
      syncPush({ dbPath: dbA });
      git(cloneA, ["add", "-f", ".megamemory/shared.db"]);
      git(cloneA, ["commit", "-m", "A edits X"]);
      git(cloneA, ["push"]);

      updateNodeSummary(dbB, "x", "vB");
      syncPush({ dbPath: dbB });
      git(cloneB, ["add", "-f", ".megamemory/shared.db"]);
      git(cloneB, ["commit", "-m", "B edits X"]);

      const pullRes = git(cloneB, ["pull", "--rebase"], true);
      expect(pullRes.status).not.toBe(0);

      const resolved = await syncPull({ dbPath: dbB, repoPath: cloneB, resolveConflict: true });
      expect(resolved.action).toBe("conflict_resolved");
      expect(resolved.merge?.conceptConflicts).toBe(1);
    }
  });

  it("14. P0-2 & I5: sync pull preserves local embedding_generation/nodes_vec and never writes to live.meta", async () => {
    const dir = makeTempDir("mm-sync-vec-i5-");
    const livePath = path.join(dir, ".megamemory", "knowledge.db");
    const paths = resolveSyncPaths(livePath);

    // Seed live DB with a vector-indexed node
    fs.mkdirSync(paths.dir, { recursive: true });
    const live = new KnowledgeDB(livePath);
    const gen = live.beginVectorGeneration({
      model: "test-model",
      profile: JSON.stringify({ model: "test-model", dim: 4 }),
      dim: 4,
    });
    live.insertNode({
      id: "local-vec",
      name: "Local Vec",
      kind: "feature",
      summary: "indexed locally",
      why: "test",
      file_refs: null,
      parent_id: null,
      created_by_task: null,
      embedding: null,
    });
    const vecBuf = Buffer.from(new Float32Array([1, 0, 0, 0]).buffer);
    live.publishNodeEmbedding(
      { ...gen, id: "local-vec", name: "Local Vec", kind: "feature", summary: "indexed locally" },
      vecBuf,
    );
    const metaBefore = live.execSqlAll("SELECT key, value FROM meta ORDER BY key");
    live.close();

    // Push initial state to establish base.db, then create a remote shared.db with one new node
    syncPush({ dbPath: livePath });
    const remotePath = path.join(dir, "remote.db");
    const remoteSnap = path.join(dir, "remote-snap.db");
    snapshotDb(paths.sharedPath, remotePath);
    insertNode(remotePath, "remote-new", "Remote New", "added remotely");
    snapshotDb(remotePath, remoteSnap);
    fs.copyFileSync(remoteSnap, paths.sharedPath);

    const res = await syncPull({ dbPath: livePath });
    expect(res.action).toBe("applied");

    const liveAfter = new KnowledgeDB(livePath, { readonly: true });
    try {
      const node = liveAfter.getNode("local-vec");
      expect(node?.embedding_generation).toBe(gen.generation);
      const topK = liveAfter.vectorTopK(JSON.stringify([1, 0, 0, 0]), 5);
      expect(topK?.some((r) => r.id === "local-vec")).toBe(true);
      const metaAfter = liveAfter.execSqlAll("SELECT key, value FROM meta ORDER BY key");
      expect(metaAfter).toEqual(metaBefore);
    } finally {
      liveAfter.close();
    }
  });

  it("15. Plan 45 S2a: syncHookRun is a no-op when group disabled, no-op when unconfigured, and validates save/push/merge contracts", async () => {
    const dir = makeTempDir("mm-sync-hookrun-");
    git(dir, ["init"]);
    git(dir, ["config", "user.name", "T"]);
    git(dir, ["config", "user.email", "t@local"]);
    const livePath = path.join(dir, ".megamemory", "knowledge.db");

    // 1) Disabled by default (no config file) -> disabled for all 3 groups
    expect((await syncHookRun({ group: "save", dbPath: livePath, repoPath: dir })).action).toBe("disabled");
    expect((await syncHookRun({ group: "merge", dbPath: livePath, repoPath: dir })).action).toBe("disabled");
    expect((await syncHookRun({ group: "push", dbPath: livePath, repoPath: dir })).action).toBe("disabled");

    // 2) Enabled in config, but no live DB and no shared DB -> graceful no-ops
    writeProjectHooksConfig(livePath, { save: true, merge: true, push: true });
    expect((await syncHookRun({ group: "save", dbPath: livePath, repoPath: dir })).action).toBe("no_live_db");
    expect((await syncHookRun({ group: "push", dbPath: livePath, repoPath: dir })).action).toBe("not_configured");
    const mergeEmpty = await syncHookRun({ group: "merge", dbPath: livePath, repoPath: dir });
    expect(mergeEmpty.action).toBe("pulled");
    expect(mergeEmpty.pullResult?.action).toBe("not_configured");

    // 3) Live DB exists but sync not configured (no shared.db, no .gitignore block) -> save is not_configured
    insertNode(livePath, "n1", "N1", "v1");
    expect((await syncHookRun({ group: "save", dbPath: livePath, repoPath: dir })).action).toBe("not_configured");

    // 4) Configure sync, commit shared.db -> push is clean, save is up_to_date
    syncInit({ repoPath: dir });
    git(dir, ["add", ".gitignore", ".gitattributes", ".megamemory/shared.db"]);
    git(dir, ["commit", "-m", "init sync"]);
    expect((await syncHookRun({ group: "save", dbPath: livePath, repoPath: dir })).action).toBe("up_to_date");
    expect((await syncHookRun({ group: "push", dbPath: livePath, repoPath: dir })).action).toBe("clean");

    // 5) Modify live DB -> push rejects, save snapshots and stages shared.db
    insertNode(livePath, "n2", "N2", "v2");
    await expect(syncHookRun({ group: "push", dbPath: livePath, repoPath: dir })).rejects.toThrow(/неопубликованные знания/);
    const saved = await syncHookRun({ group: "save", dbPath: livePath, repoPath: dir });
    expect(saved.action).toBe("saved_and_staged");
    expect(saved.sharedPath).toBe(".megamemory/shared.db");

    // Shared.db is staged but not committed yet -> push rejects
    await expect(syncHookRun({ group: "push", dbPath: livePath, repoPath: dir })).rejects.toThrow(/не закоммичен/);
    git(dir, ["commit", "-m", "commit shared"]);
    expect((await syncHookRun({ group: "push", dbPath: livePath, repoPath: dir })).action).toBe("clean");
  });
});
