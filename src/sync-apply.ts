import { KnowledgeDB, SCHEMA14_LAZY_DDL, type VectorGeneration } from "./db.js";
import type { NodeRow } from "./types.js";

/**
 * Tables holding synchronized knowledge state (written by MergeEngine and
 * applied in-place into the live database). Telemetry (`timeline`, `usage`),
 * local metadata (`meta`), and derived indexes (FTS, `nodes_vec`) are excluded.
 */
export const KNOWLEDGE_TABLES = [
  "nodes",
  "edges",
  "merge_conflicts",
  "support_baselines",
  "support_revisions",
  "slots",
  "trails",
  "trail_members",
  "node_artifacts",
  "status_history",
  "aliases",
  "digest_sources",
  "provenance_audit_runs",
] as const;

export type KnowledgeTable = (typeof KNOWLEDGE_TABLES)[number];

/** Summary of changes applied by {@link applyIntoLive}. */
export interface ApplyResult {
  inserted: number;
  updated: number;
  deleted: number;
  vectors: {
    published: number;
    cleared: number;
    deferred: number;
  };
}

interface TableInfoColumn {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: unknown;
  pk: number;
}

interface TableSchema {
  columns: string[];
  pkColumns: string[];
  useRowid: boolean;
}

const LAZY_KNOWLEDGE_TABLES: ReadonlySet<string> = new Set<string>(
  Object.keys(SCHEMA14_LAZY_DDL)
);

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function tableExists(db: KnowledgeDB, table: string): boolean {
  return (
    db.execSqlFirst(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
      table
    ) !== undefined
  );
}

function ensureLazyKnowledgeTable(db: KnowledgeDB, table: string): void {
  if (!LAZY_KNOWLEDGE_TABLES.has(table)) return;
  if (tableExists(db, table)) return;
  db.ensureSchemaTable(table as keyof typeof SCHEMA14_LAZY_DDL);
}

function toBytes(value: unknown): Uint8Array | null {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;

  const bytesA = toBytes(a);
  const bytesB = toBytes(b);
  if (bytesA !== null && bytesB !== null) {
    if (bytesA.byteLength !== bytesB.byteLength) return false;
    for (let i = 0; i < bytesA.byteLength; i++) {
      if (bytesA[i] !== bytesB[i]) return false;
    }
    return true;
  }

  return false;
}

/**
 * Compare two database rows column-by-column. BLOB values (`Buffer`,
 * `Uint8Array`, `ArrayBuffer`) are compared byte-for-byte.
 *
 * @param a First row record.
 * @param b Second row record.
 * @param columns Optional column subset to compare; defaults to the union of keys.
 * @returns True when every compared column is equal.
 */
export function rowsEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  columns?: readonly string[]
): boolean {
  if (columns) {
    for (const col of columns) {
      if (!valuesEqual(a[col], b[col])) return false;
    }
    return true;
  }

  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!valuesEqual(a[key], b[key])) return false;
  }
  return true;
}

/**
 * Return primary key columns of `table` ordered by `PRAGMA table_info` `pk`
 * position, or `["rowid"]` when the table has no declared primary key.
 *
 * @param db Database connection.
 * @param table Table name.
 * @returns Ordered primary key column names.
 */
export function primaryKeyColumns(db: KnowledgeDB, table: string): string[] {
  const info = db.pragma(`table_info(${quoteIdent(table)})`) as TableInfoColumn[];
  const pkCols = info
    .filter((col) => col.pk > 0)
    .sort((x, y) => x.pk - y.pk)
    .map((col) => col.name);
  return pkCols.length > 0 ? pkCols : ["rowid"];
}

function getTableSchema(db: KnowledgeDB, table: string): TableSchema {
  const info = db.pragma(`table_info(${quoteIdent(table)})`) as TableInfoColumn[];
  const columns = info.map((col) => col.name);
  const pkCols = info
    .filter((col) => col.pk > 0)
    .sort((x, y) => x.pk - y.pk)
    .map((col) => col.name);
  if (pkCols.length > 0) {
    return { columns, pkColumns: pkCols, useRowid: false };
  }
  return { columns, pkColumns: ["rowid"], useRowid: true };
}

function rowKey(row: Record<string, unknown>, pkColumns: readonly string[]): string {
  return JSON.stringify(
    pkColumns.map((col) => {
      const value = row[col];
      const bytes = toBytes(value);
      if (bytes !== null) {
        return { __blob: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex") };
      }
      if (typeof value === "bigint") {
        return { __bigint: value.toString() };
      }
      return value ?? null;
    })
  );
}

function readTableRows(
  db: KnowledgeDB,
  table: string,
  schema: TableSchema
): Map<string, Record<string, unknown>> {
  const selectCols = schema.useRowid
    ? ["rowid", ...schema.columns.map(quoteIdent)]
    : schema.columns.map(quoteIdent);
  const orderBy = schema.pkColumns.map(quoteIdent).join(", ");
  const rows = db.execSqlAll(
    `SELECT ${selectCols.join(", ")} FROM ${quoteIdent(table)} ORDER BY ${orderBy}`
  ) as Array<Record<string, unknown>>;
  const map = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    map.set(rowKey(row, schema.pkColumns), row);
  }
  return map;
}

function toBufferOrNull(value: unknown): Buffer | null {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return value;
  const bytes = toBytes(value);
  if (bytes !== null) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return null;
}

function normalizeSqlParam(value: unknown): unknown {
  if (value === undefined) return null;
  const bytes = toBytes(value);
  if (bytes !== null) {
    return Buffer.isBuffer(value)
      ? value
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return value;
}

function isValidEmbeddingBuffer(buffer: Buffer, expectedDim: number): boolean {
  if (buffer.length === 0 || buffer.length % 4 !== 0) return false;
  const count = buffer.length / 4;
  if (expectedDim > 0 && count !== expectedDim) return false;
  let norm = 0;
  for (let i = 0; i < count; i++) {
    const val = buffer.readFloatLE(i * 4);
    if (!Number.isFinite(val)) return false;
    norm += val * val;
  }
  return norm > 0 && Number.isFinite(norm);
}

function asNodeRow(row: Record<string, unknown>): NodeRow {
  return row as unknown as NodeRow;
}

function reconcileNodeVectors(
  live: KnowledgeDB,
  deletedIds: readonly string[],
  changedNodes: ReadonlyArray<{ before: NodeRow | undefined; after: NodeRow }>,
  activeGeneration: VectorGeneration | null
): ApplyResult["vectors"] {
  let published = 0;
  let cleared = 0;
  let deferred = 0;

  for (const id of deletedIds) {
    live.clearNodeVector(id);
    cleared++;
  }

  for (const { before, after } of changedNodes) {
    if (!live.isVectorEligibleNode(after)) {
      live.clearNodeVector(after.id);
      cleared++;
      continue;
    }

    const beforeEmb = before ? toBufferOrNull(before.embedding) : null;
    const afterEmb = toBufferOrNull(after.embedding);
    const beforeGen = before ? (before.embedding_generation ?? null) : null;
    const afterGen = after.embedding_generation ?? null;
    const embChanged = !valuesEqual(beforeEmb, afterEmb);
    const genChanged = beforeGen !== afterGen;
    const textChanged =
      before !== undefined &&
      (before.name !== after.name ||
        before.kind !== after.kind ||
        before.summary !== after.summary);
    const becameEligible = before !== undefined && !live.isVectorEligibleNode(before);

    if (!before || embChanged || genChanged || textChanged || becameEligible) {
      if (
        activeGeneration !== null &&
        afterEmb !== null &&
        afterGen === activeGeneration.generation &&
        isValidEmbeddingBuffer(afterEmb, activeGeneration.dim)
      ) {
        const ok = live.publishNodeEmbedding(
          {
            ...activeGeneration,
            id: after.id,
            name: after.name,
            kind: after.kind,
            summary: after.summary,
          },
          afterEmb
        );
        if (ok) {
          published++;
        } else {
          deferred++;
        }
      } else {
        // Foreign generation, missing embedding, or invalid embedding:
        // do not publish into nodes_vec; the node will be picked up by
        // getNodesNeedingReembed catch-up. Only call clearNodeVector when
        // the merged row itself carries no embedding (keeps nodes identical
        // to merged and preserves idempotency while dropping stale nodes_vec).
        if (afterEmb === null && afterGen === null && before !== undefined) {
          live.clearNodeVector(after.id);
          cleared++;
        } else {
          deferred++;
        }
      }
    }
  }

  return { published, cleared, deferred };
}

function diffTable(
  live: KnowledgeDB,
  source: KnowledgeDB,
  table: string,
  options: {
    trackNodeChanges?: {
      deletedIds: string[];
      changedNodes: Array<{ before: NodeRow | undefined; after: NodeRow }>;
    };
  } = {}
): { inserted: number; updated: number; deleted: number } {
  const sourceExists = tableExists(source, table);
  let liveExists = tableExists(live, table);

  if (!sourceExists && !liveExists) {
    return { inserted: 0, updated: 0, deleted: 0 };
  }

  if (sourceExists && !liveExists) {
    ensureLazyKnowledgeTable(live, table);
    liveExists = tableExists(live, table);
    if (!liveExists) {
      throw new Error(`Cannot apply table "${table}": table does not exist in target database.`);
    }
  }

  const liveSchema = getTableSchema(live, table);
  const liveRows = readTableRows(live, table, liveSchema);

  let sourceRows: Map<string, Record<string, unknown>>;
  let commonColumns: string[];
  if (sourceExists) {
    const sourceSchema = getTableSchema(source, table);
    const sourceColSet = new Set(sourceSchema.columns);
    commonColumns = liveSchema.columns.filter((col) => sourceColSet.has(col));
    sourceRows = readTableRows(source, table, {
      columns: commonColumns,
      pkColumns: liveSchema.pkColumns,
      useRowid: liveSchema.useRowid,
    });
  } else {
    commonColumns = liveSchema.columns;
    sourceRows = new Map();
  }

  const pkSet = new Set(liveSchema.pkColumns);
  const nonPkColumns = commonColumns.filter((col) => !pkSet.has(col));
  const quotedTable = quoteIdent(table);
  const whereClause = liveSchema.pkColumns
    .map((col) => `${quoteIdent(col)} = ?`)
    .join(" AND ");

  const toDelete: Array<Record<string, unknown>> = [];
  const toInsert: Array<Record<string, unknown>> = [];
  const toUpdate: Array<{ before: Record<string, unknown>; after: Record<string, unknown> }> = [];

  for (const [key, liveRow] of liveRows) {
    const srcRow = sourceRows.get(key);
    if (!srcRow) {
      toDelete.push(liveRow);
    } else if (!rowsEqual(liveRow, srcRow, commonColumns)) {
      toUpdate.push({ before: liveRow, after: srcRow });
    }
  }

  for (const [key, srcRow] of sourceRows) {
    if (!liveRows.has(key)) {
      toInsert.push(srcRow);
    }
  }

  const runDeletes = (): void => {
    if (toDelete.length === 0) return;
    const deleteSql = `DELETE FROM ${quotedTable} WHERE ${whereClause}`;
    for (const row of toDelete) {
      const pkParams = liveSchema.pkColumns.map((col) => normalizeSqlParam(row[col]));
      live.execSqlRun(deleteSql, ...pkParams);
      if (options.trackNodeChanges) {
        options.trackNodeChanges.deletedIds.push(String(row.id));
      }
    }
  };

  let updated = 0;
  const runUpdates = (): void => {
    if (toUpdate.length === 0) return;
    if (table === "edges") {
      // `edges` has secondary UNIQUE index `idx_edges_unique(from_id, to_id, relation)`
      // separate from PK `id`. Deleting and reinserting only changed rows avoids
      // transient UNIQUE collisions when two rows swap/shift keys while keeping
      // unchanged rows untouched.
      const deleteSql = `DELETE FROM ${quotedTable} WHERE ${whereClause}`;
      for (const { before } of toUpdate) {
        const pkParams = liveSchema.pkColumns.map((col) => normalizeSqlParam(before[col]));
        live.execSqlRun(deleteSql, ...pkParams);
      }
      const insertCols = liveSchema.useRowid
        ? ["rowid", ...commonColumns]
        : commonColumns;
      const insertSql = `INSERT INTO ${quotedTable} (${insertCols.map(quoteIdent).join(", ")}) VALUES (${insertCols.map(() => "?").join(", ")})`;
      for (const { after } of toUpdate) {
        const params = insertCols.map((col) => normalizeSqlParam(after[col]));
        live.execSqlRun(insertSql, ...params);
        updated++;
      }
    } else if (nonPkColumns.length > 0) {
      const setClause = nonPkColumns.map((col) => `${quoteIdent(col)} = ?`).join(", ");
      const updateSql = `UPDATE ${quotedTable} SET ${setClause} WHERE ${whereClause}`;
      for (const { before, after } of toUpdate) {
        const setParams = nonPkColumns.map((col) => normalizeSqlParam(after[col]));
        const pkParams = liveSchema.pkColumns.map((col) => normalizeSqlParam(after[col]));
        live.execSqlRun(updateSql, ...setParams, ...pkParams);
        updated++;
        if (options.trackNodeChanges) {
          options.trackNodeChanges.changedNodes.push({
            before: asNodeRow(before),
            after: asNodeRow(after),
          });
        }
      }
    }
  };

  let inserted = 0;
  const runInserts = (): void => {
    if (toInsert.length === 0) return;
    const insertCols = liveSchema.useRowid
      ? ["rowid", ...commonColumns]
      : commonColumns;
    const insertSql = `INSERT INTO ${quotedTable} (${insertCols.map(quoteIdent).join(", ")}) VALUES (${insertCols.map(() => "?").join(", ")})`;
    for (const row of toInsert) {
      const params = insertCols.map((col) => normalizeSqlParam(row[col]));
      live.execSqlRun(insertSql, ...params);
      inserted++;
      if (options.trackNodeChanges) {
        options.trackNodeChanges.changedNodes.push({
          before: undefined,
          after: asNodeRow(row),
        });
      }
    }
  };

  if (table === "nodes") {
    // Insert & update before delete on `nodes` so re-parenting a child away
    // from a deleted parent never triggers ON DELETE SET NULL.
    runInserts();
    runUpdates();
    runDeletes();
  } else {
    // Delete removed rows first to free secondary UNIQUE constraints
    // (e.g. idx_edges_unique on edges(from_id, to_id, relation)).
    runDeletes();
    runUpdates();
    runInserts();
  }

  return { inserted, updated, deleted: toDelete.length };
}

/**
 * Apply the merged knowledge tables from `merged` into the live database
 * in-place. Must be called inside an already-open transaction on `live`
 * (e.g. `live.runInTransaction(...)`). Unchanged rows are never touched so
 * FTS triggers and existing `nodes_vec` entries remain undisturbed.
 *
 * @param live Live database inside an active write transaction.
 * @param merged Source database containing the merged knowledge state.
 * @returns Counts of inserted, updated, deleted rows and vector operations.
 */
export function applyIntoLive(live: KnowledgeDB, merged: KnowledgeDB): ApplyResult {
  live.pragma("defer_foreign_keys = ON");

  const activeGeneration = live.getVectorGeneration();
  const trackNodeChanges = {
    deletedIds: [] as string[],
    changedNodes: [] as Array<{ before: NodeRow | undefined; after: NodeRow }>,
  };

  let inserted = 0;
  let updated = 0;
  let deleted = 0;

  // Apply non-node tables that reference `nodes` (like `edges`) after `nodes`
  // or with deferred FK checks; deleting obsolete rows from child tables first
  // avoids ON DELETE CASCADE / SET NULL side effects on rows that stay.
  // Because `edges` has `ON DELETE CASCADE` on `nodes(id)` and `nodes` has
  // `ON DELETE SET NULL` on `parent_id`, applying child tables' deletes or
  // deferring FK checks handles ordering cleanly; running `edges` and
  // `trail_members` before `nodes` ensures deleting a node does not cascade
  // before `edges` diff runs, while `defer_foreign_keys = ON` allows inserting
  // new child rows before their parents are inserted.
  const applyOrder: readonly KnowledgeTable[] = [
    "edges",
    "trail_members",
    "nodes",
    "merge_conflicts",
    "support_baselines",
    "support_revisions",
    "slots",
    "trails",
    "node_artifacts",
    "status_history",
    "aliases",
    "digest_sources",
    "provenance_audit_runs",
  ];

  for (const table of applyOrder) {
    const res = diffTable(
      live,
      merged,
      table,
      table === "nodes" ? { trackNodeChanges } : undefined
    );
    inserted += res.inserted;
    updated += res.updated;
    deleted += res.deleted;
  }

  const violations = live.pragma("foreign_key_check") as Array<unknown>;
  if (violations.length > 0) {
    throw new Error(
      `Sync apply rejected: ${violations.length} foreign key violation(s) ` +
        `(first: ${JSON.stringify(violations[0])}).`
    );
  }

  const vectors = reconcileNodeVectors(
    live,
    trackNodeChanges.deletedIds,
    trackNodeChanges.changedNodes,
    activeGeneration
  );

  return { inserted, updated, deleted, vectors };
}

/**
 * Compare two databases row-by-row across the specified tables (defaulting to
 * {@link KNOWLEDGE_TABLES}). BLOB columns are compared byte-for-byte.
 *
 * @param a First database.
 * @param b Second database.
 * @param tables Tables to compare; defaults to `KNOWLEDGE_TABLES`.
 * @returns True when every compared table has identical rows in both databases.
 */
export function contentEquals(
  a: KnowledgeDB,
  b: KnowledgeDB,
  tables: readonly string[] = KNOWLEDGE_TABLES
): boolean {
  for (const table of tables) {
    const aExists = tableExists(a, table);
    const bExists = tableExists(b, table);

    if (!aExists && !bExists) continue;

    if (!aExists || !bExists) {
      const present = aExists ? a : b;
      const countRow = present.execSqlFirst(
        `SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`
      ) as { n: number };
      if (countRow.n > 0) return false;
      continue;
    }

    const schemaA = getTableSchema(a, table);
    const schemaB = getTableSchema(b, table);

    if (
      schemaA.columns.length !== schemaB.columns.length ||
      schemaA.columns.some((col, idx) => col !== schemaB.columns[idx])
    ) {
      const setB = new Set(schemaB.columns);
      if (
        schemaA.columns.length !== schemaB.columns.length ||
        schemaA.columns.some((col) => !setB.has(col))
      ) {
        return false;
      }
    }

    const rowsA = readTableRows(a, table, schemaA);
    const rowsB = readTableRows(b, table, {
      columns: schemaA.columns,
      pkColumns: schemaA.pkColumns,
      useRowid: schemaA.useRowid,
    });

    if (rowsA.size !== rowsB.size) return false;
    for (const [key, rowA] of rowsA) {
      const rowB = rowsB.get(key);
      if (!rowB) return false;
      if (!rowsEqual(rowA, rowB, schemaA.columns)) return false;
    }
  }

  return true;
}

/**
 * Replace all {@link KNOWLEDGE_TABLES} in `target` (typically `base.db`) with
 * the rows from `source` inside a single transaction, without renaming or
 * unlinking the target database file.
 *
 * @param target Target database (e.g. `base.db`).
 * @param source Source database (e.g. `shared.db`).
 */
export function replaceKnowledge(target: KnowledgeDB, source: KnowledgeDB): void {
  target.runInTransaction(() => {
    target.pragma("defer_foreign_keys = ON");

    const deleteOrder: readonly KnowledgeTable[] = [
      "edges",
      "trail_members",
      "merge_conflicts",
      "support_baselines",
      "support_revisions",
      "slots",
      "trails",
      "node_artifacts",
      "status_history",
      "aliases",
      "digest_sources",
      "provenance_audit_runs",
      "nodes",
    ];

    for (const table of deleteOrder) {
      if (tableExists(target, table)) {
        target.execSqlRun(`DELETE FROM ${quoteIdent(table)}`);
      }
    }

    for (const table of KNOWLEDGE_TABLES) {
      if (!tableExists(source, table)) continue;
      if (!tableExists(target, table)) {
        ensureLazyKnowledgeTable(target, table);
        if (!tableExists(target, table)) {
          throw new Error(`Cannot copy table "${table}": table does not exist in target database.`);
        }
      }

      const targetSchema = getTableSchema(target, table);
      const sourceSchema = getTableSchema(source, table);
      const sourceColSet = new Set(sourceSchema.columns);
      const commonColumns = targetSchema.columns.filter((col) => sourceColSet.has(col));
      const selectCols = targetSchema.useRowid
        ? ["rowid", ...commonColumns]
        : commonColumns;

      const rows = source.execSqlAll(
        `SELECT ${selectCols.map(quoteIdent).join(", ")} FROM ${quoteIdent(table)}`
      ) as Array<Record<string, unknown>>;

      if (rows.length === 0) continue;

      const insertSql = `INSERT INTO ${quoteIdent(table)} (${selectCols.map(quoteIdent).join(", ")}) VALUES (${selectCols.map(() => "?").join(", ")})`;
      for (const row of rows) {
        const params = selectCols.map((col) => normalizeSqlParam(row[col]));
        target.execSqlRun(insertSql, ...params);
      }
    }

    const violations = target.pragma("foreign_key_check") as Array<unknown>;
    if (violations.length > 0) {
      throw new Error(
        `replaceKnowledge rejected: ${violations.length} foreign key violation(s) ` +
          `(first: ${JSON.stringify(violations[0])}).`
      );
    }
  });
}
