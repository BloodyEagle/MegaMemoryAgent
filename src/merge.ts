import { randomUUID } from "crypto";
import fs from "node:fs";
import { KnowledgeDB, ReadonlyDbError } from "./db.js";
import { ensureSchema } from "./migrate-schema.js";
import type { NodeRow, EdgeRow, MergeResult, MergeConflictRow } from "./types.js";
import {
  MERGE_SUFFIX_LEFT,
  MERGE_SUFFIX_RIGHT,
  conflictEdgeMatches,
  hasMergeSuffix,
  resolveEdgeConflicts,
  stripMergeSuffix,
} from "./merge-conflicts.js";
// План 38 T3: тела перенесены в merge-conflicts.ts дословно; реэкспорт
// сохраняет публичные имена для merge-cli.ts и остальных потребителей.
export {
  MERGE_SUFFIX_LEFT,
  MERGE_SUFFIX_RIGHT,
  hasMergeSuffix,
  resolveEdgeConflicts,
  stripMergeSuffix,
} from "./merge-conflicts.js";

/**
 * F5: prefix for a carried snapshot row whose edge did not survive the merge.
 * Never equals a numeric edges.id, so the row can no longer anchor a live
 * pair by accident.
 */
export const DEAD_EDGE_KEY_PREFIX = "dead:";

export interface MergeOptions {
  leftLabel?: string;
  rightLabel?: string;
  base?: string;
}

/**
 * Convert ArrayBuffer or Buffer to Buffer for libsql compatibility.
 * libsql returns ArrayBuffer for BLOBs but expects Buffer when binding parameters.
 */
function toBuffer(data: Buffer | ArrayBuffer | null): Buffer | null {
  if (!data) return null;
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return null;
}

/**
 * Deep comparison of two nodes' content fields (ignoring timestamps, embedding, merge metadata).
 */
export function nodesAreIdentical(left: NodeRow, right: NodeRow): boolean {
  if (left.name !== right.name) return false;
  if (left.kind !== right.kind) return false;
  if (left.summary !== right.summary) return false;
  if ((left.why ?? "") !== (right.why ?? "")) return false;
  if ((left.parent_id ?? "") !== (right.parent_id ?? "")) return false;

  // Deep-compare file_refs (stored as JSON strings)
  const leftRefs = left.file_refs ? JSON.parse(left.file_refs) : null;
  const rightRefs = right.file_refs ? JSON.parse(right.file_refs) : null;
  if (JSON.stringify(leftRefs) !== JSON.stringify(rightRefs)) return false;

  // Check removed state
  const leftRemoved = left.removed_at !== null;
  const rightRemoved = right.removed_at !== null;
  if (leftRemoved !== rightRemoved) return false;

  // Plan 3 §5: lifecycle and epistemic axes must match — otherwise an
  // open/refuted divergence silently loses the refuted verdict when one
  // side's copy wins.
  if ((left.status ?? "active") !== (right.status ?? "active")) return false;
  if ((left.epistemic_status ?? null) !== (right.epistemic_status ?? null)) return false;
  // Semantic workflow state: a task/TTL/scope/tombstone divergence is real
  // content. Deliberately NOT here: claim_digest/claim_digest_at (a
  // wall-clock confirmation stamp — two honest copies of the same wording
  // would never merge, and both confirmations travel losslessly in the
  // revision journal carry, P-04) and created_via (per-database provenance:
  // a re-migrated copy gets the v12 backfill value where the original has
  // NULL; the merged node keeps the left copy verbatim either way).
  for (const field of ["task_state", "due_at", "valid_from", "valid_until", "status_scope", "removed_reason", "created_by_task"] as const) {
    if ((left[field] ?? null) !== (right[field] ?? null)) return false;
  }

  // Validation digests bind the verdict to wording and scope, not a clock.
  // Keep divergent evidence as separate versions instead of choosing a keeper.
  if ((left.validation_claim_digest ?? null) !== (right.validation_claim_digest ?? null)) return false;
  if ((left.validation_scope_digest ?? null) !== (right.validation_scope_digest ?? null)) return false;

  return true;
}

/**
 * Create a normalized edge key for comparison (ignoring IDs and timestamps).
 * JSON array, not `${a}|${b}` — pipe-joined keys collide for ("a|b", "c") and
 * ("a", "b|c") (plan-3-fixes-2 F11).
 */
export function edgeKey(e: EdgeRow): string {
  return JSON.stringify([e.from_id, e.to_id, e.relation, e.description ?? ""]);
}

/**
 * Compare two sets of edges by their content (from_id, to_id, relation, description).
 */
export function edgeSetsAreIdentical(left: EdgeRow[], right: EdgeRow[]): boolean {
  if (left.length !== right.length) return false;
  const leftKeys = new Set(left.map(edgeKey));
  const rightKeys = new Set(right.map(edgeKey));
  if (leftKeys.size !== rightKeys.size) return false;
  for (const k of leftKeys) {
    if (!rightKeys.has(k)) return false;
  }
  return true;
}

function variantSetsMatch(a: NodeRow[], b: NodeRow[]): boolean {
  if (a.length !== b.length) return false;
  const byId = new Map<string, NodeRow>();
  for (const row of b) byId.set(row.id, row);
  for (const row of a) {
    const other = byId.get(row.id);
    if (!other || !nodesAreIdentical(row, other)) return false;
  }
  return true;
}

function mergeConflictKey(
  c: Pick<MergeConflictRow, "merge_group" | "object_kind" | "object_key">
): string {
  return JSON.stringify([c.merge_group, c.object_kind, c.object_key]);
}

function mergeConflictsAreIdentical(a: MergeConflictRow, b: MergeConflictRow): boolean {
  return (
    a.format_version === b.format_version &&
    a.left_payload === b.left_payload &&
    a.right_payload === b.right_payload &&
    a.state === b.state &&
    (a.resolved_at ?? null) === (b.resolved_at ?? null) &&
    (a.resolution_json ?? null) === (b.resolution_json ?? null)
  );
}


/**
 * MergeEngine: Merges two knowledge.db files into an output file.
 *
 * Opens left and right DBs read-only, writes to a fresh output DB.
 * Detects conflicts, assigns merge_group UUIDs, and sets needs_merge flags.
 */
export class MergeEngine {
  merge(
    leftPath: string,
    rightPath: string,
    outputPath: string,
    options?: MergeOptions
  ): MergeResult {
    const leftLabel = options?.leftLabel ?? "left";
    const rightLabel = options?.rightLabel ?? "right";

    // S-04: output публикуется атомарно. Новый файл собирается в памяти и
    // выгружается одним VACUUM INTO — провал merge вообще не создаёт
    // outputPath. Для существующего output (--into) атомарность даёт
    // транзакция: откат оставляет файл байт-в-байт прежним.
    const existedBefore = fs.existsSync(outputPath);
    const leftDb = new KnowledgeDB(leftPath, { readonly: true });
    let rightDb: KnowledgeDB | undefined;
    let baseDb: KnowledgeDB | undefined;
    let outputDb: KnowledgeDB | undefined;

    try {
      rightDb = new KnowledgeDB(rightPath, { readonly: true });
      if (options?.base) {
        try {
          baseDb = new KnowledgeDB(options.base, { readonly: true });
        } catch (err) {
          if (
            err instanceof ReadonlyDbError &&
            (err.code === "SCHEMA_TOO_OLD_READONLY" || err.code === "SCHEMA_TOO_NEW_READONLY")
          ) {
            throw new Error(
              "Merge rejected: base must use the current source schema; nothing was published."
            );
          }
          throw err;
        }
        if (baseDb.getUserVersion() !== leftDb.getUserVersion()) {
          throw new Error(
            "Merge rejected: base must use the current source schema; nothing was published."
          );
        }
      }
      // Reject unsupported multiplicity BEFORE opening/migrating --into.
      // The existing schema cannot retain a third payload under two suffixes.
      const leftAll = leftDb.getAllNodesRaw();
      const rightAll = rightDb.getAllNodesRaw();
      const baseByCanonical = new Map<string, NodeRow[]>();
      if (baseDb) {
        for (const row of baseDb.getAllNodesRaw()) {
          const id = stripMergeSuffix(row.id);
          const list = baseByCanonical.get(id) ?? [];
          list.push(row);
          baseByCanonical.set(id, list);
        }
      }
      const leftByCanonical = new Map<string, NodeRow[]>();
      const rightByCanonical = new Map<string, NodeRow[]>();
      const canonicalIds = new Set<string>();
      for (const row of leftAll) {
        const id = stripMergeSuffix(row.id);
        canonicalIds.add(id);
        const list = leftByCanonical.get(id) ?? [];
        list.push(row);
        leftByCanonical.set(id, list);
      }
      for (const row of rightAll) {
        const id = stripMergeSuffix(row.id);
        canonicalIds.add(id);
        const list = rightByCanonical.get(id) ?? [];
        list.push(row);
        rightByCanonical.set(id, list);
      }
      for (const id of canonicalIds) {
        const leftRows = leftByCanonical.get(id) ?? [];
        const rightRows = rightByCanonical.get(id) ?? [];
        const baseRows = baseByCanonical.get(id) ?? [];
        let rowsToCheck: NodeRow[];
        if (baseDb && baseRows.length > 0) {
          const leftMatches = variantSetsMatch(leftRows, baseRows);
          const rightMatches = variantSetsMatch(rightRows, baseRows);
          if (leftMatches && !rightMatches && rightRows.length > 0) {
            rowsToCheck = rightRows;
          } else if (rightMatches && !leftMatches && leftRows.length > 0) {
            rowsToCheck = leftRows;
          } else {
            rowsToCheck = [...leftRows, ...rightRows];
          }
        } else {
          rowsToCheck = [...leftRows, ...rightRows];
        }
        const versions: NodeRow[] = [];
        for (const row of rowsToCheck) {
          if (!versions.some((version) => nodesAreIdentical(version, row))) versions.push(row);
          if (versions.length > 2) {
            throw new Error(
              `Merge rejected: unsupported ${versions.length} versions for "${id}"; ` +
                `at most two distinct payloads are supported. Resolve the source conflicts first. Nothing was published.`
            );
          }
        }
      }
      const targetDb = new KnowledgeDB(existedBefore ? outputPath : ":memory:", existedBefore ? { autoMigrate: false } : {});
      if (existedBefore && targetDb.getUserVersion() !== leftDb.getUserVersion()) {
        targetDb.close();
        throw new Error("Merge rejected: existing output must use the current source schema; migrate an owned copy first.");
      }
      outputDb = targetDb;
      const sourceRight = rightDb;
      const sourceBase = baseDb;
      const result = targetDb.runInTransaction(() => {
        ensureSchema(targetDb);
        if (leftDb.execSqlFirst("SELECT 1 FROM sqlite_master WHERE name='digest_sources'") || sourceRight.execSqlFirst("SELECT 1 FROM sqlite_master WHERE name='digest_sources'")) {
          targetDb.ensureDigestSourcesTable();
        }
        if (leftDb.execSqlFirst("SELECT 1 FROM sqlite_master WHERE name='provenance_audit_runs'") || sourceRight.execSqlFirst("SELECT 1 FROM sqlite_master WHERE name='provenance_audit_runs'")) {
          targetDb.ensureProvenanceAuditTable();
        }
        // S-04: порядок записи родители-до-дети больше не нужен — проверки
        // FK отложены до COMMIT, поэтому повреждённый родитель из импорта
        // валит весь merge, а не одну вставку.
        targetDb.pragma("defer_foreign_keys = ON");
        const result = this.performMerge(leftDb, sourceRight, targetDb, leftLabel, rightLabel, sourceBase);
        // Явная проверка даёт внятное сообщение вместо общего сбоя COMMIT.
        const violations = targetDb.pragma("foreign_key_check") as Array<unknown>;
        if (violations.length > 0) {
          throw new Error(
            `Merge rejected: the merged graph has ${violations.length} foreign key violation(s) ` +
              `(first: ${JSON.stringify(violations[0])}) — fix the source and retry. Nothing was published.`
          );
        }
        return result;
      });
      if (!existedBefore) {
        // Публикация готового снимка: VACUUM INTO вне транзакции пишет
        // полный файл целиком — частичный output невозможен, файл никем
        // не держится открытым (rename после close на Windows держит EBUSY).
        targetDb.execSqlRun("VACUUM INTO ?", outputPath);
      }
      return result;
    } finally {
      leftDb.close();
      rightDb?.close();
      baseDb?.close();
      outputDb?.close();
    }
  }

  private performMerge(
    leftDb: KnowledgeDB,
    rightDb: KnowledgeDB,
    outputDb: KnowledgeDB,
    leftLabel: string,
    rightLabel: string,
    baseDb?: KnowledgeDB
  ): MergeResult {
    const leftNodes = leftDb.getAllNodesRaw();
    const rightNodes = rightDb.getAllNodesRaw();
    const leftEdges = leftDb.getAllEdgesRaw();
    const rightEdges = rightDb.getAllEdgesRaw();

    const baseNodeMap = new Map<string, NodeRow>();
    const baseVariantsByCanonical = new Map<string, NodeRow[]>();
    const baseEdgeMapByEnds = new Map<string, EdgeRow>();
    const baseConflictMap = new Map<string, MergeConflictRow>();
    const leftConflictMap = new Map<string, MergeConflictRow>();
    const rightConflictMap = new Map<string, MergeConflictRow>();
    if (baseDb) {
      for (const n of baseDb.getAllNodesRaw()) {
        if (!hasMergeSuffix(n.id)) baseNodeMap.set(n.id, n);
        const canonical = stripMergeSuffix(n.id);
        const list = baseVariantsByCanonical.get(canonical) ?? [];
        list.push(n);
        baseVariantsByCanonical.set(canonical, list);
      }
      for (const e of baseDb.getAllEdgesRaw()) {
        baseEdgeMapByEnds.set(JSON.stringify([e.from_id, e.to_id, e.relation]), e);
      }
      for (const c of baseDb.getMergeConflicts(undefined, true)) {
        baseConflictMap.set(mergeConflictKey(c), c);
      }
      for (const c of leftDb.getMergeConflicts(undefined, true)) {
        leftConflictMap.set(mergeConflictKey(c), c);
      }
      for (const c of rightDb.getMergeConflicts(undefined, true)) {
        rightConflictMap.set(mergeConflictKey(c), c);
      }
    }

    // Plan 4 §5 (import): a live informed_by cycle expressible in a single
    // row (u -> u) rejects the whole file BEFORE any write — the output must
    // not contain half-written data. Tombstoned rows are history and are not
    // a violation.
    for (const e of [...leftEdges, ...rightEdges]) {
      if (
        e.relation === "informed_by" &&
        e.removed_at === null &&
        e.from_id === e.to_id
      ) {
        throw new Error(
          `Merge rejected: live informed_by self-loop "${e.from_id}" in a source file — ` +
            `the relation is a strict DAG. Fix the source and retry.`
        );
      }
    }

    const leftNodeMap = new Map<string, NodeRow>();
    const rightNodeMap = new Map<string, NodeRow>();
    const leftVariantsByCanonical = new Map<string, NodeRow[]>();
    const rightVariantsByCanonical = new Map<string, NodeRow[]>();

    for (const n of leftNodes) {
      leftNodeMap.set(n.id, n);
      const canonical = stripMergeSuffix(n.id);
      if (!leftVariantsByCanonical.has(canonical)) leftVariantsByCanonical.set(canonical, []);
      leftVariantsByCanonical.get(canonical)!.push(n);
    }
    for (const n of rightNodes) {
      rightNodeMap.set(n.id, n);
      const canonical = stripMergeSuffix(n.id);
      if (!rightVariantsByCanonical.has(canonical)) rightVariantsByCanonical.set(canonical, []);
      rightVariantsByCanonical.get(canonical)!.push(n);
    }

    // Build edge maps keyed by node ID
    const leftEdgeMap = new Map<string, EdgeRow[]>();
    const rightEdgeMap = new Map<string, EdgeRow[]>();

    for (const e of leftEdges) {
      if (!leftEdgeMap.has(e.from_id)) leftEdgeMap.set(e.from_id, []);
      leftEdgeMap.get(e.from_id)!.push(e);
    }
    for (const e of rightEdges) {
      if (!rightEdgeMap.has(e.from_id)) rightEdgeMap.set(e.from_id, []);
      rightEdgeMap.get(e.from_id)!.push(e);
    }

    // Collect all unique IDs (strip any existing merge suffixes to get canonical IDs)
    const allIds = new Set<string>();
    for (const id of leftNodeMap.keys()) allIds.add(stripMergeSuffix(id));
    for (const id of rightNodeMap.keys()) allIds.add(stripMergeSuffix(id));

    const result: MergeResult = {
      clean: 0,
      conceptConflicts: 0,
      edgeConflicts: 0,
      removedClean: 0,
      mergeGroups: [],
    };

    const now = new Date().toISOString().replace("T", " ").replace("Z", "");

    // Deferred edge operations — nodes are inserted first, then edges, so a
    // deferred edge never references a node that has not been inserted yet.
    type DeferredEdge = {
      from_id: string;
      to_id: string;
      relation: string;
      description: string | null;
      created_at: string | null;
      merge_group: string | null;
      needs_merge: number;
      source_branch: string | null;
      merge_timestamp: string | null;
      removed_at: string | null;
      _originSide: "left" | "right"; // tracks which input DB this edge came from
      // F5: every SOURCE row this deferred edge represents — the winner of a
      // dedup plus the copies it absorbed. The support-baseline carry maps
      // edge_key through these, so a snapshot never migrates to an unrelated
      // edge just because the ends match.
      _srcEdgeIds: Array<{ side: "left" | "right"; id: number }>;
      // F9: edge provenance travels with the row (sources without the
      // columns honestly become 'unknown'/null).
      created_via: string | null;
      accepted_at: string | null;
      // Plan 44 (S1): original source endpoints before idRemapping, used to
      // match base edges when a preexisting conflict was resolved via base.
      _origFromId?: string;
      _origToId?: string;
    };
    const deferredEdges: DeferredEdge[] = [];

    // S-05: pre-existing копии едут в общий список вербатим — выбор
    // live/tombstone и версии rationale делает единая группировка при
    // вставке, «первый встретился» в дедуп-ключе больше не решает исход
    // (старый ключ без removed_at оживлял удалённое ребро).
    const deferPreexistingEdge = (
      e: EdgeRow,
      originSide: "left" | "right"
    ): void => {
      deferredEdges.push({
        from_id: e.from_id,
        to_id: e.to_id,
        relation: e.relation,
        description: e.description,
        created_at: e.created_at,
        merge_group: e.merge_group,
        needs_merge: e.needs_merge,
        source_branch: e.source_branch,
        merge_timestamp: e.merge_timestamp,
        removed_at: e.removed_at ?? null,
        _originSide: originSide,
        _srcEdgeIds: [{ side: originSide, id: e.id }],
        created_via: e.created_via ?? "unknown",
        accepted_at: e.accepted_at ?? null,
        _origFromId: e.from_id,
        _origToId: e.to_id,
      });
    };

    // Plan 44 §2.3 (I8): a tombstone winning via 3-way cannot delete a node
    // that still has a live incoming informed_by edge from a live node in the
    // combined graph (mirrors removeConcept's supporters predicate).
    const hasLiveInformedBySupporter = (canonicalTargetId: string): boolean => {
      const incomingByFrom = new Map<string, Array<{ edge: EdgeRow; side: "left" | "right" }>>();
      const collect = (edges: EdgeRow[], side: "left" | "right"): void => {
        for (const e of edges) {
          if (e.relation !== "informed_by") continue;
          if (stripMergeSuffix(e.to_id) !== canonicalTargetId) continue;
          const fromCanonical = stripMergeSuffix(e.from_id);
          if (fromCanonical === canonicalTargetId) continue;
          let list = incomingByFrom.get(fromCanonical);
          if (!list) {
            list = [];
            incomingByFrom.set(fromCanonical, list);
          }
          list.push({ edge: e, side });
        }
      };
      collect(leftEdges, "left");
      collect(rightEdges, "right");

      for (const [fromCanonical, entries] of incomingByFrom) {
        const baseEdge = baseEdgeMapByEnds.get(
          JSON.stringify([fromCanonical, canonicalTargetId, "informed_by"])
        );
        let active = entries;
        if (baseEdge && entries.length > 1) {
          const changed = entries.filter(
            ({ edge }) =>
              (edge.removed_at !== null) !== (baseEdge.removed_at !== null) ||
              (edge.description ?? "") !== (baseEdge.description ?? "") ||
              edge.needs_merge !== baseEdge.needs_merge
          );
          if (changed.length > 0 && changed.length < entries.length) {
            active = changed;
          }
        }
        if (active.some(({ edge }) => edge.removed_at !== null)) continue;

        const sourceAlive = active.some(({ edge, side }) => {
          const nodeMap = side === "left" ? leftNodeMap : rightNodeMap;
          const fromRow = nodeMap.get(edge.from_id);
          return fromRow !== undefined && fromRow.removed_at === null;
        });
        if (sourceAlive) return true;
      }
      return false;
    };

    // ---- PASS 0: план идентичностей ДО любой записи (S-04) ----
    // Какая копия станет ::left/::right, какая останется чистой — решается
    // сразу для всех canonical id, поэтому parent_id ребёнка можно
    // перемапить на вариант своего родителя ещё до вставки, даже если
    // родитель идёт позже ребёнка в порядке входов.

    type NodeDecision =
      | { kind: "only"; row: NodeRow; side: "left" | "right"; finalId: string }
      | { kind: "identical"; row: NodeRow; side: "left" | "right"; finalId: string }
      | {
          kind: "resolved";
          row: NodeRow;
          side: "left" | "right";
          finalId: string;
          loserVariantIds?: string[];
          loserSide?: "left" | "right";
        }
      | { kind: "conflict"; left: NodeRow; right: NodeRow; mergeGroup: string }
      | { kind: "preexisting"; rows: Array<{ row: NodeRow; side: "left" | "right"; finalId: string; sourceRow: NodeRow; sourceSide: "left" | "right" }> };

    const decisions = new Map<string, NodeDecision>();
    const conflictIds = new Set<string>();
    const idRemapping = new Map<string, string>(); // "side:canonicalId" → suffixedId

    for (const id of allIds) {
      const leftVariants = leftVariantsByCanonical.get(id) ?? [];
      const rightVariants = rightVariantsByCanonical.get(id) ?? [];
      const leftNode = leftNodeMap.get(id);
      const rightNode = rightNodeMap.get(id);

      // Every canonical AND suffixed row participates, even if an imported
      // suffix lacks flags. Never map an unseen canonical payload arbitrarily
      // onto an unresolved branch or let INSERT-first discard a same-id copy.
      const variants = [
        ...leftVariants.map((row) => ({ row, side: "left" as const })),
        ...rightVariants.map((row) => ({ row, side: "right" as const })),
      ];
      if (variants.some(({ row }) => hasMergeSuffix(row.id))) {
        // Plan 44 (S1 #4): 3-way resolution for preexisting conflicts.
        // If one side's variant set still equals base while the other changed
        // (e.g. resolved the conflict into canonical id), the changed side wins
        // and the unchanged side's suffixed ids remap onto the winner so its
        // edges and children stay attached.
        if (baseDb) {
          const baseVariants = baseVariantsByCanonical.get(id) ?? [];
          if (baseVariants.length > 0) {
            const leftMatchesBase = variantSetsMatch(leftVariants, baseVariants);
            const rightMatchesBase = variantSetsMatch(rightVariants, baseVariants);
            if (leftMatchesBase !== rightMatchesBase) {
              const winnerSide: "left" | "right" = leftMatchesBase ? "right" : "left";
              const loserSide: "left" | "right" = leftMatchesBase ? "left" : "right";
              const winnerVariants = winnerSide === "left" ? leftVariants : rightVariants;
              const loserVariants = loserSide === "left" ? leftVariants : rightVariants;

              if (winnerVariants.length === 1 && !hasMergeSuffix(winnerVariants[0].id)) {
                const winnerRow = winnerVariants[0];
                const loserHasLive = loserVariants.some((r) => r.removed_at === null);
                if (winnerRow.removed_at !== null && loserHasLive && hasLiveInformedBySupporter(id)) {
                  // Plan 44 (I8 / P1-3): do not silently apply a tombstone over a live node
                  // that still has live informed_by supporters; fall through to conflict group.
                  result.protectedTombstones = (result.protectedTombstones ?? 0) + 1;
                } else {
                  for (const lr of loserVariants) {
                    idRemapping.set(`${loserSide}:${lr.id}`, winnerRow.id);
                  }
                  idRemapping.set(`${loserSide}:${id}`, winnerRow.id);
                  decisions.set(id, {
                    kind: "resolved",
                    row: winnerRow,
                    side: winnerSide,
                    finalId: winnerRow.id,
                    loserVariantIds: loserVariants.map((r) => r.id),
                    loserSide,
                  });
                  result.resolvedByBase = (result.resolvedByBase ?? 0) + 1;
                  if (winnerRow.removed_at) result.removedClean++;
                  else result.clean++;
                  continue;
                }
              } else if (winnerVariants.length > 0) {
                const winnerIds = new Set(winnerVariants.map((r) => r.id));
                const existingGroup = winnerVariants.find(
                  (row) => row.needs_merge === 1 && row.merge_group
                )?.merge_group;
                const mergeGroup = existingGroup ?? randomUUID();
                if (!existingGroup) {
                  result.mergeGroups.push(mergeGroup);
                  result.conceptConflicts++;
                }
                const rows: Array<{
                  row: NodeRow;
                  side: "left" | "right";
                  finalId: string;
                  sourceRow: NodeRow;
                  sourceSide: "left" | "right";
                }> = [];
                for (const wr of winnerVariants) {
                  idRemapping.set(`${winnerSide}:${wr.id}`, wr.id);
                  rows.push({
                    row: {
                      ...wr,
                      needs_merge: 1,
                      merge_group: wr.merge_group ?? mergeGroup,
                      source_branch: wr.source_branch ?? (winnerSide === "left" ? leftLabel : rightLabel),
                      merge_timestamp: wr.merge_timestamp ?? now,
                    },
                    side: winnerSide,
                    finalId: wr.id,
                    sourceRow: wr,
                    sourceSide: winnerSide,
                  });
                }
                for (const lr of loserVariants) {
                  const targetId = winnerIds.has(lr.id) ? lr.id : winnerVariants[0].id;
                  const keeper = winnerVariants.find((r) => r.id === targetId) ?? winnerVariants[0];
                  idRemapping.set(`${loserSide}:${lr.id}`, targetId);
                  rows.push({
                    row: {
                      ...keeper,
                      needs_merge: 1,
                      merge_group: keeper.merge_group ?? mergeGroup,
                      source_branch: keeper.source_branch ?? (winnerSide === "left" ? leftLabel : rightLabel),
                      merge_timestamp: keeper.merge_timestamp ?? now,
                    },
                    side: winnerSide,
                    finalId: targetId,
                    sourceRow: lr,
                    sourceSide: loserSide,
                  });
                }
                decisions.set(id, { kind: "preexisting", rows });
                conflictIds.add(id);
                result.resolvedByBase = (result.resolvedByBase ?? 0) + 1;
                continue;
              }
            }
          }
        }

        const versions: Array<typeof variants> = [];
        for (const variant of variants) {
          const equivalent = versions.find((copies) => nodesAreIdentical(copies[0].row, variant.row));
          if (equivalent) equivalent.push(variant);
          else versions.push([variant]);
        }
        if (versions.length > 2) {
          throw new Error(
            `Merge rejected: unsupported ${versions.length} versions for "${id}"; ` +
              `at most two distinct payloads are supported. Resolve the source conflicts first. Nothing was published.`
          );
        }

        const representatives = versions.map((copies) =>
          copies.find(({ row }) => row.needs_merge === 1 && hasMergeSuffix(row.id)) ??
          copies.find(({ row }) => hasMergeSuffix(row.id)) ?? copies[0]
        );
        const usedIds = new Set<string>();
        const finalIds = representatives.map(({ row }) => {
          const preferred = hasMergeSuffix(row.id) ? row.id : `${id}${MERGE_SUFFIX_LEFT}`;
          const finalId = !usedIds.has(preferred) ? preferred :
            `${id}${preferred.endsWith(MERGE_SUFFIX_LEFT) ? MERGE_SUFFIX_RIGHT : MERGE_SUFFIX_LEFT}`;
          usedIds.add(finalId);
          return finalId;
        });
        const existingGroup = representatives.find(({ row }) => row.needs_merge === 1 && row.merge_group)?.row.merge_group;
        const mergeGroup = existingGroup ?? randomUUID();
        if (!existingGroup) {
          result.mergeGroups.push(mergeGroup);
          result.conceptConflicts++;
        }
        const rows = variants.map(({ row, side }) => {
          const version = versions.findIndex((copies) => copies.some((v) => v.row === row && v.side === side));
          const finalId = finalIds[version];
          idRemapping.set(`${side}:${row.id}`, finalId);
          const keeper = representatives[version];
          return {
            row: {
              ...keeper.row, needs_merge: 1,
              merge_group: keeper.row.merge_group ?? mergeGroup,
              source_branch: keeper.row.source_branch ?? (keeper.side === "left" ? leftLabel : rightLabel),
              merge_timestamp: keeper.row.merge_timestamp ?? now,
            },
            side: keeper.side,
            finalId,
            // Keep the source identity for edge collection below.
            sourceRow: row,
            sourceSide: side,
          };
        });
        decisions.set(id, { kind: "preexisting", rows });
        conflictIds.add(id);
        continue;
      }

      if (!leftNode && rightNode) {
        decisions.set(id, { kind: "only", row: rightNode, side: "right", finalId: id });
        if (rightNode.removed_at) result.removedClean++;
        else result.clean++;
      } else if (leftNode && !rightNode) {
        decisions.set(id, { kind: "only", row: leftNode, side: "left", finalId: id });
        if (leftNode.removed_at) result.removedClean++;
        else result.clean++;
      } else if (leftNode && rightNode) {
        if (nodesAreIdentical(leftNode, rightNode)) {
          // An equal payload is not a resolution of a saved marker.
          const keeper = rightNode.needs_merge === 1 && leftNode.needs_merge !== 1 ? rightNode : leftNode;
          decisions.set(id, { kind: "identical", row: keeper, side: keeper === rightNode ? "right" : "left", finalId: id });
          if (leftNode.removed_at) result.removedClean++;
          else result.clean++;
        } else {
          // Plan 44 (S1 #3): P3 3-way resolution before declaring a conflict.
          if (baseDb) {
            const baseNode = baseNodeMap.get(id);
            if (baseNode) {
              const leftMatchesBase = nodesAreIdentical(leftNode, baseNode);
              const rightMatchesBase = nodesAreIdentical(rightNode, baseNode);
              if (leftMatchesBase !== rightMatchesBase) {
                const winner = leftMatchesBase ? rightNode : leftNode;
                const winnerSide: "left" | "right" = leftMatchesBase ? "right" : "left";
                const loser = leftMatchesBase ? leftNode : rightNode;
                if (
                  winner.removed_at !== null &&
                  loser.removed_at === null &&
                  hasLiveInformedBySupporter(id)
                ) {
                  result.protectedTombstones = (result.protectedTombstones ?? 0) + 1;
                } else {
                  decisions.set(id, { kind: "resolved", row: winner, side: winnerSide, finalId: id });
                  result.resolvedByBase = (result.resolvedByBase ?? 0) + 1;
                  if (winner.removed_at) result.removedClean++;
                  else result.clean++;
                  continue;
                }
              }
            }
          }

          // Conflict — both copies with suffixed ids and a fresh group.
          const mergeGroup = randomUUID();
          result.mergeGroups.push(mergeGroup);
          result.conceptConflicts++;
          conflictIds.add(id);
          idRemapping.set(`left:${id}`, `${id}${MERGE_SUFFIX_LEFT}`);
          idRemapping.set(`right:${id}`, `${id}${MERGE_SUFFIX_RIGHT}`);
          decisions.set(id, { kind: "conflict", left: leftNode, right: rightNode, mergeGroup });
        }
      }
    }

    // ---- PASS 0b: финальные строки — parent_id перемаплен на вариант своей стороны ----
    const remapParent = (
      parentId: string | null,
      side: "left" | "right"
    ): string | null => {
      if (!parentId) return null;
      const exact = idRemapping.get(`${side}:${parentId}`);
      if (exact) return exact;
      const canonical = stripMergeSuffix(parentId);
      if (!conflictIds.has(canonical)) return parentId;
      return (
        idRemapping.get(`${side}:${canonical}`) ??
        idRemapping.get(`${side === "left" ? "right" : "left"}:${canonical}`) ??
        parentId
      );
    };

    // Plan 44 (P0-2): preserve embedding_generation for left nodes (same DB) so
    // in-place apply does not wipe local vectors or trigger mass FTS reindexing;
    // for right nodes, only adopt left's active generation when embed_model and
    // embed_profile match, otherwise leave null so catch-up reembed handles them.
    const leftEmbedModel = leftDb.getMetaValue("embed_model");
    const leftEmbedProfile = leftDb.getMetaValue("embed_profile");
    const rightEmbedModel = rightDb.getMetaValue("embed_model");
    const rightEmbedProfile = rightDb.getMetaValue("embed_profile");
    const leftActiveGen = leftDb.getVectorGeneration()?.generation ?? null;
    const rightModelCompatible =
      leftEmbedModel !== null &&
      leftEmbedModel === rightEmbedModel &&
      leftEmbedProfile === rightEmbedProfile &&
      leftActiveGen !== null;

    const resolveEmbeddingGeneration = (row: NodeRow, side: "left" | "right"): number | null => {
      if (side === "left") return row.embedding_generation ?? null;
      return row.embedding_generation != null && rightModelCompatible ? leftActiveGen : null;
    };

    const insertedNodeIds = new Set<string>();
    const insertPlanned = (row: NodeRow, side: "left" | "right"): void => {
      if (insertedNodeIds.has(row.id)) return;
      this.insertNodeAsIs(outputDb, row, resolveEmbeddingGeneration(row, side));
      insertedNodeIds.add(row.id);
    };

    for (const [id, d] of decisions) {
      if (d.kind === "only") {
        insertPlanned({ ...d.row, id: d.finalId, parent_id: remapParent(d.row.parent_id, d.side) }, d.side);
      } else if (d.kind === "identical" || d.kind === "resolved") {
        insertPlanned({ ...d.row, id: d.finalId, parent_id: remapParent(d.row.parent_id, d.side) }, d.side);
      } else if (d.kind === "conflict") {
        this.insertConflictNode(
          outputDb,
          { ...d.left, parent_id: remapParent(d.left.parent_id, "left") },
          `${id}${MERGE_SUFFIX_LEFT}`,
          d.mergeGroup,
          leftLabel,
          now,
          resolveEmbeddingGeneration(d.left, "left")
        );
        insertedNodeIds.add(`${id}${MERGE_SUFFIX_LEFT}`);
        this.insertConflictNode(
          outputDb,
          { ...d.right, parent_id: remapParent(d.right.parent_id, "right") },
          `${id}${MERGE_SUFFIX_RIGHT}`,
          d.mergeGroup,
          rightLabel,
          now,
          resolveEmbeddingGeneration(d.right, "right")
        );
        insertedNodeIds.add(`${id}${MERGE_SUFFIX_RIGHT}`);
      } else {
        for (const { row, side, finalId } of d.rows) {
          insertPlanned({ ...row, id: finalId, parent_id: remapParent(row.parent_id, side) }, side);
        }
      }
    }

    // ---- Отложенные рёбра конфликтных и pre-existing веток ----
    for (const [id, d] of decisions) {
      if (d.kind === "conflict") {
        const leftNodeEdges = leftEdgeMap.get(id) ?? [];
        const rightNodeEdges = rightEdgeMap.get(id) ?? [];
        const edgesConflict = !edgeSetsAreIdentical(leftNodeEdges, rightNodeEdges);

        if (edgesConflict && (leftNodeEdges.length > 0 || rightNodeEdges.length > 0)) {
          result.edgeConflicts++;
        }

        for (const e of leftNodeEdges) {
          deferredEdges.push({
            from_id: `${id}${MERGE_SUFFIX_LEFT}`,
            to_id: e.to_id, // will be remapped in pass 2
            relation: e.relation,
            description: e.description,
            created_at: e.created_at,
            merge_group: e.merge_group ?? (edgesConflict ? d.mergeGroup : null),
            needs_merge: edgesConflict || e.needs_merge === 1 ? 1 : 0,
            source_branch: e.source_branch ?? (edgesConflict ? leftLabel : null),
            merge_timestamp: e.merge_timestamp ?? (edgesConflict ? now : null),
            removed_at: e.removed_at ?? null,
            _originSide: "left",
            _srcEdgeIds: [{ side: "left", id: e.id }],
            created_via: e.created_via ?? "unknown",
            accepted_at: e.accepted_at ?? null,
          });
        }

        for (const e of rightNodeEdges) {
          deferredEdges.push({
            from_id: `${id}${MERGE_SUFFIX_RIGHT}`,
            to_id: e.to_id, // will be remapped in pass 2
            relation: e.relation,
            description: e.description,
            created_at: e.created_at,
            merge_group: e.merge_group ?? (edgesConflict ? d.mergeGroup : null),
            needs_merge: edgesConflict || e.needs_merge === 1 ? 1 : 0,
            source_branch: e.source_branch ?? (edgesConflict ? rightLabel : null),
            merge_timestamp: e.merge_timestamp ?? (edgesConflict ? now : null),
            removed_at: e.removed_at ?? null,
            _originSide: "right",
            _srcEdgeIds: [{ side: "right", id: e.id }],
            created_via: e.created_via ?? "unknown",
            accepted_at: e.accepted_at ?? null,
          });
        }
      } else if (d.kind === "preexisting") {
        for (const { sourceRow, sourceSide } of d.rows) {
          const edges = (sourceSide === "left" ? leftEdgeMap : rightEdgeMap).get(sourceRow.id) ?? [];
          for (const e of edges) {
            deferPreexistingEdge(e, sourceSide);
          }
        }
      }
    }

    // ---- PASS 2: Insert all edges ----

    // Collect the edges of non-conflict nodes verbatim — копии с обеих сторон
    // идут в общий список, политика выбора применяется в проходе вставки
    // (единая для обычных, конфликтных и pre-existing веток).
    for (const id of allIds) {
      if (conflictIds.has(id)) continue; // handled via deferred edges

      const decision = decisions.get(id);
      if (decision?.kind === "resolved" && decision.loserVariantIds && decision.loserSide) {
        const winnerEdgeMap = decision.side === "left" ? leftEdgeMap : rightEdgeMap;
        const loserEdgeMap = decision.loserSide === "left" ? leftEdgeMap : rightEdgeMap;
        this.deferEdgesForNode(deferredEdges, winnerEdgeMap, decision.row.id, idRemapping, decision.side);
        for (const loserId of decision.loserVariantIds) {
          this.deferEdgesForNode(deferredEdges, loserEdgeMap, loserId, idRemapping, decision.loserSide);
        }
        continue;
      }

      const leftNode = leftNodeMap.get(id);
      const rightNode = rightNodeMap.get(id);

      if (!leftNode && rightNode) {
        this.deferEdgesForNode(deferredEdges, rightEdgeMap, rightNode.id, idRemapping, "right");
      } else if (leftNode && !rightNode) {
        this.deferEdgesForNode(deferredEdges, leftEdgeMap, leftNode.id, idRemapping, "left");
      } else if (leftNode && rightNode) {
        // Identical or 3-way resolved nodes — edges of both sides travel; the
        // unified grouping below merges the copies by their final ends.
        this.deferEdgesForNode(deferredEdges, leftEdgeMap, leftNode.id, idRemapping, "left");
        this.deferEdgesForNode(deferredEdges, rightEdgeMap, rightNode.id, idRemapping, "right");
      }
    }

    // Now insert all deferred edges. S-05/F20: копии одного логического ребра
    // группируются ПО КОНЕЧНЫМ точкам уже после ремапа — «первый встретился»
    // больше не политика ни в одной ветке:
    //   - надгробие всегда бьёт живую копию, независимо от порядка входов
    //     (удалённая ссылка не воскрешается повторным merge);
    //   - расхождение копий (removed_at или rationale) — конфликт на
    //     выжившей строке (needs_merge), а не тихое замещение;
    //   - при одинаковом состоянии остаётся первая копия (левые входы
    //     раньше правых — детерминировано, содержимое совпадает).
    // F5: every source rowid maps to the output rowid it became — by
    // identity, never by ends — so the snapshot carry (§7) re-anchors each
    // baseline to ITS edge.
    type EdgeGroup = { copies: DeferredEdge[]; remappedToId: string };
    const edgeGroups = new Map<string, EdgeGroup>();
    for (const edge of deferredEdges) {
      // Remap to_id if the target was conflicted — use _originSide to determine
      // which suffixed version to point at (not from_id suffix, which may be absent
      // for edges from non-conflicted nodes)
      // Exact source IDs matter when two inputs use the same suffix for
      // different payloads. Canonical-only mapping would cross their edges.
      edge.from_id = idRemapping.get(`${edge._originSide}:${edge.from_id}`) ?? edge.from_id;
      const remappedToId = idRemapping.get(`${edge._originSide}:${edge.to_id}`) ?? edge.to_id;

      // Plan 4 §2 (invariant 6) / §5: after a merge there is no u == v and no
      // LIVE informed_by edge onto a tombstoned node — such rows are caught
      // here and dropped, not silently alive in the output. Tombstoned
      // informed_by rows carry over verbatim (history preservation).
      if (edge.relation === "informed_by" && edge.removed_at === null) {
        if (edge.from_id === remappedToId) continue;
        const fromRow = outputDb.getNodeIncludingRemoved(edge.from_id);
        const toRow = outputDb.getNodeIncludingRemoved(remappedToId);
        if (
          !fromRow ||
          fromRow.removed_at !== null ||
          !toRow ||
          toRow.removed_at !== null
        ) {
          continue;
        }
      }

      const endsKey = JSON.stringify([edge.from_id, remappedToId, edge.relation]);
      let group = edgeGroups.get(endsKey);
      if (!group) {
        group = { copies: [], remappedToId };
        edgeGroups.set(endsKey, group);
      }
      group.copies.push(edge);
    }

    const outEdgeIdByEnds = new Map<string, number>();
    const edgeIdRemapping = new Map<string, number>(); // "side:srcEdgeId" → output rowid
    const droppedByBaseEdges = new Set<string>(); // "side:srcEdgeId" excluded by 3-way edge resolution
    for (const [endsKey, group] of edgeGroups) {
      const isRemoved = (e: DeferredEdge) => e.removed_at !== null;

      // Plan 44 (S1 #5): 3-way edge resolution. When base has this edge and
      // copies diverge, exclude copies matching base before computing winner,
      // diverged, and edgeIdRemapping (so stale support baselines do not
      // migrate to the updated edge).
      let activeCopies = group.copies;
      if (baseDb && group.copies.length > 1) {
        const baseEdge = baseEdgeMapByEnds.get(endsKey);
        const matchesBaseCopy = (c: DeferredEdge): boolean => {
          const b =
            baseEdge ??
            (c._origFromId !== undefined && c._origToId !== undefined
              ? baseEdgeMapByEnds.get(JSON.stringify([c._origFromId, c._origToId, c.relation]))
              : undefined);
          if (!b) return false;
          return (
            isRemoved(c) === (b.removed_at !== null) &&
            (c.description ?? "") === (b.description ?? "") &&
            c.needs_merge === b.needs_merge
          );
        };
        const changedCopies = group.copies.filter((c) => !matchesBaseCopy(c));
        const unchangedCopies = group.copies.filter((c) => matchesBaseCopy(c));
        if (changedCopies.length > 0 && unchangedCopies.length > 0) {
          activeCopies = changedCopies;
          for (const uc of unchangedCopies) {
            for (const src of uc._srcEdgeIds) {
              droppedByBaseEdges.add(`${src.side}:${src.id}`);
            }
          }
          result.resolvedByBase = (result.resolvedByBase ?? 0) + 1;
        }
      }

      let winner = activeCopies[0];
      for (const copy of activeCopies) {
        if (winner.removed_at === null && copy.removed_at !== null) {
          winner = copy;
          break;
        }
      }
      let diverged = false;
      const firstRemoved = isRemoved(activeCopies[0]);
      const firstDescription = activeCopies[0].description ?? "";
      for (const copy of activeCopies) {
        if (isRemoved(copy) !== firstRemoved || (copy.description ?? "") !== firstDescription) {
          diverged = true;
          break;
        }
      }

      // A clean duplicate is not a resolution. Keep the saved unresolved
      // marker/group even when the row supplying the payload was clean.
      const unresolved = activeCopies.find((copy) => copy.needs_merge === 1);
      let mergeGroup = unresolved?.merge_group ?? winner.merge_group;
      let needsMerge = unresolved ? 1 : winner.needs_merge;
      let sourceBranch = unresolved?.source_branch ?? winner.source_branch;
      let mergeTimestamp = unresolved?.merge_timestamp ?? winner.merge_timestamp;
      if (diverged) {
        result.edgeConflicts++;
        mergeGroup = randomUUID();
        needsMerge = 1;
        sourceBranch = winner._originSide === "left" ? leftLabel : rightLabel;
        mergeTimestamp = now;
      }

      const res = outputDb.insertEdgeRaw({
        from_id: winner.from_id,
        to_id: group.remappedToId,
        relation: winner.relation,
        description: winner.description,
        created_at: winner.created_at,
        merge_group: mergeGroup,
        needs_merge: needsMerge,
        source_branch: sourceBranch,
        merge_timestamp: mergeTimestamp,
        removed_at: winner.removed_at,
        created_via: winner.created_via,
        accepted_at: winner.accepted_at,
      });
      // INSERT OR IGNORE: единственная вставка на группу; срабатывает только
      // когда пара уже была в существующем --into output. Source rowid,
      // отброшенный выше (мёртвое живое ребро), не мапится никуда: его
      // снимок честно остаётся со своим source edge_key («removed»).
      let outId = res.id;
      if (!res.inserted) {
        const existing = outEdgeIdByEnds.get(endsKey);
        if (existing === undefined) {
          throw new Error(
            `Merge error: ignored insert of ${winner.from_id} -> ${group.remappedToId} ` +
              `(${winner.relation}) has no earlier output row.`
          );
        }
        outId = existing;
      }
      outEdgeIdByEnds.set(endsKey, outId);
      if (diverged && mergeGroup) {
        const versions = activeCopies.filter((copy, index, copies) =>
          copies.findIndex(candidate => {
            const { _originSide: _side, _srcEdgeIds: _ids, _origFromId: _of, _origToId: _ot, ...payload } = candidate;
            const { _originSide: _copySide, _srcEdgeIds: _copyIds, _origFromId: _cof, _origToId: _cot, ...copyPayload } = copy;
            return JSON.stringify(payload) === JSON.stringify(copyPayload);
          }) === index
        );
        if (versions.length > 2) {
          throw new Error(`Merge rejected: unsupported ${versions.length} edge versions for ${endsKey}; nothing was published.`);
        }
        const payloads = versions.map(copy => {
          const address = copy._srcEdgeIds[0];
          const source = address.side === "left" ? leftDb : rightDb;
          const original = source.getEdgeById(address.id);
          if (!original) throw new Error(`Missing source edge ${address.id}; nothing was published.`);
          const pairRows = (table: string): Array<Record<string, unknown>> =>
            source.execSqlAll(`SELECT * FROM "${table}" WHERE edge_key = ?`, String(address.id)) as Array<Record<string, unknown>>;
          return {
            format: "megamemory-conflict/1", origin: { side: address.side, label: address.side === "left" ? leftLabel : rightLabel },
            object_kind: "edge", object_key: endsKey, rows: [original],
            related_history: { support_baselines: pairRows("support_baselines"), support_revisions: pairRows("support_revisions") },
            qualification: { confirmed: false },
          };
        });
        outputDb.insertMergeConflict({
          merge_group: mergeGroup, object_kind: "edge", object_key: endsKey, format_version: 1,
          left_payload: JSON.stringify(payloads[0]), right_payload: JSON.stringify(payloads[1]),
          mapping_json: JSON.stringify({
            format: "megamemory-conflict-map/1",
            edge: { id: outId, applied: outputDb.getEdgeById(outId) },
            sides: versions.map(copy => ({ side: copy._originSide,
              edge_ids: copy._srcEdgeIds, from_id: copy.from_id, to_id: group.remappedToId })),
          }),
        });
      }
      for (const copy of activeCopies) {
        for (const src of copy._srcEdgeIds) {
          edgeIdRemapping.set(`${src.side}:${src.id}`, outId);
        }
      }
    }

    this.carryMergeConflicts(
      leftDb,
      outputDb,
      "left",
      idRemapping,
      edgeIdRemapping,
      baseDb ? baseConflictMap : undefined,
      baseDb ? rightConflictMap : undefined
    );
    this.carryMergeConflicts(
      rightDb,
      outputDb,
      "right",
      idRemapping,
      edgeIdRemapping,
      baseDb ? baseConflictMap : undefined,
      baseDb ? leftConflictMap : undefined
    );

    // ---- Plan 4 (v8) §7: carry the support snapshots over ----
    // After every edge row exists in the output, so edge_key can be remapped
    // to the new rowids. Left side first, then right (deterministic).
    const carriedLeft = this.carrySupportBaselines(
      leftDb,
      outputDb,
      "left",
      idRemapping,
      edgeIdRemapping,
      baseDb,
      droppedByBaseEdges,
      rightDb
    );
    const carriedRight = this.carrySupportBaselines(
      rightDb,
      outputDb,
      "right",
      idRemapping,
      edgeIdRemapping,
      baseDb,
      droppedByBaseEdges,
      leftDb
    );
    if (carriedLeft + carriedRight > 0) {
      result.baselinesCarried = carriedLeft + carriedRight;
    }

    // ---- F-02 (S-03): перенос workflow-состояния ----
    // Задачи (колонки узлов — выше), слоты, сохранённые цепочки с
    // отпечатками, артефакты, история статусов, алиасы. Left первым, right
    // заполняет только отсутствующее; расхождение содержимого — в отчёт
    // (workflowConflicts), молчаливого удаления нет. Телеметрия
    // (timeline/usage) не переносится: журнал операций не знание.
    const workflowLeft = this.carryWorkflowTables(leftDb, outputDb, "left", idRemapping, baseDb);
    const workflowRight = this.carryWorkflowTables(rightDb, outputDb, "right", idRemapping, baseDb);
    if (workflowLeft.carried + workflowRight.carried > 0) {
      result.workflowCarried = workflowLeft.carried + workflowRight.carried;
    }
    if (workflowLeft.conflicts + workflowRight.conflicts > 0) {
      result.workflowConflicts = workflowLeft.conflicts + workflowRight.conflicts;
    }

    // ---- PASS 3: re-validate the informed_by DAG over the combined graph ----
    // Plan 3 §2 (invariants 2, 3): two individually-acyclic inputs can form a
    // cycle in their union. A cycle brought in by a merge does NOT abort the
    // merge (a rollback after a long merge with a manual retry would lose the
    // work) — the edges are flagged needs_merge and reported instead.
    const cycleComponents = outputDb.informedByCycleComponents();
    if (cycleComponents.length > 0) {
      result.informedByCycles = cycleComponents;
      const all = new Set<string>();
      for (const component of cycleComponents) {
        for (const n of component) all.add(n);
      }
      const ids = [...all];
      const placeholders = ids.map(() => "?").join(",");
      outputDb.execSqlRun(
        `UPDATE edges SET needs_merge = 1
         WHERE relation = 'informed_by' AND removed_at IS NULL
           AND (from_id IN (${placeholders}) OR to_id IN (${placeholders}))`,
        ...ids,
        ...ids
      );
    }

    return result;
  }

  private carryMergeConflicts(
    sourceDb: KnowledgeDB,
    outputDb: KnowledgeDB,
    side: "left" | "right",
    nodes: Map<string, string>,
    edges: Map<string, number>,
    baseConflictMap?: Map<string, MergeConflictRow>,
    otherConflictMap?: Map<string, MergeConflictRow>
  ): void {
    for (const conflict of sourceDb.getMergeConflicts(undefined, true)) {
      if (baseConflictMap && otherConflictMap) {
        const key = mergeConflictKey(conflict);
        const baseConflict = baseConflictMap.get(key);
        const otherConflict = otherConflictMap.get(key);
        if (
          baseConflict &&
          otherConflict &&
          mergeConflictsAreIdentical(conflict, baseConflict) &&
          !mergeConflictsAreIdentical(otherConflict, baseConflict)
        ) {
          continue;
        }
      }
      const mapping = JSON.parse(conflict.mapping_json);
      if (mapping.format !== "megamemory-conflict-map/1") {
        throw new Error("Merge rejected: unsupported conflict mapping; nothing was published.");
      }
      // Validate unresolved pins in the source address space before remapping.
      // A resolved row is history: resolution itself already changed the edge.
      if (conflict.state === "unresolved" && !conflictEdgeMatches(sourceDb.getEdgeById(mapping.edge.id), mapping)) {
        throw new Error("version_conflict: a saved conflict edge changed before merge; nothing was published.");
      }
      const mapped = edges.get(`${side}:${mapping.edge.id}`);
      if (mapped === undefined) {
        throw new Error("Merge rejected: a saved conflict edge has no identity map; nothing was published.");
      }
      mapping.edge.id = mapped;
      // applied stays verbatim; remapping must never renew its content CAS pin.
      for (const address of mapping.sides) {
        address.from_id = nodes.get(`${side}:${address.from_id}`) ?? address.from_id;
        address.to_id = nodes.get(`${side}:${address.to_id}`) ?? address.to_id;
      }
      const mappingJSON = JSON.stringify(mapping);
      const duplicate = outputDb.getMergeConflicts(conflict.merge_group, true).find(row =>
        row.object_kind === conflict.object_kind && row.object_key === conflict.object_key &&
        row.left_payload === conflict.left_payload && row.right_payload === conflict.right_payload &&
        row.state === conflict.state && row.mapping_json === mappingJSON && row.resolution_json === conflict.resolution_json
      );
      if (!duplicate) {
        const { id: _id, ...row } = conflict;
        outputDb.insertMergeConflict({ ...row, mapping_json: mappingJSON });
      }
    }
  }

  private insertNodeAsIs(db: KnowledgeDB, node: NodeRow, embeddingGeneration: number | null = null): void {
    db.insertNodeRaw({
      id: node.id,
      name: node.name,
      kind: node.kind,
      summary: node.summary,
      why: node.why,
      file_refs: node.file_refs,
      parent_id: node.parent_id,
      created_by_task: node.created_by_task,
      created_at: node.created_at,
      updated_at: node.updated_at,
      removed_at: node.removed_at,
      removed_reason: node.removed_reason,
      embedding: toBuffer(node.embedding),
      embedding_generation: embeddingGeneration,
      merge_group: node.merge_group,
      needs_merge: node.needs_merge,
      source_branch: node.source_branch,
      merge_timestamp: node.merge_timestamp,
      // Б10: lifecycle columns travel with the row.
      status: node.status,
      valid_from: node.valid_from,
      valid_until: node.valid_until,
      // Plan 1 (v5): epistemic axis travels with the row.
      epistemic_status: node.epistemic_status ?? null,
      status_scope: node.status_scope ?? null,
      // Plan 4 (v8): the confirmed wording digest travels with the row so a
      // carried-over snapshot keeps pointing at the wording it confirmed.
      claim_digest: node.claim_digest ?? null,
      claim_digest_at: node.claim_digest_at ?? null,
      // Frozen 14 (B-01): структурная привязка подтверждения едет вербатим —
      // merge переносит факт прошлой проверки, а не выдаёт новый. summary не
      // меняется, поэтому current/stale/unknown сохраняются как в источнике.
      validation_claim_digest: node.validation_claim_digest ?? null,
      validation_scope_digest: node.validation_scope_digest ?? null,
      // 2.1.10 (v12): the origin travels with the row (undefined on sources
      // without the column — honestly unknown, never incriminating).
      created_via: node.created_via ?? null,
      // F-02 (S-03): задача с дедлайном остаётся задачей с дедлайном.
      task_state: node.task_state ?? null,
      due_at: node.due_at ?? null,
    });
  }

  private insertConflictNode(
    db: KnowledgeDB,
    node: NodeRow,
    suffixedId: string,
    mergeGroup: string,
    sourceLabel: string,
    timestamp: string,
    embeddingGeneration: number | null = null
  ): void {
    db.insertNodeRaw({
      id: suffixedId,
      name: node.name,
      kind: node.kind,
      summary: node.summary,
      why: node.why,
      file_refs: node.file_refs,
      parent_id: node.parent_id,
      created_by_task: node.created_by_task,
      created_at: node.created_at,
      updated_at: node.updated_at,
      removed_at: node.removed_at,
      removed_reason: node.removed_reason,
      embedding: toBuffer(node.embedding),
      embedding_generation: embeddingGeneration,
      merge_group: mergeGroup,
      needs_merge: 1,
      source_branch: sourceLabel,
      merge_timestamp: timestamp,
      // Б10: lifecycle columns travel with the row.
      status: node.status,
      valid_from: node.valid_from,
      valid_until: node.valid_until,
      // Plan 1 (v5): epistemic axis travels with the row.
      epistemic_status: node.epistemic_status ?? null,
      status_scope: node.status_scope ?? null,
      // Plan 4 (v8): confirmed wording digest travels with the row.
      claim_digest: node.claim_digest ?? null,
      claim_digest_at: node.claim_digest_at ?? null,
      // Frozen 14 (B-01): каждый вариант конфликта несёт свою привязку
      // подтверждения вербатим — копия не становится неподтверждённой.
      validation_claim_digest: node.validation_claim_digest ?? null,
      validation_scope_digest: node.validation_scope_digest ?? null,
      // Keep source origin: a conflict copy is not evidence of a new origin.
      created_via: node.created_via ?? null,
      // F-02 (S-03): состояние задачи каждого варианта едет со своей копией.
      task_state: node.task_state ?? null,
      due_at: node.due_at ?? null,
    });
  }

  /**
   * F-02 (план 03, S-03): перенос workflow-таблиц — слоты, сохранённые
   * цепочки с отпечатками участников, артефакты, история статусов, алиасы.
   * Merge непустой базы с пустой больше не теряет исполнителя роли,
   * участников цепочки и дедлайн.
   *
   * Политика для каждого сгустка детерминирована: left первым, right
   * заполняет только отсутствующее (PK уже занят — строка не трогается);
   * расхождение содержимого считается конфликтом и попадает в отчёт
   * (workflowConflicts), молчаливого удаления нет. node_id перемапливается
   * на вариант своей стороны; отпечатки участников и временные метки едут
   * вербатим — «перенести знание» не значит «переподтвердить его».
   * Телеметрия (timeline, usage) не переносится: это журнал операций,
   * а не знание.
   */
  private carryWorkflowTables(
    sourceDb: KnowledgeDB,
    outputDb: KnowledgeDB,
    side: "left" | "right",
    idRemapping: Map<string, string>,
    baseDb?: KnowledgeDB
  ): { carried: number; conflicts: number } {
    let carried = 0;
    let conflicts = 0;

    const hasTable = (name: string, db: KnowledgeDB = sourceDb): boolean =>
      db.execSqlFirst(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?",
        name
      ) !== undefined;

    const resolveNodeId = (id: string): string => {
      const remapped = idRemapping.get(`${side}:${id}`) ?? idRemapping.get(`${side}:${stripMergeSuffix(id)}`);
      if (remapped) return remapped;
      if (outputDb.getNodeIncludingRemoved(id)) return id;
      return id;
    };

    // Слоты: (project, role) → node_id.
    if (hasTable("slots")) {
      const baseHasSlots = baseDb ? hasTable("slots", baseDb) : false;
      const rows = sourceDb.execSqlAll(
        "SELECT project, role, node_id, updated_at FROM slots"
      ) as Array<{ project: string; role: string; node_id: string; updated_at: string }>;
      for (const row of rows) {
        const nodeId = resolveNodeId(row.node_id);
        const existing = outputDb.execSqlFirst(
          "SELECT node_id FROM slots WHERE project = ? AND role = ?",
          row.project,
          row.role
        ) as { node_id: string } | undefined;
        if (existing) {
          if (existing.node_id !== nodeId) {
            if (baseDb && baseHasSlots && side === "right") {
              const baseRow = baseDb.execSqlFirst(
                "SELECT node_id FROM slots WHERE project = ? AND role = ?",
                row.project,
                row.role
              ) as { node_id: string } | undefined;
              if (baseRow) {
                const leftEqBase = stripMergeSuffix(existing.node_id) === stripMergeSuffix(baseRow.node_id);
                const rightEqBase = stripMergeSuffix(nodeId) === stripMergeSuffix(baseRow.node_id);
                if (leftEqBase && !rightEqBase) {
                  outputDb.execSqlRun(
                    "UPDATE slots SET node_id = ?, updated_at = ? WHERE project = ? AND role = ?",
                    nodeId,
                    row.updated_at,
                    row.project,
                    row.role
                  );
                  carried++;
                  continue;
                }
                if (rightEqBase && !leftEqBase) continue;
              }
            }
            throw new Error(`Merge rejected: conflicting slot "${row.project}/${row.role}".`);
          }
          continue;
        }
        outputDb.execSqlRun(
          "INSERT INTO slots (project, role, node_id, updated_at) VALUES (?, ?, ?, ?)",
          row.project,
          row.role,
          nodeId,
          row.updated_at
        );
        carried++;
      }
    }

    // Цепочки и участники: отпечатки остаются как сохранены.
    if (hasTable("trails")) {
      const baseHasTrails = baseDb ? hasTable("trails", baseDb) : false;
      const trails = sourceDb.execSqlAll(
        "SELECT id, name, summary, stale, created_at, updated_at FROM trails"
      ) as Array<{
        id: string; name: string; summary: string; stale: number;
        created_at: string; updated_at: string | null;
      }>;
      for (const t of trails) {
        const existing = outputDb.execSqlFirst(
          "SELECT name, summary, stale FROM trails WHERE id = ?",
          t.id
        ) as { name: string; summary: string; stale: number } | undefined;
        if (existing) {
          if (existing.name !== t.name || existing.summary !== t.summary || existing.stale !== t.stale) {
            if (baseDb && baseHasTrails && side === "right") {
              const baseRow = baseDb.execSqlFirst(
                "SELECT name, summary, stale FROM trails WHERE id = ?",
                t.id
              ) as { name: string; summary: string; stale: number } | undefined;
              if (baseRow) {
                const leftEqBase = existing.name === baseRow.name && existing.summary === baseRow.summary && existing.stale === baseRow.stale;
                const rightEqBase = t.name === baseRow.name && t.summary === baseRow.summary && t.stale === baseRow.stale;
                if (leftEqBase && !rightEqBase) {
                  outputDb.execSqlRun(
                    "UPDATE trails SET name = ?, summary = ?, stale = ?, updated_at = ? WHERE id = ?",
                    t.name,
                    t.summary,
                    t.stale,
                    t.updated_at,
                    t.id
                  );
                  carried++;
                  continue;
                }
                if (rightEqBase && !leftEqBase) continue;
              }
            }
            throw new Error(`Merge rejected: conflicting reasoning trail "${t.id}".`);
          }
          continue;
        }
        outputDb.execSqlRun(
          "INSERT INTO trails (id, name, summary, stale, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          t.id,
          t.name,
          t.summary,
          t.stale,
          t.created_at,
          t.updated_at
        );
        carried++;
      }
    }
    if (hasTable("trail_members")) {
      const baseHasMembers = baseDb ? hasTable("trail_members", baseDb) : false;
      const members = sourceDb.execSqlAll(
        "SELECT trail_id, position, node_id, fingerprint FROM trail_members"
      ) as Array<{ trail_id: string; position: number; node_id: string; fingerprint: string }>;
      for (const m of members) {
        const nodeId = resolveNodeId(m.node_id);
        const existing = outputDb.execSqlFirst(
          "SELECT node_id, fingerprint FROM trail_members WHERE trail_id = ? AND position = ?",
          m.trail_id,
          m.position
        ) as { node_id: string; fingerprint: string } | undefined;
        if (existing) {
          if (existing.node_id !== nodeId || existing.fingerprint !== m.fingerprint) {
            if (baseDb && baseHasMembers && side === "right") {
              const baseRow = baseDb.execSqlFirst(
                "SELECT node_id, fingerprint FROM trail_members WHERE trail_id = ? AND position = ?",
                m.trail_id,
                m.position
              ) as { node_id: string; fingerprint: string } | undefined;
              if (baseRow) {
                const leftEqBase = stripMergeSuffix(existing.node_id) === stripMergeSuffix(baseRow.node_id) && existing.fingerprint === baseRow.fingerprint;
                const rightEqBase = stripMergeSuffix(nodeId) === stripMergeSuffix(baseRow.node_id) && m.fingerprint === baseRow.fingerprint;
                if (leftEqBase && !rightEqBase) {
                  outputDb.execSqlRun(
                    "UPDATE trail_members SET node_id = ?, fingerprint = ? WHERE trail_id = ? AND position = ?",
                    nodeId,
                    m.fingerprint,
                    m.trail_id,
                    m.position
                  );
                  carried++;
                  continue;
                }
                if (rightEqBase && !leftEqBase) continue;
              }
            }
            throw new Error(`Merge rejected: conflicting member of trail "${m.trail_id}".`);
          }
          continue;
        }
        outputDb.execSqlRun(
          "INSERT INTO trail_members (trail_id, position, node_id, fingerprint) VALUES (?, ?, ?, ?)",
          m.trail_id,
          m.position,
          nodeId,
          m.fingerprint
        );
        carried++;
      }
    }

    // Артефакты: наблюдения внешних источников едут со своей нодой.
    if (hasTable("node_artifacts")) {
      const baseHasArtifacts = baseDb ? hasTable("node_artifacts", baseDb) : false;
      const artifactCols = ["digest", "prev_digest", "size_bytes", "checked_at", "changed_at", "checked_by", "repo_path"] as const;
      const rows = sourceDb.execSqlAll("SELECT * FROM node_artifacts") as Array<Record<string, unknown>>;
      for (const row of rows) {
        const nodeId = resolveNodeId(String(row.node_id));
        const existing = outputDb.execSqlFirst(
          "SELECT * FROM node_artifacts WHERE node_id = ? AND kind = ? AND ref = ?",
          nodeId,
          String(row.kind),
          String(row.ref)
        );
        if (existing) {
          const payload = existing as Record<string, unknown>;
          if (artifactCols.some(column => (row[column] ?? null) !== (payload[column] ?? null))) {
            if (baseDb && baseHasArtifacts && side === "right") {
              const baseRow = baseDb.execSqlFirst(
                "SELECT * FROM node_artifacts WHERE node_id = ? AND kind = ? AND ref = ?",
                stripMergeSuffix(nodeId),
                String(row.kind),
                String(row.ref)
              ) as Record<string, unknown> | undefined;
              if (baseRow) {
                const leftEqBase = artifactCols.every(column => (payload[column] ?? null) === (baseRow[column] ?? null));
                const rightEqBase = artifactCols.every(column => (row[column] ?? null) === (baseRow[column] ?? null));
                if (leftEqBase && !rightEqBase) {
                  outputDb.execSqlRun(
                    `UPDATE node_artifacts SET digest = ?, prev_digest = ?, size_bytes = ?, checked_at = ?, changed_at = ?, checked_by = ?, repo_path = ?
                     WHERE node_id = ? AND kind = ? AND ref = ?`,
                    row.digest ?? null,
                    row.prev_digest ?? null,
                    row.size_bytes ?? null,
                    row.checked_at ?? null,
                    row.changed_at ?? null,
                    row.checked_by ?? null,
                    row.repo_path ?? null,
                    nodeId,
                    row.kind ?? null,
                    row.ref ?? null
                  );
                  carried++;
                  continue;
                }
                if (rightEqBase && !leftEqBase) continue;
              }
            }
            throw new Error(`Merge rejected: conflicting artifact observation for "${nodeId}".`);
          }
          continue;
        }
        outputDb.execSqlRun(
          `INSERT INTO node_artifacts (node_id, kind, ref, digest, prev_digest, size_bytes, checked_at, changed_at, checked_by, repo_path)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          nodeId,
          row.kind ?? null,
          row.ref ?? null,
          row.digest ?? null,
          row.prev_digest ?? null,
          row.size_bytes ?? null,
          row.checked_at ?? null,
          row.changed_at ?? null,
          row.checked_by ?? null,
          row.repo_path ?? null
        );
        carried++;
      }
    }

    // История статусов: один и тот же переход на обеих сторонах не дублируется.
    // Frozen 14 (B-01): содержание подтверждения (claim_digest/scope_digest/
    // status_scope) едет со строкой, если источник его хранит. Дедупликация
    // учитывает его — две проверки с разными digest не склеиваются. Источник
    // без новых колонок честно переносится с null — ничего не достраивается.
    if (hasTable("status_history")) {
      const columns = new Set(
        (sourceDb.pragma("table_info(status_history)") as Array<{ name: string }>).map((c) => c.name)
      );
      const hasField = columns.has("field");
      const select = ["node_id", "from_status", "to_status", "reason", "at"];
      if (hasField) select.push("field");
      for (const extra of ["claim_digest", "scope_digest", "status_scope"]) {
        if (columns.has(extra)) select.push(extra);
      }
      const rows = sourceDb.execSqlAll(
        `SELECT ${select.join(", ")} FROM status_history`
      ) as Array<Record<string, unknown>>;
      const seen = new Set<string>();
      for (const row of rows) {
        const nodeId = resolveNodeId(String(row.node_id));
        const field = hasField ? String(row.field ?? "status") : "status";
        const claimDigest = columns.has("claim_digest") ? (row.claim_digest ?? null) : null;
        const scopeDigest = columns.has("scope_digest") ? (row.scope_digest ?? null) : null;
        const statusScope = columns.has("status_scope") ? (row.status_scope ?? null) : null;
        const key = JSON.stringify([nodeId, row.from_status, row.to_status, row.reason, field, row.at, claimDigest, scopeDigest, statusScope]);
        if (seen.has(key)) continue;
        seen.add(key);
        const duplicate = outputDb.execSqlFirst(
          "SELECT 1 FROM status_history WHERE node_id = ? AND from_status IS ? AND to_status = ? AND reason IS ? AND field = ? AND at = ? AND claim_digest IS ? AND scope_digest IS ? AND status_scope IS ?",
          nodeId,
          row.from_status ?? null,
          row.to_status,
          row.reason ?? null,
          field,
          row.at,
          claimDigest,
          scopeDigest,
          statusScope
        );
        if (duplicate) continue;
        outputDb.execSqlRun(
          "INSERT INTO status_history (node_id, from_status, to_status, reason, field, at, claim_digest, scope_digest, status_scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          nodeId,
          row.from_status ?? null,
          row.to_status,
          row.reason ?? null,
          field,
          row.at,
          claimDigest,
          scopeDigest,
          statusScope
        );
        carried++;
      }
    }

    // Алиасы: новый id перемапливается, старый остаётся разрешимым.
    if (hasTable("aliases")) {
      const baseHasAliases = baseDb ? hasTable("aliases", baseDb) : false;
      const rows = sourceDb.execSqlAll(
        "SELECT old_id, new_id, renamed_at FROM aliases"
      ) as Array<{ old_id: string; new_id: string; renamed_at: string }>;
      for (const row of rows) {
        const newId = resolveNodeId(row.new_id);
        const existing = outputDb.execSqlFirst(
          "SELECT new_id FROM aliases WHERE old_id = ?",
          row.old_id
        ) as { new_id: string } | undefined;
        if (existing) {
          if (existing.new_id !== newId) {
            if (baseDb && baseHasAliases && side === "right") {
              const baseRow = baseDb.execSqlFirst(
                "SELECT new_id FROM aliases WHERE old_id = ?",
                row.old_id
              ) as { new_id: string } | undefined;
              if (baseRow) {
                const leftEqBase = stripMergeSuffix(existing.new_id) === stripMergeSuffix(baseRow.new_id);
                const rightEqBase = stripMergeSuffix(newId) === stripMergeSuffix(baseRow.new_id);
                if (leftEqBase && !rightEqBase) {
                  outputDb.execSqlRun(
                    "UPDATE aliases SET new_id = ?, renamed_at = ? WHERE old_id = ?",
                    newId,
                    row.renamed_at,
                    row.old_id
                  );
                  carried++;
                  continue;
                }
                if (rightEqBase && !leftEqBase) continue;
              }
            }
            throw new Error(`Merge rejected: conflicting alias "${row.old_id}".`);
          }
          continue;
        }
        outputDb.execSqlRun(
          "INSERT INTO aliases (old_id, new_id, renamed_at) VALUES (?, ?, ?)",
          row.old_id,
          newId,
          row.renamed_at
        );
        carried++;
      }
    }

    if (hasTable("digest_sources")) {
      const baseHasDigestSources = baseDb ? hasTable("digest_sources", baseDb) : false;
      // Pre-versioned tables contain legacy arrays. Versioned records keep
      // their envelope and builder settings; only node identities are remapped.
      const hasFormatVersion = (sourceDb.pragma("table_info(digest_sources)") as Array<{ name: string }>).some(column => column.name === "format_version");
      const rows = sourceDb.execSqlAll(`SELECT digest_id, sources, ${hasFormatVersion ? "format_version" : "1 AS format_version"} FROM digest_sources`) as Array<{ digest_id: string; sources: string; format_version: number }>;
      for (const row of rows) {
        const digestId = resolveNodeId(row.digest_id);
        if (row.format_version !== 1 && row.format_version !== 2) {
          throw new Error(`Merge rejected: unsupported digest sources format_version ${row.format_version} for "${digestId}".`);
        }
        let parsed: unknown;
        try { parsed = JSON.parse(row.sources); }
        catch { throw new Error(`Merge rejected: invalid digest sources JSON for "${digestId}".`); }
        let sources: unknown;
        if (row.format_version === 1) {
          sources = parsed;
        } else {
          const envelope = parsed as { format?: unknown; module?: { id?: unknown; name?: unknown }; builder?: unknown; sources?: unknown } | null;
          if (!envelope || envelope.format !== "digest-sources/2" ||
              !envelope.module || typeof envelope.module.id !== "string" || typeof envelope.module.name !== "string" ||
              !envelope.builder || typeof envelope.builder !== "object" || Array.isArray(envelope.builder)) {
            throw new Error(`Merge rejected: invalid digest sources v2 envelope for "${digestId}".`);
          }
          envelope.module.id = resolveNodeId(envelope.module.id);
          sources = envelope.sources;
        }
        if (!Array.isArray(sources) || sources.some(source => !source || typeof source.node_id !== "string")) {
          throw new Error(`Merge rejected: invalid digest sources list for "${digestId}".`);
        }
        for (const source of sources) source.node_id = resolveNodeId(source.node_id);
        const payload = JSON.stringify(parsed);
        const existing = outputDb.execSqlFirst("SELECT sources, format_version FROM digest_sources WHERE digest_id = ?", digestId) as { sources: string; format_version: number } | undefined;
        if (existing && (existing.sources !== payload || existing.format_version !== row.format_version)) {
          if (baseDb && baseHasDigestSources && side === "right") {
            const baseHasFmt = (baseDb.pragma("table_info(digest_sources)") as Array<{ name: string }>).some(c => c.name === "format_version");
            const baseRow = baseDb.execSqlFirst(
              `SELECT sources, ${baseHasFmt ? "format_version" : "1 AS format_version"} FROM digest_sources WHERE digest_id = ?`,
              stripMergeSuffix(digestId)
            ) as { sources: string; format_version: number } | undefined;
            if (baseRow) {
              const leftEqBase = existing.sources === baseRow.sources && existing.format_version === baseRow.format_version;
              const rightEqBase = payload === baseRow.sources && row.format_version === baseRow.format_version;
              if (leftEqBase && !rightEqBase) {
                outputDb.execSqlRun(
                  "UPDATE digest_sources SET sources = ?, format_version = ? WHERE digest_id = ?",
                  payload,
                  row.format_version,
                  digestId
                );
                carried++;
                continue;
              }
              if (rightEqBase && !leftEqBase) continue;
            }
          }
          throw new Error(`Merge rejected: conflicting digest sources for "${digestId}".`);
        }
        if (!existing) {
          outputDb.execSqlRun("INSERT INTO digest_sources(digest_id,sources,format_version) VALUES (?,?,?)", digestId, payload, row.format_version);
          carried++;
        }
      }
    }
    if (hasTable("provenance_audit_runs")) {
      const rows = sourceDb.execSqlAll("SELECT root_id,direction,params,result,created_at FROM provenance_audit_runs") as Array<Record<string, unknown>>;
      for (const row of rows) {
        const rootId = resolveNodeId(String(row.root_id));
        const duplicate = outputDb.execSqlFirst("SELECT 1 FROM provenance_audit_runs WHERE root_id=? AND direction=? AND params IS ? AND result IS ? AND created_at=?", rootId, row.direction, row.params, row.result, row.created_at);
        if (!duplicate) {
          outputDb.execSqlRun("INSERT INTO provenance_audit_runs(root_id,direction,params,result,created_at) VALUES (?,?,?,?,?)", rootId, row.direction, row.params, row.result, row.created_at);
          carried++;
        }
      }
    }
    return { carried, conflicts };
  }

  /**
   * Plan 4 (v8) §7: carry the support snapshot over with the decision.
   * - ids are remapped consistently with the graph (suffixed conflict copies
   *   get the snapshots of their own side);
   * - F5: edge_key is recomputed through the identity map built while the
   *   edges were transferred (source rowid → the output rowid THAT row
   *   became). The old ends-and-min-id lookup could not tell a tombstone
   *   from a live edge with the same ends, so a confirmation could migrate
   *   onto a link nobody confirmed;
   * - the saved CONTENT (digests, format_version, confirmed_at) is carried
   *   verbatim — a remap must not replace the stored digests with current
   *   values, otherwise a clean remap would produce mass false "changed"
   *   (test 15) and a real divergence could hide;
   * - confirmed_by is rewritten to 'import' (§7): the import never confirms
   *   by itself, and a row that came through a merge must be distinguishable
   *   from one the agent confirmed in this database.
   * When the edge did not survive the merge (dropped live edge onto a removed
   * node) the row is still carried with the source edge_key: the pair then
   * reports "removed" instead of silently losing the anchor.
   */
  private carrySupportBaselines(
    sourceDb: KnowledgeDB,
    outputDb: KnowledgeDB,
    side: "left" | "right",
    idRemapping: Map<string, string>,
    edgeIdRemapping: Map<string, number>,
    baseDb?: KnowledgeDB,
    droppedByBaseEdges?: Set<string>,
    otherDb?: KnowledgeDB
  ): number {
    if (!sourceDb.hasSupportBaselinesTable() || !outputDb.hasSupportBaselinesTable()) {
      return 0;
    }
    const baseBaselinesByPair = new Map<string, Array<Record<string, unknown>>>();
    if (baseDb && baseDb.hasSupportBaselinesTable()) {
      for (const br of baseDb.getAllSupportBaselines()) {
        const key = `${stripMergeSuffix(br.decision_id)}\0${stripMergeSuffix(br.support_id)}`;
        const arr = baseBaselinesByPair.get(key) ?? [];
        arr.push(br as unknown as Record<string, unknown>);
        baseBaselinesByPair.set(key, arr);
      }
    }
    const otherSide: "left" | "right" = side === "left" ? "right" : "left";
    const otherMappedPairs = new Set<string>();
    if (droppedByBaseEdges && droppedByBaseEdges.size > 0 && otherDb && otherDb.hasSupportBaselinesTable()) {
      for (const obr of otherDb.getAllSupportBaselines()) {
        if (edgeIdRemapping.has(`${otherSide}:${obr.edge_key}`)) {
          otherMappedPairs.add(`${stripMergeSuffix(obr.decision_id)}\0${stripMergeSuffix(obr.support_id)}`);
        }
      }
    }
    const semanticCols = ["claim_digest", "status_digest", "edge_digest", "format_version", "superseded_at", "artifacts_digest"] as const;
    const baselineSemanticEqual = (a: Record<string, unknown>, b: Record<string, unknown>): boolean =>
      semanticCols.every(column => (a[column] ?? null) === (b[column] ?? null));
    const resolve = (id: string): string | null => {
      const canonical = stripMergeSuffix(id);
      const remapped = idRemapping.get(`${side}:${id}`) ?? idRemapping.get(`${side}:${canonical}`);
      if (remapped && outputDb.getNodeIncludingRemoved(remapped)) return remapped;
      if (outputDb.getNodeIncludingRemoved(id)) return id;
      if (canonical !== id && outputDb.getNodeIncludingRemoved(canonical)) return canonical;
      return null;
    };
    let carried = 0;
    for (const row of sourceDb.getAllSupportBaselines()) {
      const decisionId = resolve(row.decision_id) ?? row.decision_id;
      const supportId = resolve(row.support_id) ?? row.support_id;
      const mappedEdge = edgeIdRemapping.get(`${side}:${row.edge_key}`);
      // Plan 44 (P3-4): when this side's edge was superseded by 3-way resolution and
      // the winning side carries a baseline for the same (decision, support) pair on
      // the surviving edge, skip emitting a redundant `dead:` baseline + import revision.
      if (
        mappedEdge === undefined &&
        droppedByBaseEdges?.has(`${side}:${row.edge_key}`) &&
        otherMappedPairs.has(`${stripMergeSuffix(decisionId)}\0${stripMergeSuffix(supportId)}`)
      ) {
        continue;
      }
      // F5: a row whose edge did not survive can never anchor a live edge —
      // keeping the raw source rowid would risk colliding with a NEW output
      // rowid (the first inserted edge becomes id 1 again), which would
      // silently re-confirm a pair nobody confirmed. The "dead:" prefix
      // cannot equal any numeric rowid: the anchor stays with the dead row.
      const edgeKey =
        mappedEdge !== undefined
          ? String(mappedEdge)
          : row.edge_key.startsWith(DEAD_EDGE_KEY_PREFIX)
            ? row.edge_key
            : `${DEAD_EDGE_KEY_PREFIX}${row.edge_key}`;
      const exists = outputDb.execSqlFirst(
        `SELECT 1 FROM support_baselines
         WHERE decision_id = ? AND support_id = ? AND edge_key = ?`,
        decisionId,
        supportId,
        edgeKey
      );
      if (exists) {
        const existing = outputDb.getSupportBaselineRow(decisionId, supportId, edgeKey)!;
        const existingRec = existing as unknown as Record<string, unknown>;
        const rowRec = row as unknown as Record<string, unknown>;
        // Only the snapshot's semantic content conflicts. Wall-clock fields
        // are excluded: confirmed_at differs between two honest copies of
        // the same confirmation (identical inputs merged must NOT throw),
        // and confirmed_by is normalized to 'import' on carry anyway.
        if (!baselineSemanticEqual(existingRec, rowRec)) {
          if (baseDb && side === "right") {
            const pairKey = `${stripMergeSuffix(decisionId)}\0${stripMergeSuffix(supportId)}`;
            const baseRows = baseBaselinesByPair.get(pairKey) ?? [];
            const leftEqBase = baseRows.some(br => baselineSemanticEqual(existingRec, br));
            const rightEqBase = baseRows.some(br => baselineSemanticEqual(rowRec, br));
            if (rightEqBase && !leftEqBase) {
              continue;
            }
            if (leftEqBase && !rightEqBase) {
              // Fall through to upsertSupportBaseline with right's updated confirmation.
            } else {
              throw new Error(`Merge rejected: conflicting support snapshot for "${decisionId}" and "${supportId}".`);
            }
          } else {
            throw new Error(`Merge rejected: conflicting support snapshot for "${decisionId}" and "${supportId}".`);
          }
        } else {
          continue;
        }
      }
      outputDb.upsertSupportBaseline({
        decision_id: decisionId,
        support_id: supportId,
        edge_key: edgeKey,
        claim_digest: row.claim_digest,
        status_digest: row.status_digest,
        edge_digest: row.edge_digest,
        format_version: row.format_version,
        confirmed_at: row.confirmed_at,
        // §7: the import never confirms. The row describes a confirmation
        // that happened in the SOURCE db; in the output it is an import.
        confirmed_by: "import",
        superseded_at: row.superseded_at ?? null,
        // 2.1.3 F2: the confirmed artifacts state travels verbatim — a remap
        // must not re-observe the artifacts (the import never checks files).
        artifacts_digest: row.artifacts_digest ?? null,
        // Frozen 14: the per-pair authority binding travels with the pair,
        // otherwise a carried pair loses its claim anchor and degrades to
        // "unknown" in the output db.
        decision_claim_digest: row.decision_claim_digest ?? null,
      });
      // Import events do not apply writer retention to a lossless carried journal.
      outputDb.execSqlRun(
        `INSERT INTO support_revisions(decision_id,support_id,edge_key,claim_digest,status_digest,edge_digest,format_version,confirmed_at,recorded_at,source,reason,artifacts_digest,decision_claim_digest,confirmed_by,superseded_at)
         VALUES (?,?,?,?,?,?,?,?,?,'import',?,?,?,?,?)`,
        decisionId, supportId, edgeKey, row.claim_digest, row.status_digest, row.edge_digest,
        row.format_version, row.confirmed_at, new Date().toISOString(),
        mappedEdge !== undefined && String(mappedEdge) !== row.edge_key ? "edge_relinked" : null,
        row.artifacts_digest ?? null, row.decision_claim_digest ?? null, "import", row.superseded_at ?? null
      );
      carried++;
    }
    if (sourceDb.hasSupportRevisionsTable() && outputDb.hasSupportRevisionsTable()) {
      const rows = sourceDb.execSqlAll("SELECT * FROM support_revisions") as Array<Record<string, unknown>>;
      for (const row of rows) {
        const decisionId = resolve(String(row.decision_id)) ?? String(row.decision_id);
        const supportId = resolve(String(row.support_id)) ?? String(row.support_id);
        const oldKey = String(row.edge_key);
        const mapped = edgeIdRemapping.get(`${side}:${oldKey}`);
        const key = mapped !== undefined ? String(mapped) : oldKey.startsWith(DEAD_EDGE_KEY_PREFIX) ? oldKey : `${DEAD_EDGE_KEY_PREFIX}${oldKey}`;
        // Dedup the complete historical payload, not just the classic fields.
        // Missing legacy columns stay null; current observations cannot fill them.
        const columns = ["decision_id", "support_id", "edge_key", "claim_digest", "status_digest", "edge_digest", "format_version", "confirmed_at", "recorded_at", "source", "reason", "artifacts_digest", "decision_claim_digest", "confirmed_by", "superseded_at"];
        const values = columns.map(column => column === "decision_id" ? decisionId : column === "support_id" ? supportId : column === "edge_key" ? key : row[column] ?? null);
        const duplicate = outputDb.execSqlFirst(`SELECT 1 FROM support_revisions WHERE ${columns.map(column => `${column} IS ?`).join(" AND ")}`, ...values);
        if (!duplicate) outputDb.execSqlRun(`INSERT INTO support_revisions(${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`, ...values);
      }
    }
    return carried;
  }

  /**
   * Defer edges for a non-conflicting node into the deferred list.
   */
  private deferEdgesForNode(
    deferred: Array<{
      from_id: string; to_id: string; relation: string;
      description: string | null; created_at: string | null;
      merge_group: string | null; needs_merge: number;
      source_branch: string | null; merge_timestamp: string | null;
      removed_at: string | null;
      _originSide: "left" | "right";
      _srcEdgeIds: Array<{ side: "left" | "right"; id: number }>;
      created_via: string | null;
      accepted_at: string | null;
      _origFromId?: string;
      _origToId?: string;
    }>,
    edgeMap: Map<string, EdgeRow[]>,
    nodeId: string,
    _idRemapping: Map<string, string>,
    side: "left" | "right"
  ): void {
    const edges = edgeMap.get(nodeId) ?? [];
    for (const e of edges) {
      deferred.push({
        from_id: e.from_id,
        to_id: e.to_id,
        relation: e.relation,
        description: e.description,
        created_at: e.created_at,
        merge_group: e.merge_group,
        needs_merge: e.needs_merge,
        source_branch: e.source_branch,
        merge_timestamp: e.merge_timestamp,
        removed_at: e.removed_at ?? null,
        _originSide: side,
        _srcEdgeIds: [{ side, id: e.id }],
        created_via: e.created_via ?? "unknown",
        accepted_at: e.accepted_at ?? null,
        _origFromId: e.from_id,
        _origToId: e.to_id,
      });
    }
  }

}
