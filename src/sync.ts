import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "libsql";
import { autoMigrateIfNeeded, openStartupDatabase } from "./auto-migrate.js";
import { KnowledgeDB, SCHEMA_VERSION } from "./db.js";
import { readProjectHooksConfig, type SyncHookGroup } from "./hooks-config.js";
import { MergeEngine } from "./merge.js";
import { snapshotDb } from "./migrate.js";
import {
  applyIntoLive,
  contentEquals,
  KNOWLEDGE_TABLES,
  replaceKnowledge,
  rowsEqual,
  type ApplyResult,
} from "./sync-apply.js";
import type { MergeResult } from "./types.js";

const SYNC_SHA_META_KEY = "sync_shared_sha256";
const SYNC_BACKUP_PREFIX = "pre-sync-";
const SYNC_BACKUP_SUFFIX = ".db";
const SYNC_BACKUPS_TO_KEEP = 5;
const TEMP_FILE_PREFIX = ".sync-tmp-";
const STALE_TEMP_AGE_MS = 60 * 60 * 1000;

export interface SyncPaths {
  dir: string;
  livePath: string;
  sharedPath: string;
  basePath: string;
  backupsDir: string;
}

export interface SyncPullOptions {
  dbPath: string;
  repoPath?: string;
  dryRun?: boolean;
  quiet?: boolean;
  resolveConflict?: boolean;
  adoptBase?: boolean;
}

export interface SyncPullResult {
  action: "not_configured" | "up_to_date" | "dry_run" | "applied" | "adopted" | "conflict_resolved";
  merge?: MergeResult;
  apply?: ApplyResult;
  backupPath?: string;
  divergedNodes?: number;
  gitRelativeSharedPath?: string;
  plan?: {
    inserted: number;
    updated: number;
    deleted: number;
    nodesInserted: number;
    nodesUpdated: number;
    nodesDeleted: number;
    edgesInserted: number;
    edgesUpdated: number;
    edgesDeleted: number;
    conceptConflicts: number;
    edgeConflicts: number;
    resolvedByBase: number;
    protectedTombstones: number;
  };
}

export interface SyncPushOptions {
  dbPath: string;
  dryRun?: boolean;
  forceBypassDivergence?: boolean;
}

export interface SyncPushResult {
  action: "pushed" | "dry_run";
  sharedPath: string;
  nodeCount: number;
  edgeCount: number;
}

export interface SyncDivergenceSummary {
  added: number;
  modified: number;
  hardDeleted: number;
}

export interface SyncStatusReport {
  paths: SyncPaths;
  exists: {
    live: boolean;
    shared: boolean;
    base: boolean;
  };
  git: {
    inRepo: boolean;
    repoRoot?: string;
    sharedRelPath?: string;
    sharedStatus?: string;
  };
  localVsBase?: SyncDivergenceSummary;
  sharedVsBase?: SyncDivergenceSummary;
  hardDeletedInShared?: string[];
  unresolvedConflicts: number;
}

export interface SyncHookRunOptions {
  group: SyncHookGroup;
  dbPath: string;
  repoPath?: string;
}

export interface SyncHookRunResult {
  action:
    | "disabled"
    | "no_live_db"
    | "not_configured"
    | "up_to_date"
    | "saved_and_staged"
    | "pulled"
    | "clean";
  sharedPath?: string;
  pullResult?: SyncPullResult;
}

class DryRunAbort extends Error {
  constructor(public readonly plan: NonNullable<SyncPullResult["plan"]>, public readonly merge: MergeResult) {
    super("dry-run abort");
  }
}

/**
 * Compute standard sync file paths next to the live database.
 * @param livePath Absolute path to the live knowledge.db.
 * @returns Resolved paths for live, shared, base, and backups directory.
 */
export function resolveSyncPaths(livePath: string): SyncPaths {
  const resolved = path.resolve(livePath);
  const dir = path.dirname(resolved);
  return {
    dir,
    livePath: resolved,
    sharedPath: path.join(dir, "shared.db"),
    basePath: path.join(dir, "base.db"),
    backupsDir: path.join(dir, "backups"),
  };
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function bestEffortUnlink(filePath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.unlinkSync(`${filePath}${suffix}`);
    } catch {
      // libsql on Windows may retain native file handles until GC; ignore EPERM/EBUSY/ENOENT
    }
  }
}

function sweepStaleTempFiles(dir: string): void {
  if (!fs.existsSync(dir)) return;
  const now = Date.now();
  try {
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.startsWith(TEMP_FILE_PREFIX)) continue;
      const full = path.join(dir, entry);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && now - st.mtimeMs > STALE_TEMP_AGE_MS) {
          fs.unlinkSync(full);
        }
      } catch {
        // best-effort cleanup
      }
    }
  } catch {
    // ignore unreadable directory
  }
}

function makeTempDbPath(dir: string, tag: string): string {
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  return path.join(dir, `${TEMP_FILE_PREFIX}${tag}-${token}.db`);
}

function readUserVersion(dbPath: string): number {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma("busy_timeout = 5000");
    const raw = db.pragma("user_version", { simple: true });
    // libsql returns { user_version: N } instead of raw N like better-sqlite3.
    const val = typeof raw === "object" && raw !== null
      ? (raw as Record<string, unknown>).user_version
      : raw;
    return Number(val ?? 0);
  } finally {
    db.close();
  }
}

/**
 * Copy a tracked snapshot (e.g. `shared.db`) to a temporary file before opening
 * it with libsql so the tracked file itself never retains a Windows handle until GC.
 */
function withTempReadCopy<T>(sourcePath: string, dir: string, fn: (copyPath: string) => T): T {
  fs.mkdirSync(dir, { recursive: true });
  const copyPath = makeTempDbPath(dir, "read");
  fs.copyFileSync(sourcePath, copyPath);
  try {
    return fn(copyPath);
  } finally {
    bestEffortUnlink(copyPath);
  }
}

async function withTempReadCopyAsync<T>(
  sourcePath: string,
  dir: string,
  fn: (copyPath: string) => Promise<T>,
): Promise<T> {
  fs.mkdirSync(dir, { recursive: true });
  const copyPath = makeTempDbPath(dir, "read");
  fs.copyFileSync(sourcePath, copyPath);
  try {
    return await fn(copyPath);
  } finally {
    bestEffortUnlink(copyPath);
  }
}

function assertCompatibleSchema(sharedPath: string, livePath: string): void {
  const sharedVersion = readUserVersion(sharedPath);
  const targetVersion = fs.existsSync(livePath) ? readUserVersion(livePath) : SCHEMA_VERSION;
  if (sharedVersion < targetVersion) {
    throw new Error(
      `megamemory sync: схема shared.db (v${sharedVersion}) старее живой базы (v${targetVersion}). `
      + "Обнови пакет или выполни migrate на копии shared.db; живая база не изменена.",
    );
  }
  if (sharedVersion > targetVersion) {
    throw new Error(
      `megamemory sync: схема shared.db (v${sharedVersion}) новее живой базы (v${targetVersion}). `
      + "Обнови пакет megamemory; живая база не изменена.",
    );
  }
}

function readMetaReadonly(dbPath: string, key: string): string | null {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma("busy_timeout = 5000");
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row ? row.value : null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

function compareKnowledgeFiles(pathA: string, pathB: string): boolean {
  const dbA = new KnowledgeDB(pathA, { readonly: true });
  try {
    const dbB = new KnowledgeDB(pathB, { readonly: true });
    try {
      return contentEquals(dbA, dbB, KNOWLEDGE_TABLES);
    } finally {
      dbB.close();
    }
  } finally {
    dbA.close();
  }
}

/**
 * Update `base.db` in-place via a single transaction (never renaming/unlinking `base.db`),
 * optionally recording `sync_shared_sha256` atomically in `base.db`'s `meta` table.
 * @param basePath Path to base.db.
 * @param sourcePath Path to the snapshot to copy into base.db.
 * @param sharedSha Optional sha256 of the published/applied `shared.db`.
 */
export function updateBaseFrom(basePath: string, sourcePath: string, sharedSha?: string): void {
  fs.mkdirSync(path.dirname(basePath), { recursive: true });
  const baseDb = new KnowledgeDB(basePath);
  try {
    const srcDb = new KnowledgeDB(sourcePath, { readonly: true });
    try {
      baseDb.runInTransaction(() => {
        replaceKnowledge(baseDb, srcDb);
        if (sharedSha !== undefined) {
          baseDb.setMetaValue(SYNC_SHA_META_KEY, sharedSha);
        }
      });
    } finally {
      srcDb.close();
    }
  } finally {
    baseDb.close();
  }
}

function createPreSyncBackup(livePath: string, backupsDir: string): string {
  fs.mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const unique = crypto.randomBytes(2).toString("hex");
  const backupPath = path.join(backupsDir, `${SYNC_BACKUP_PREFIX}${stamp}-${unique}${SYNC_BACKUP_SUFFIX}`);
  snapshotDb(livePath, backupPath);

  // Prune older backups, keeping the newest SYNC_BACKUPS_TO_KEEP.
  try {
    const entries = fs
      .readdirSync(backupsDir)
      .filter((name) => name.startsWith(SYNC_BACKUP_PREFIX) && name.endsWith(SYNC_BACKUP_SUFFIX))
      .map((name) => {
        const full = path.join(backupsDir, name);
        return { full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(SYNC_BACKUPS_TO_KEEP)) {
      bestEffortUnlink(stale.full);
    }
  } catch {
    // best-effort retention
  }

  return backupPath;
}

function isBusyError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.message.includes("SQLITE_BUSY") || err.message.includes("database is locked");
}

function countTableRows(dbPath: string): { nodes: number; edges: number } {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma("busy_timeout = 5000");
    const nodes = (db.prepare("SELECT COUNT(*) AS n FROM nodes").get() as { n: number } | undefined)?.n ?? 0;
    const edges = (db.prepare("SELECT COUNT(*) AS n FROM edges").get() as { n: number } | undefined)?.n ?? 0;
    return { nodes, edges };
  } finally {
    db.close();
  }
}

function diffNodesSummary(currentPath: string, referencePath: string): SyncDivergenceSummary {
  const curDb = new KnowledgeDB(currentPath, { readonly: true });
  try {
    const refDb = new KnowledgeDB(referencePath, { readonly: true });
    try {
      const curRows = curDb.execSqlAll("SELECT * FROM nodes") as Array<Record<string, unknown>>;
      const refRows = refDb.execSqlAll("SELECT * FROM nodes") as Array<Record<string, unknown>>;
      const cols = (curDb.pragma("table_info(\"nodes\")") as Array<{ name: string }>).map((c) => c.name);
      const curMap = new Map<string, Record<string, unknown>>();
      const refMap = new Map<string, Record<string, unknown>>();
      for (const r of curRows) curMap.set(String(r.id), r);
      for (const r of refRows) refMap.set(String(r.id), r);

      let added = 0;
      let modified = 0;
      let hardDeleted = 0;
      for (const [id, row] of curMap) {
        const ref = refMap.get(id);
        if (!ref) added++;
        else if (!rowsEqual(row, ref, cols)) modified++;
      }
      for (const id of refMap.keys()) {
        if (!curMap.has(id)) hardDeleted++;
      }
      return { added, modified, hardDeleted };
    } finally {
      refDb.close();
    }
  } finally {
    curDb.close();
  }
}

function findHardDeletedInShared(livePath: string, basePath: string, sharedPath: string): string[] {
  const liveDb = new Database(livePath, { readonly: true, fileMustExist: true });
  try {
    const baseDb = new Database(basePath, { readonly: true, fileMustExist: true });
    try {
      const sharedDb = new Database(sharedPath, { readonly: true, fileMustExist: true });
      try {
        const liveIds = new Set(
          (liveDb.prepare("SELECT id FROM nodes").all() as Array<{ id: string }>).map((r) => r.id),
        );
        const sharedIds = new Set(
          (sharedDb.prepare("SELECT id FROM nodes").all() as Array<{ id: string }>).map((r) => r.id),
        );
        const baseIds = (baseDb.prepare("SELECT id FROM nodes").all() as Array<{ id: string }>).map((r) => r.id);
        return baseIds.filter((id) => liveIds.has(id) && !sharedIds.has(id));
      } finally {
        sharedDb.close();
      }
    } finally {
      baseDb.close();
    }
  } finally {
    liveDb.close();
  }
}

function computeApplyPlanCounts(live: KnowledgeDB, merged: KnowledgeDB): {
  inserted: number;
  updated: number;
  deleted: number;
  nodesInserted: number;
  nodesUpdated: number;
  nodesDeleted: number;
  edgesInserted: number;
  edgesUpdated: number;
  edgesDeleted: number;
} {
  let inserted = 0;
  let updated = 0;
  let deleted = 0;
  let nodesInserted = 0;
  let nodesUpdated = 0;
  let nodesDeleted = 0;
  let edgesInserted = 0;
  let edgesUpdated = 0;
  let edgesDeleted = 0;
  for (const table of KNOWLEDGE_TABLES) {
    const liveExists = live.execSqlFirst(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?",
      table,
    ) !== undefined;
    const mergedExists = merged.execSqlFirst(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?",
      table,
    ) !== undefined;
    if (!liveExists && !mergedExists) continue;
    const info = (mergedExists ? merged : live).pragma(`table_info("${table}")`) as Array<{ name: string; pk: number }>;
    const cols = info.map((c) => c.name);
    const pkCols = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    const keyOf = (row: Record<string, unknown>, idx: number): string =>
      pkCols.length > 0 ? JSON.stringify(pkCols.map((c) => row[c])) : String(row._rowid_ ?? idx);

    const selectSql = pkCols.length > 0
      ? `SELECT * FROM "${table}"`
      : `SELECT rowid AS _rowid_, * FROM "${table}"`;
    const liveRows = liveExists ? (live.execSqlAll(selectSql) as Array<Record<string, unknown>>) : [];
    const mergedRows = mergedExists ? (merged.execSqlAll(selectSql) as Array<Record<string, unknown>>) : [];

    const liveMap = new Map<string, Record<string, unknown>>();
    const mergedMap = new Map<string, Record<string, unknown>>();
    liveRows.forEach((r, i) => liveMap.set(keyOf(r, i), r));
    mergedRows.forEach((r, i) => mergedMap.set(keyOf(r, i), r));

    let tIns = 0;
    let tUpd = 0;
    let tDel = 0;
    for (const [k, row] of mergedMap) {
      const prev = liveMap.get(k);
      if (!prev) tIns++;
      else if (!rowsEqual(prev, row, cols)) tUpd++;
    }
    for (const k of liveMap.keys()) {
      if (!mergedMap.has(k)) tDel++;
    }
    inserted += tIns;
    updated += tUpd;
    deleted += tDel;
    if (table === "nodes") {
      nodesInserted = tIns;
      nodesUpdated = tUpd;
      nodesDeleted = tDel;
    } else if (table === "edges") {
      edgesInserted = tIns;
      edgesUpdated = tUpd;
      edgesDeleted = tDel;
    }
  }
  return {
    inserted,
    updated,
    deleted,
    nodesInserted,
    nodesUpdated,
    nodesDeleted,
    edgesInserted,
    edgesUpdated,
    edgesDeleted,
  };
}

function runGitText(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    timeout: 30_000,
    windowsHide: true,
  });
  if (res.error) {
    throw new Error(`megamemory sync: не удалось запустить Git: ${res.error.message}`, { cause: res.error });
  }
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function runGitBuffer(cwd: string, args: string[]): { status: number; stdout: Buffer; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "buffer",
    shell: false,
    timeout: 30_000,
    windowsHide: true,
    maxBuffer: 512 * 1024 * 1024,
  });
  if (res.error) {
    throw new Error(`megamemory sync: не удалось запустить Git: ${res.error.message}`, { cause: res.error });
  }
  return {
    status: res.status ?? 1,
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? ""),
    stderr: Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : String(res.stderr ?? ""),
  };
}

async function applySharedSourceIntoLive(
  paths: SyncPaths,
  sharedSourcePath: string,
  opts: {
    dryRun?: boolean;
    skipFastExit?: boolean;
    skipBaseUpdate?: boolean;
    /** Explicit 3-way ancestor override (e.g. git stage :1: during --resolve-conflict; null forces 2-way). */
    baseOverride?: string | null;
    sharedShaOverride?: string;
  },
): Promise<SyncPullResult> {
  assertCompatibleSchema(sharedSourcePath, paths.livePath);

  const sharedSha = opts.sharedShaOverride ?? sha256File(sharedSourcePath);
  const liveExists = fs.existsSync(paths.livePath);
  const baseExists = fs.existsSync(paths.basePath);

  // Plan 44 (P1-2 / P2-1): store and check sync_shared_sha256 in base.db (atomic with replaceKnowledge)
  // so live.meta is never mutated (I5) and base.db can never drift out of sync with the fast-exit hash.
  if (!opts.skipFastExit && liveExists && baseExists) {
    const recordedSha = readMetaReadonly(paths.basePath, SYNC_SHA_META_KEY);
    if (recordedSha === sharedSha) {
      return { action: "up_to_date" };
    }
    if (compareKnowledgeFiles(sharedSourcePath, paths.basePath)) {
      return { action: "up_to_date" };
    }
  }

  fs.mkdirSync(paths.dir, { recursive: true });
  sweepStaleTempFiles(paths.dir);

  const mergeBasePath = opts.baseOverride !== undefined
    ? (opts.baseOverride ?? undefined)
    : (baseExists ? paths.basePath : undefined);

  const tempPaths: string[] = [];

  try {
    // Plan 44 (P2-2): dry-run never opens live DB in RW mode or holds BEGIN IMMEDIATE.
    if (opts.dryRun) {
      const tempMergedPath = makeTempDbPath(paths.dir, "merged");
      tempPaths.push(tempMergedPath);
      let leftPathForMerge = paths.livePath;
      if (!liveExists) {
        const tempEmptyLeft = makeTempDbPath(paths.dir, "empty");
        tempPaths.push(tempEmptyLeft);
        const emptyDb = new KnowledgeDB(tempEmptyLeft);
        emptyDb.close();
        leftPathForMerge = tempEmptyLeft;
      }

      const engine = new MergeEngine();
      const merge = engine.merge(leftPathForMerge, sharedSourcePath, tempMergedPath, {
        base: mergeBasePath,
        leftLabel: "local",
        rightLabel: "remote",
      });
      const leftRo = new KnowledgeDB(leftPathForMerge, { readonly: true });
      const mergedRo = new KnowledgeDB(tempMergedPath, { readonly: true });
      try {
        const counts = computeApplyPlanCounts(leftRo, mergedRo);
        return {
          action: "dry_run",
          merge,
          plan: {
            ...counts,
            conceptConflicts: merge.conceptConflicts,
            edgeConflicts: merge.edgeConflicts,
            resolvedByBase: merge.resolvedByBase ?? 0,
            protectedTombstones: merge.protectedTombstones ?? 0,
          },
        };
      } finally {
        mergedRo.close();
        leftRo.close();
      }
    }

    // Open or create live DB through the same startup boundary as MCP.
    let live: KnowledgeDB;
    if (!liveExists) {
      const opened = openStartupDatabase(paths.livePath);
      live = opened.db;
      try {
        await autoMigrateIfNeeded(live, paths.livePath, { backupPath: opened.backupPath });
      } catch (err) {
        live.close();
        throw err;
      }
    } else {
      live = new KnowledgeDB(paths.livePath);
    }

    let mergeResult: MergeResult | undefined;
    let applyResult: ApplyResult | undefined;
    let backupPath: string | undefined;

    try {
      try {
        live.runInTransaction(() => {
          // Plan 44 (P1-4): allocate a fresh temp path on every retry attempt so a
          // Windows handle retained by libsql from an earlier failed attempt never collides.
          const attemptMergedPath = makeTempDbPath(paths.dir, "merged");
          tempPaths.push(attemptMergedPath);
          const engine = new MergeEngine();
          const merge = engine.merge(paths.livePath, sharedSourcePath, attemptMergedPath, {
            base: mergeBasePath,
            leftLabel: "local",
            rightLabel: "remote",
          });
          mergeResult = merge;

          backupPath = createPreSyncBackup(paths.livePath, paths.backupsDir);
          const mergedRo = new KnowledgeDB(attemptMergedPath, { readonly: true });
          try {
            applyResult = applyIntoLive(live, mergedRo);
          } finally {
            mergedRo.close();
          }
        });
      } catch (err) {
        if (err instanceof DryRunAbort) {
          return { action: "dry_run", merge: err.merge, plan: err.plan };
        }
        if (isBusyError(err)) {
          throw new Error(
            "megamemory sync pull: живая база занята другим процессом (SQLITE_BUSY). "
            + "Повтори команду megamemory sync pull позже.",
            { cause: err },
          );
        }
        throw err;
      }
    } finally {
      live.close();
    }

    if (!opts.skipBaseUpdate) {
      updateBaseFrom(paths.basePath, sharedSourcePath, sharedSha);
    }
    return {
      action: "applied",
      merge: mergeResult,
      apply: applyResult,
      backupPath,
    };
  } finally {
    for (const p of tempPaths) bestEffortUnlink(p);
  }
}

/**
 * Pull `.megamemory/shared.db` into the live database via 3-way merge + in-place apply.
 * Supports `--dry-run`, `--adopt-base`, and `--resolve-conflict`.
 * @param options Pull options.
 * @returns Structured pull outcome.
 */
export async function syncPull(options: SyncPullOptions): Promise<SyncPullResult> {
  const paths = resolveSyncPaths(options.dbPath);

  if (options.adoptBase && options.resolveConflict) {
    throw new Error("megamemory sync pull: флаги --adopt-base и --resolve-conflict несовместимы.");
  }

  if (options.adoptBase) {
    if (!fs.existsSync(paths.sharedPath)) {
      throw new Error(`megamemory sync pull --adopt-base: файл ${paths.sharedPath} не найден.`);
    }
    const sharedSha = sha256File(paths.sharedPath);
    return withTempReadCopy(paths.sharedPath, paths.dir, (sharedCopy) => {
      assertCompatibleSchema(sharedCopy, paths.livePath);
      updateBaseFrom(paths.basePath, sharedCopy, sharedSha);
      let divergedNodes = 0;
      if (fs.existsSync(paths.livePath)) {
        const diff = diffNodesSummary(paths.livePath, sharedCopy);
        divergedNodes = diff.added + diff.modified + diff.hardDeleted;
      }
      return { action: "adopted" as const, divergedNodes };
    });
  }

  if (options.resolveConflict) {
    const gitCwd = options.repoPath ? path.resolve(options.repoPath) : paths.dir;
    const rootRes = runGitText(gitCwd, ["rev-parse", "--show-toplevel"]);
    if (rootRes.status !== 0) {
      throw new Error(`megamemory sync pull --resolve-conflict: нужен git-репозиторий: ${rootRes.stderr.trim()}`);
    }
    const repoRoot = rootRes.stdout.trim();
    const relShared = path.relative(repoRoot, paths.sharedPath).split(path.sep).join("/");

    const stage1 = runGitBuffer(repoRoot, ["show", `:1:${relShared}`]);
    const stage2 = runGitBuffer(repoRoot, ["show", `:2:${relShared}`]);
    const stage3 = runGitBuffer(repoRoot, ["show", `:3:${relShared}`]);
    if (stage2.status !== 0 || stage3.status !== 0 || stage2.stdout.length === 0 || stage3.stdout.length === 0) {
      throw new Error(
        `megamemory sync pull --resolve-conflict: в индексе git нет обеих сторон конфликта (:2: и :3:) для ${relShared}.`,
      );
    }

    if (!fs.existsSync(paths.basePath)) {
      throw new Error(
        `megamemory sync pull --resolve-conflict: отсутствует ${paths.basePath}, невозможно определить удалённую сторону. `
        + `Разреши вручную: megamemory merge <stage2> <stage3> --into ${paths.sharedPath} или megamemory sync pull --adopt-base.`,
      );
    }

    fs.mkdirSync(paths.dir, { recursive: true });
    const stage1Path = stage1.status === 0 && stage1.stdout.length > 0 ? makeTempDbPath(paths.dir, "stage1") : null;
    const stage2Path = makeTempDbPath(paths.dir, "stage2");
    const stage3Path = makeTempDbPath(paths.dir, "stage3");
    try {
      if (stage1Path) fs.writeFileSync(stage1Path, stage1.stdout);
      fs.writeFileSync(stage2Path, stage2.stdout);
      fs.writeFileSync(stage3Path, stage3.stdout);

      // Plan 44 (P2-6): validate schema of conflict stages before opening via KnowledgeDB.
      assertCompatibleSchema(stage2Path, paths.livePath);
      assertCompatibleSchema(stage3Path, paths.livePath);
      if (stage1Path) assertCompatibleSchema(stage1Path, paths.livePath);

      const s2EqBase = compareKnowledgeFiles(stage2Path, paths.basePath);
      const s3EqBase = compareKnowledgeFiles(stage3Path, paths.basePath);

      let remoteStagePath: string;
      if (s2EqBase && !s3EqBase) {
        remoteStagePath = stage3Path;
      } else if (s3EqBase && !s2EqBase) {
        remoteStagePath = stage2Path;
      } else if (s2EqBase && s3EqBase) {
        remoteStagePath = stage3Path;
      } else {
        throw new Error(
          "megamemory sync pull --resolve-conflict: ни stage :2:, ни stage :3: не совпадают с base.db. "
          + "Разреши конфликт вручную: извлеки :2: и :3:, выполни megamemory merge и megamemory sync pull --adopt-base.",
        );
      }

      // Plan 44 (P0-1): use git stage :1: as the true 3-way common ancestor (or null for 2-way on add/add),
      // NEVER local base.db (which already equals the local pushed branch!).
      if (options.dryRun) {
        return await applySharedSourceIntoLive(paths, remoteStagePath, {
          dryRun: true,
          skipFastExit: true,
          skipBaseUpdate: true,
          baseOverride: stage1Path,
        });
      }

      const pullRes = await applySharedSourceIntoLive(paths, remoteStagePath, {
        dryRun: false,
        skipFastExit: true,
        skipBaseUpdate: true,
        baseOverride: stage1Path,
      });

      syncPush({ dbPath: paths.livePath, forceBypassDivergence: true });

      return {
        action: "conflict_resolved",
        merge: pullRes.merge,
        apply: pullRes.apply,
        backupPath: pullRes.backupPath,
        gitRelativeSharedPath: relShared,
      };
    } finally {
      if (stage1Path) bestEffortUnlink(stage1Path);
      bestEffortUnlink(stage2Path);
      bestEffortUnlink(stage3Path);
    }
  }

  if (!fs.existsSync(paths.sharedPath)) {
    return { action: "not_configured" };
  }

  const sharedSha = sha256File(paths.sharedPath);
  return await withTempReadCopyAsync(paths.sharedPath, paths.dir, (sharedCopy) =>
    applySharedSourceIntoLive(paths, sharedCopy, {
      dryRun: options.dryRun,
      skipFastExit: false,
      sharedShaOverride: sharedSha,
    }),
  );
}

/**
 * Snapshot the live database into `.megamemory/shared.db` (stripping telemetry) and update `base.db`.
 * Refuses when `shared.db` has unpulled remote changes relative to `base.db`.
 * @param options Push options.
 * @returns Push summary.
 */
export function syncPush(options: SyncPushOptions): SyncPushResult {
  const paths = resolveSyncPaths(options.dbPath);

  if (!fs.existsSync(paths.livePath)) {
    throw new Error(`megamemory sync push: живая база не найдена: ${paths.livePath}.`);
  }

  if (!options.forceBypassDivergence && fs.existsSync(paths.sharedPath)) {
    withTempReadCopy(paths.sharedPath, paths.dir, (sharedCopy) => {
      assertCompatibleSchema(sharedCopy, paths.livePath);
      if (!fs.existsSync(paths.basePath)) {
        throw new Error(
          "megamemory sync push: shared.db существует, но base.db отсутствует — сначала выполни megamemory sync pull.",
        );
      }
      if (!compareKnowledgeFiles(sharedCopy, paths.basePath)) {
        throw new Error(
          "megamemory sync push: shared.db отличается от base.db — сначала выполни megamemory sync pull.",
        );
      }
    });
  }

  const counts = countTableRows(paths.livePath);
  if (options.dryRun) {
    return {
      action: "dry_run",
      sharedPath: paths.sharedPath,
      nodeCount: counts.nodes,
      edgeCount: counts.edges,
    };
  }

  fs.mkdirSync(paths.dir, { recursive: true });
  sweepStaleTempFiles(paths.dir);
  const tempSnapPath = makeTempDbPath(paths.dir, "push");

  try {
    snapshotDb(paths.livePath, tempSnapPath);

    // Strip local telemetry tables using parameter-less exec (never prepare():
    // retained libsql Statement objects keep Windows file handles open until GC,
    // which would make fs.renameSync fail with EBUSY).
    const snap = new Database(tempSnapPath);
    try {
      snap.pragma("busy_timeout = 5000");
      for (const table of ["timeline", "usage"]) {
        try {
          snap.exec(`DELETE FROM ${table};`);
        } catch {
          // Table may not exist yet (e.g. lazy `usage` table)
        }
      }
      snap.pragma("journal_mode = DELETE");
      // Plan 44 (P3-1): reclaim freed pages after stripping timeline/usage.
      snap.exec("VACUUM;");
    } finally {
      snap.close();
    }

    try {
      fs.renameSync(tempSnapPath, paths.sharedPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EBUSY" || code === "EPERM") {
        fs.copyFileSync(tempSnapPath, paths.sharedPath);
        bestEffortUnlink(tempSnapPath);
      } else {
        throw err;
      }
    }
    const publishedSha = sha256File(paths.sharedPath);
    // Copy via temp file so libsql never retains a Windows handle on shared.db itself.
    withTempReadCopy(paths.sharedPath, paths.dir, (sharedCopy) => {
      updateBaseFrom(paths.basePath, sharedCopy, publishedSha);
    });

    return {
      action: "pushed",
      sharedPath: paths.sharedPath,
      nodeCount: counts.nodes,
      edgeCount: counts.edges,
    };
  } catch (err) {
    bestEffortUnlink(tempSnapPath);
    throw err;
  }
}

/**
 * Inspect sync paths, git status of `shared.db`, and divergence without writing to any database or file.
 * @param dbPath Path to the live database.
 * @param repoPath Optional repository path.
 * @returns Read-only status report.
 */
export function syncStatus(dbPath: string, repoPath?: string): SyncStatusReport {
  const paths = resolveSyncPaths(dbPath);
  const exists = {
    live: fs.existsSync(paths.livePath),
    shared: fs.existsSync(paths.sharedPath),
    base: fs.existsSync(paths.basePath),
  };

  let gitInfo: SyncStatusReport["git"] = { inRepo: false };
  const probeDir = repoPath
    ? path.resolve(repoPath)
    : fs.existsSync(paths.dir)
      ? paths.dir
      : process.cwd();
  try {
    const rootRes = runGitText(probeDir, ["rev-parse", "--show-toplevel"]);
    if (rootRes.status === 0) {
      const repoRoot = rootRes.stdout.trim();
      const relShared = path.relative(repoRoot, paths.sharedPath).split(path.sep).join("/");
      const statusRes = runGitText(repoRoot, ["status", "--porcelain", "--", relShared]);
      gitInfo = {
        inRepo: true,
        repoRoot,
        sharedRelPath: relShared,
        sharedStatus: statusRes.status === 0 ? statusRes.stdout.trim() || "clean" : "unknown",
      };
    }
  } catch {
    gitInfo = { inRepo: false };
  }

  let localVsBase: SyncDivergenceSummary | undefined;
  let sharedVsBase: SyncDivergenceSummary | undefined;
  let hardDeletedInShared: string[] | undefined;

  if (exists.live && exists.base) {
    localVsBase = diffNodesSummary(paths.livePath, paths.basePath);
  }
  if (exists.shared && exists.base) {
    withTempReadCopy(paths.sharedPath, paths.dir, (sharedCopy) => {
      sharedVsBase = diffNodesSummary(sharedCopy, paths.basePath);
      if (exists.live) {
        hardDeletedInShared = findHardDeletedInShared(paths.livePath, paths.basePath, sharedCopy);
      }
    });
  }

  let unresolvedConflicts = 0;
  if (exists.live) {
    const db = new Database(paths.livePath, { readonly: true, fileMustExist: true });
    try {
      db.pragma("busy_timeout = 5000");
      const groups = new Set<string>();
      const nodeRows = db
        .prepare("SELECT DISTINCT merge_group FROM nodes WHERE needs_merge = 1 AND merge_group IS NOT NULL")
        .all() as Array<{ merge_group: string }>;
      for (const r of nodeRows) groups.add(r.merge_group);
      const hasMc = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'merge_conflicts'")
        .get();
      if (hasMc) {
        const mcRows = db
          .prepare("SELECT DISTINCT merge_group FROM merge_conflicts WHERE state = 'unresolved' AND merge_group IS NOT NULL")
          .all() as Array<{ merge_group: string }>;
        for (const r of mcRows) groups.add(r.merge_group);
      }
      unresolvedConflicts = groups.size;
    } catch {
      unresolvedConflicts = 0;
    } finally {
      db.close();
    }
  }

  return {
    paths,
    exists,
    git: gitInfo,
    localVsBase,
    sharedVsBase,
    hardDeletedInShared,
    unresolvedConflicts,
  };
}

function canonicalizePathForSync(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const parts: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = fs.realpathSync.native(cursor);
      return parts.length > 0 ? path.join(real, ...parts.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return abs;
      parts.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function relativeInsideRootForSync(root: string, target: string): string | null {
  const canonRoot = canonicalizePathForSync(root);
  const canonTarget = canonicalizePathForSync(target);
  const rel = path.relative(canonRoot, canonTarget);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  return rel.split(path.sep).join("/");
}

function hasGitignoreSyncBlockForDir(repoRoot: string, relDir: string): boolean {
  const giPath = path.join(repoRoot, ".gitignore");
  if (!fs.existsSync(giPath)) return false;
  let text: string;
  try {
    text = fs.readFileSync(giPath, "utf8");
  } catch {
    return false;
  }
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const scopedPrefix = `# >>> megamemory:sync:${relDir} `;
  if (lines.some((line) => line.startsWith(scopedPrefix))) {
    return true;
  }
  // Recognize legacy v2.16.0 `# >>> megamemory:sync` block if its body targets this relDir.
  const legacyStart = lines.findIndex((line) => line.startsWith("# >>> megamemory:sync "));
  if (legacyStart === -1) return false;
  const legacyEnd = lines.findIndex((line, idx) => idx > legacyStart && line === "# <<< megamemory:sync");
  if (legacyEnd === -1) return false;
  const expectedLine = `!${relDir}/shared.db`;
  return lines.slice(legacyStart + 1, legacyEnd).some((line) => line === expectedLine);
}

/**
 * Execute a per-project git sync hook (`save` = pre-commit, `merge` = post-*, `push` = pre-push).
 * Always checks `<dbDir>/megamemory.config.json` first: when the group flag is not `true`,
 * exits immediately as a no-op (`action: "disabled"`).
 * @param options Hook group, live database path, and optional repository path.
 * @returns Action taken by the hook runner.
 */
export async function syncHookRun(options: SyncHookRunOptions): Promise<SyncHookRunResult> {
  const cfg = readProjectHooksConfig(options.dbPath, { strict: false });
  if (cfg.error) {
    console.error(`megamemory: предупреждение конфига хуков — ${cfg.error}`);
  }
  if (!cfg.config[options.group]) {
    return { action: "disabled" };
  }

  if (options.group === "merge") {
    const pullResult = await syncPull({
      dbPath: options.dbPath,
      repoPath: options.repoPath,
      quiet: true,
    });
    return { action: "pulled", pullResult };
  }

  const paths = resolveSyncPaths(options.dbPath);

  if (options.group === "save") {
    if (!fs.existsSync(paths.livePath)) {
      return { action: "no_live_db" };
    }

    const probeDir = options.repoPath
      ? path.resolve(options.repoPath)
      : fs.existsSync(paths.dir)
        ? paths.dir
        : process.cwd();
    const rootRes = runGitText(probeDir, ["rev-parse", "--show-toplevel"]);
    const sharedExists = fs.existsSync(paths.sharedPath);
    if (rootRes.status !== 0 || !rootRes.stdout.trim()) {
      if (!sharedExists) return { action: "not_configured" };
      throw new Error(`megamemory pre-commit (save): не удалось определить корень git-репозитория: ${rootRes.stderr.trim()}`);
    }
    const repoRoot = rootRes.stdout.trim();
    const relDir = relativeInsideRootForSync(repoRoot, paths.dir);
    const relShared = relativeInsideRootForSync(repoRoot, paths.sharedPath);
    const hasGiBlock = relDir !== null && relDir !== "" ? hasGitignoreSyncBlockForDir(repoRoot, relDir) : false;

    if (!sharedExists && !hasGiBlock) {
      return { action: "not_configured" };
    }

    if (sharedExists) {
      const sharedDiverged = withTempReadCopy(paths.sharedPath, paths.dir, (sharedCopy) => {
        if (!fs.existsSync(paths.basePath)) return true;
        return !compareKnowledgeFiles(sharedCopy, paths.basePath);
      });
      if (sharedDiverged) {
        throw new Error(
          "megamemory pre-commit (save): shared.db содержит неслитые изменения относительно base.db — "
          + "сначала выполни megamemory sync pull (или обойди хук через git commit --no-verify).",
        );
      }
      if (fs.existsSync(paths.basePath) && compareKnowledgeFiles(paths.livePath, paths.basePath)) {
        return { action: "up_to_date" };
      }
    }

    if (!relShared) {
      throw new Error(
        `megamemory pre-commit (save): путь shared.db (${paths.sharedPath}) находится вне рабочего дерева git (${repoRoot}).`,
      );
    }

    syncPush({ dbPath: paths.livePath });

    const addRes = runGitText(repoRoot, ["add", "--", relShared]);
    if (addRes.status !== 0) {
      throw new Error(
        `megamemory pre-commit (save): не удалось добавить ${relShared} в индекс (git add): ${addRes.stderr.trim()}`,
      );
    }
    return { action: "saved_and_staged", sharedPath: relShared };
  }

  // options.group === "push" (pre-push, strictly read-only: H7)
  if (!fs.existsSync(paths.sharedPath)) {
    return { action: "not_configured" };
  }

  const probeDir = options.repoPath
    ? path.resolve(options.repoPath)
    : fs.existsSync(paths.dir)
      ? paths.dir
      : process.cwd();
  const rootRes = runGitText(probeDir, ["rev-parse", "--show-toplevel"]);
  if (rootRes.status !== 0 || !rootRes.stdout.trim()) {
    throw new Error(`megamemory pre-push: не удалось определить корень git-репозитория: ${rootRes.stderr.trim()}`);
  }
  const repoRoot = rootRes.stdout.trim();
  const relShared = relativeInsideRootForSync(repoRoot, paths.sharedPath);
  if (!relShared) {
    throw new Error(
      `megamemory pre-push: путь shared.db (${paths.sharedPath}) находится вне рабочего дерева git (${repoRoot}).`,
    );
  }

  const statusRes = runGitText(repoRoot, ["status", "--porcelain", "--", relShared]);
  if (statusRes.status !== 0) {
    throw new Error(`megamemory pre-push: не удалось проверить git status для ${relShared}: ${statusRes.stderr.trim()}`);
  }
  if (statusRes.stdout.trim().length > 0) {
    throw new Error(
      `megamemory pre-push: снимок ${relShared} изменён, но не закоммичен. `
      + "Закоммить его перед git push (или используй git push --no-verify).",
    );
  }

  if (fs.existsSync(paths.livePath)) {
    if (!fs.existsSync(paths.basePath)) {
      throw new Error(
        "megamemory pre-push: живая база и shared.db существуют, но base.db отсутствует — "
        + "выполни megamemory sync pull перед push.",
      );
    }
    if (!compareKnowledgeFiles(paths.livePath, paths.basePath)) {
      throw new Error(
        `megamemory pre-push: в живой базе есть неопубликованные знания. `
        + `Выполни: megamemory sync push && git add ${relShared} && git commit (или git push --no-verify).`,
      );
    }
  }

  return { action: "clean" };
}
