/**
 * План 47 S3: модуль переехал из `src/migrate-schema.ts` в storage.
 *
 * `ensureSchema` — это SQLite-DDL плюс форк-колонки, FTS и бэкрап `name_norm`;
 * всё это слой хранилища, а не доменная логика. `runMigration` остаётся рядом
 * как оркестратор шагов (repair-ids, digest) — он вызывает только методы ниже.
 *
 * Тип — `SqliteKnowledgeCore` из `./core.js`, а не `KnowledgeDB`: `db.ts` лишь
 * реэкспортирует этот класс, а обратная связка storage → db дала бы лишнюю
 * зависимость. Псевдоним в импорте сохраняет читаемость сигнатур.
 */
import { SqliteKnowledgeCore as KnowledgeDB } from "./core.js";
import { normalizeName } from "../../norm.js";
import { planIdRepair, applyIdRepair } from "../../migrate.js";
import { CURRENT_EMBED_MODEL } from "../../embed-model.js";
import { ensureFtsTriggerSet } from "./fts-triggers.js";
export { readFtsTriggerHealth } from "./fts-triggers.js";

/**
 * Fork schema migration (plan T0.5): additive-only, upstream-compatible.
 *
 * Principles:
 * - no DROP/RENAME of existing columns, or upstream v1.6.2 could no longer
 *   open a database the fork has migrated;
 * - new columns get DEFAULT so upstream's column-listed INSERTs keep working;
 * - every step is idempotent: re-running changes nothing.
 */

export const MIGRATION_TARGET_SCHEMA_VERSION = "3";

export interface MigrationReport {
  applied: string[];
  alreadyOk: string[];
  warnings: string[];
  repairedIds: number;
  skippedIdConflicts: number;
  reembedNeeded: boolean;
  /** Parents with >=5 children that have no digest node yet (built in T6). */
  digestPending: number;
}

export function emptyReport(): MigrationReport {
  return {
    applied: [],
    alreadyOk: [],
    warnings: [],
    repairedIds: 0,
    skippedIdConflicts: 0,
    reembedNeeded: false,
    digestPending: 0,
  };
}

function tableColumns(db: KnowledgeDB, table: string): Set<string> {
  const rows = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function tableExists(db: KnowledgeDB, name: string): boolean {
  const row = db.execSqlFirst(
    "SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?",
    name
  );
  return row !== undefined;
}

/**
 * Plan 17 (2.3.3): the single source of the FTS sync-trigger DDL. Both the
 * fresh creation path (ensureFts / ensureTrigramFts, right after the new
 * table) and the schema repair (auto-migrate.ts, when a table lost its
 * triggers) run exactly this DDL — there is no second copy to drift.
 * Idempotent (IF NOT EXISTS): right after table creation they are a no-op
 * guard, on a damaged base they restore the missing sets. Deliberately
 * writes nothing to the migration report — the caller knows whether it
 * "created" or "restored" and words its own report line.
 */
export function ensureFtsTriggers(db: KnowledgeDB): void {
  ensureFtsTriggerSet(db);
}

/** Trigram twin of ensureFtsTriggers (same single-source rules). */
export function ensureTrigramTriggers(db: KnowledgeDB): void {
  ensureFtsTriggerSet(db, true);
}

/** FTS index + sync triggers. Trigger-managed, so upstream INSERTs stay indexed. */
function ensureFts(db: KnowledgeDB, report: MigrationReport): void {
  if (tableExists(db, "nodes_fts")) {
    if (ensureFtsTriggerSet(db)) {
      db.execSql("INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')");
      report.applied.push("restored nodes_fts sync triggers and rebuilt index");
    } else report.alreadyOk.push("nodes_fts");
    return;
  }
  db.execSql(`
    CREATE VIRTUAL TABLE nodes_fts USING fts5(
      name, summary, why,
      content='nodes', content_rowid='rowid',
      tokenize="unicode61 remove_diacritics 2"
    );
  `);
  ensureFtsTriggers(db);
  db.execSql("INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')");
  report.applied.push("created nodes_fts + triggers, rebuilt index");
  // М2: remember the tokenizer the index was built with.
  db.setMetaValue("fts_tokenizer", "unicode61");
}

/**
 * Optional trigram companion table for CJK (plan T2): unicode61 keeps a
 * hieroglyph run as one token, trigram splits it — but only for >=3 chars.
 * Created when MEGAMEMORY_FTS_TOKENIZER=trigram; both tables may coexist.
 */
function ensureTrigramFts(db: KnowledgeDB, report: MigrationReport): void {
  if (tableExists(db, "nodes_fts_tri")) {
    if (ensureFtsTriggerSet(db, true)) {
      db.execSql("INSERT INTO nodes_fts_tri(nodes_fts_tri) VALUES('rebuild')");
      report.applied.push("restored nodes_fts_tri sync triggers and rebuilt index");
    } else report.alreadyOk.push("nodes_fts_tri");
    return;
  }
  if ((process.env.MEGAMEMORY_FTS_TOKENIZER ?? "").toLowerCase() !== "trigram") return;
  db.execSql(`
    CREATE VIRTUAL TABLE nodes_fts_tri USING fts5(
      name, summary, why,
      content='nodes', content_rowid='rowid',
      tokenize="trigram"
    );
  `);
  ensureTrigramTriggers(db);
  db.execSql("INSERT INTO nodes_fts_tri(nodes_fts_tri) VALUES('rebuild')");
  report.applied.push("created nodes_fts_tri (trigram), rebuilt index");
}

/** Additive schema steps: meta table, fork columns, indexes, FTS, usage. */
export function ensureSchema(
  db: KnowledgeDB,
  report: MigrationReport = emptyReport()
): MigrationReport {
  db.assertIntegrity();
  return db.runInTransaction(() => ensureSchemaInside(db, report));
}

function ensureSchemaInside(db: KnowledgeDB, report: MigrationReport): MigrationReport {
  // Step 1: meta table.
  if (tableExists(db, "meta")) {
    report.alreadyOk.push("meta table");
  } else {
    db.execSql("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    report.applied.push("created meta table");
  }

  // Step 2: schema_version marker.
  db.execSql(
    "INSERT OR IGNORE INTO meta(key, value) VALUES('schema_version', '1')"
  );
  report.alreadyOk.push("schema_version marker");

  // Step 3: fork columns on nodes.
  const cols = tableColumns(db, "nodes");
  const newCols: Array<[string, string]> = [
    ["status", "TEXT NOT NULL DEFAULT 'active'"],
    ["valid_from", "TEXT"],
    ["valid_until", "TEXT"],
    // А5: normalized copy for the LIKE fallback (SQL lower() is ASCII-only)
    ["name_norm", "TEXT NOT NULL DEFAULT ''"],
  ];
  for (const [name, decl] of newCols) {
    if (!cols.has(name)) {
      db.execSql(`ALTER TABLE nodes ADD COLUMN ${name} ${decl}`);
      report.applied.push(`added nodes.${name}`);
    } else {
      report.alreadyOk.push(`nodes.${name}`);
    }
  }

  // Step 4: indexes.
  db.execSql("CREATE INDEX IF NOT EXISTS idx_nodes_status ON nodes(status)");
  db.execSql("CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id)");
  db.execSql("CREATE INDEX IF NOT EXISTS idx_nodes_name_norm ON nodes(name_norm)");
  report.alreadyOk.push("fork indexes");

  // А5: backfill name_norm (JS-computed: NFKD, Latin/Cyrillic/Greek/Hebrew
  // marks off, lowercase, NFC) for rows that do not have it yet.
  const pendingNorm = db.execSqlAll(
    "SELECT id, name FROM nodes WHERE name_norm = '' LIMIT 10000"
  ) as Array<{ id: string; name: string }>;
  for (const row of pendingNorm) {
    db.execSqlRun("UPDATE nodes SET name_norm = ? WHERE id = ?", normalizeName(row.name), row.id);
  }
  report.alreadyOk.push(`name_norm backfill (${pendingNorm.length} rows)`);

  // U5: status lifecycle history (active -> superseded/deprecated, ...).
  // Plan 1 (v5): the field column separates the lifecycle axis (status) from
  // the epistemic axis (epistemic_status).
  db.ensureSchemaTable("status_history");
  {
    const hcols = tableColumns(db, "status_history");
    if (!hcols.has("field")) {
      db.execSql(
        "ALTER TABLE status_history ADD COLUMN field TEXT NOT NULL DEFAULT 'status'"
      );
    }
  }
  db.execSql(
    "CREATE INDEX IF NOT EXISTS idx_status_history_node ON status_history(node_id)"
  );
  report.alreadyOk.push("status_history table");

  // Б12.3: aliases table — old ids stay resolvable after repair.
  db.execSql(
    "CREATE TABLE IF NOT EXISTS aliases (\
      old_id TEXT PRIMARY KEY,\
      new_id TEXT NOT NULL,\
      renamed_at TEXT NOT NULL DEFAULT (datetime('now'))\
    )"
  );
  report.alreadyOk.push("aliases table");

  // Step 5: FTS index + sync triggers (+ optional trigram table for CJK).
  ensureFts(db, report);
  ensureTrigramFts(db, report);

  // Step 6: usage table (token accounting, T8).
  db.execSql(`
    CREATE TABLE IF NOT EXISTS usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT DEFAULT (datetime('now')),
      tool TEXT NOT NULL,
      query TEXT,
      nodes INTEGER NOT NULL,
      returned_chars INTEGER NOT NULL,
      returned_tokens INTEGER NOT NULL
    );
  `);
  report.alreadyOk.push("usage table");

  return report;
}

/** Step 8: embedding-model bookkeeping — flag reembed when the model changed. */
export function ensureEmbedMeta(
  db: KnowledgeDB,
  report: MigrationReport
): void {
  const model = db.getMetaValue("embed_model");
  const withVectors = (
    db.execSqlFirst(
      "SELECT count(*) AS n FROM nodes WHERE embedding IS NOT NULL"
    ) as { n: number }
  ).n;

  if (model === undefined) {
    if (withVectors > 0) {
      // F10: vectors exist, but their model is unknown (an upstream database).
      // Claiming the current model would silently mix vector spaces: both
      // MiniLM and e5-small are 384-dim, so nothing would crash — the ranking
      // would just be quietly wrong. Stamp "unknown" instead; reembed nulls
      // the old vectors and re-stamps the real model.
      db.setMetaValue("embed_model", "unknown");
      report.warnings.push(
        `${withVectors} node(s) carry embeddings of an unknown model; ` +
          `vector search is disabled until 'megamemory reembed'`
      );
      report.reembedNeeded = true;
      return;
    }
    db.setMetaValue("embed_model", CURRENT_EMBED_MODEL);
    report.applied.push(`set meta.embed_model=${CURRENT_EMBED_MODEL}`);
    return;
  }
  if (model !== CURRENT_EMBED_MODEL) {
    report.warnings.push(
      `embedding model changed: ${model} -> ${CURRENT_EMBED_MODEL}; run 'megamemory reembed'`
    );
    report.reembedNeeded = true;
  }
}

/** Step 9 preview: parents with >=5 children and no digest child yet. */
export function countDigestPending(db: KnowledgeDB): number {
  // Dry-run may execute before the status column exists — filter accordingly.
  const hasStatus = tableColumns(db, "nodes").has("status");
  const active = (qual: string) =>
    hasStatus ? `${qual}.status = 'active'` : "1=1";
  const row = db.execSqlFirst(`
    SELECT count(*) AS n FROM nodes p
    WHERE ${active("p")}
      AND (SELECT count(*) FROM nodes c
           WHERE c.parent_id = p.id AND ${active("c")}) >= 5
      AND NOT EXISTS (
        SELECT 1 FROM nodes d
        WHERE d.parent_id = p.id AND d.kind = 'digest' AND ${active("d")}
      )
  `) as { n: number } | undefined;
  return row?.n ?? 0;
}

/** Set schema_version to the fork target (step 10). */
export function markMigrated(db: KnowledgeDB): void {
  db.setMetaValue("schema_version", MIGRATION_TARGET_SCHEMA_VERSION);
}

/**
 * Full CLI migration: dry-run prints the plan without writing anything;
 * apply = backup + schema + id repair + meta, then marks schema_version=2.
 * Idempotent: a second apply reports "alreadyOk" and changes nothing.
 */
export async function runMigration(
  db: KnowledgeDB,
  opts: { apply: boolean; backup?: (dbPath: string) => string | null; dbPath?: string }
): Promise<MigrationReport> {
  db.assertIntegrity();
  const report = emptyReport();

  // R01: backup precedes pending schema migrations, including v<4 edge
  // dedup and persistent PRAGMAs. SDK callers must open autoMigrate:false;
  // the CLI already snapshots before opening and supplies that same path.
  // snapshotDb includes committed WAL frames without a checkpoint (S-01).
  if (opts.apply) {
    if (opts.backup && opts.dbPath) {
      const backupPath = opts.backup(opts.dbPath);
      if (backupPath) report.applied.push(`backup: ${backupPath}`);
    }
    db.runPendingMigrations();
  }

  // Read-only previews (also shown in dry-run).
  report.digestPending = countDigestPending(db);
  const repairPlan = planIdRepair(db);

  if (!opts.apply) {
    // Dry-run: nothing written. Surface what apply WOULD do.
    report.warnings.push(`dry run: ${repairPlan.entries.length} id(s) would be renamed`);
    if ((repairPlan.unresolvedDescendants ?? 0) > 0) {
      report.warnings.push(`dry run: ${repairPlan.unresolvedDescendants} unresolved descendant id(s) require parent repair`);
    }
    const stamped = db.getMetaValue("embed_model");
    const unknownVectors =
      stamped === undefined
        ? (db.execSqlFirst(
            "SELECT count(*) AS n FROM nodes WHERE embedding IS NOT NULL"
          ) as { n: number }).n
        : 0;
    report.reembedNeeded =
      (stamped !== undefined && stamped !== CURRENT_EMBED_MODEL) ||
      unknownVectors > 0;
    if (unknownVectors > 0) {
      report.warnings.push(
        `reembed required: ${unknownVectors} vectors of unknown model`
      );
    }
    return report;
  }

  ensureSchema(db, report);
  ensureEmbedMeta(db, report);

  // М5: VACUUM may renumber rowids — rebuild the FTS index on every apply
  // and verify the counts match.
  if (tableExists(db, "nodes_fts")) {
    db.execSql("INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')");
    report.applied.push("rebuilt nodes_fts (М5)");
  }
  if (tableExists(db, "nodes_fts_tri")) {
    db.execSql("INSERT INTO nodes_fts_tri(nodes_fts_tri) VALUES('rebuild')");
    report.applied.push("rebuilt nodes_fts_tri (М5)");
  }

  // Step 7: repair legacy ids.
  if ((repairPlan.unresolvedDescendants ?? 0) > 0) {
    throw new Error(`id repair has ${repairPlan.unresolvedDescendants} unresolved descendant(s); repair missing or conflicting parents first`);
  }
  if (repairPlan.entries.length > 0 || repairPlan.conflicts.length > 0) {
    const result = applyIdRepair(db, repairPlan);
    report.repairedIds = result.renamed;
    report.skippedIdConflicts = result.skipped;
    report.applied.push(`repaired ${result.renamed} legacy id(s)`);
  }

  // Step 9: build digests for parents with >=5 children (T6).
  try {
    const { rebuildDigests } = await import("../../digest.js");
    // embed:false — migration must not trigger a model download; reembed covers vectors later.
    const { built } = await rebuildDigests(db, undefined, { embed: false });
    if (built.length > 0) {
      report.applied.push(`built ${built.length} digest(s)`);
    }
  } catch (err) {
    report.warnings.push(
      `digest building failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  markMigrated(db);
  return report;
}
