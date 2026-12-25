import { createHash } from "node:crypto";
import type { KnowledgeDB } from "./db.js";

/**
 * План 46 S9.2: `project pull` — выгрузка namespace проекта из общей базы в
 * проектную: все узлы с префиксом `<key>:` (включая tombstones), все рёбра,
 * у которых ОБА конца в namespace, слоты проекта и зависимые записи опор,
 * трейлов, наблюдений и статусов. Пограничные межпроектные рёбра (ровно один
 * конец в namespace) не копируют чужой граф — по каждому создаётся один
 * компактный узел-памятка (`<key>:cross-ref-<hash>`), ребро которой ведёт к
 * локальному концу, а чужой ID живёт только в тексте. Чистые upsert по PK в
 * одной транзакции, без MergeEngine; повторный запуск идемпотентен.
 *
 * Ограничение (план 46 S9.2.6): узел, уже существующий локально с другим
 * содержимым, НЕ переписывается — локальная версия сохраняется, расхождение
 * считается в differingNodes и докладывается вызывающему.
 */

export interface PullResult {
  nodes: number;
  /** Памятки-указатели по пограничным рёбрам. */
  memos: number;
  edges: number;
  slots: number;
  supportBaselines: number;
  supportRevisions: number;
  trails: number;
  artifacts: number;
  statusHistory: number;
  digestSources: number;
  auditRuns: number;
  /** Пограничных межпроектных рёбер (по каждому создана/нашлаcь памятка). */
  borderEdges: number;
  /** Локальные узлы, которые shared хранит с другим содержимым (не переписаны). */
  differingNodes: number;
}

export interface PullPreview {
  nodes: number;
  edges: number;
  border: number;
  slots: number;
}

type Row = Record<string, unknown>;

function chunkedIn(shared: KnowledgeDB, baseSql: string, column: string, ids: Set<string>): Row[] {
  const list = [...ids].sort();
  const out: Row[] = [];
  const CHUNK = 500;
  for (let i = 0; i < list.length; i += CHUNK) {
    const chunk = list.slice(i, i + CHUNK);
    const placeholders = chunk.map(() => "?").join(", ");
    out.push(
      ...(shared.execSqlAll(`${baseSql} WHERE ${column} IN (${placeholders})`, ...chunk) as Row[])
    );
  }
  return out;
}

function upsertRows(target: KnowledgeDB, table: string, rows: Row[]): number {
  if (rows.length === 0) return 0;
  const cols = (target.pragma(`table_info(${table})`) as Array<{ name: string }>).map((c) => c.name);
  const sql = `INSERT OR REPLACE INTO "${table}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols
    .map(() => "?")
    .join(", ")})`;
  for (const row of rows) {
    target.execSqlRun(sql, ...cols.map((c) => (row[c] === undefined ? null : row[c])));
  }
  return rows.length;
}

/** Узлы, имеющиеся локально с ДРУГИМ значимым содержимым (локальная версия остаётся). */
function meaningFingerprint(row: Row): string {
  return JSON.stringify([
    row.summary,
    row.why,
    row.file_refs,
    row.kind,
    row.parent_id,
    row.status,
    row.epistemic_status,
    row.valid_until,
    row.removed_at,
  ]);
}

function digestSourceMembers(raw: unknown): Array<{ node_id: string }> | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    const members = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && (parsed as { format?: unknown }).format === "digest-sources/2" &&
          Array.isArray((parsed as { sources?: unknown }).sources)
        ? (parsed as { sources: unknown[] }).sources
        : null;
    if (!members) return null;
    if (members.some((m) => !m || typeof m !== "object" || typeof (m as { node_id?: unknown }).node_id !== "string")) {
      return null;
    }
    return members as Array<{ node_id: string }>;
  } catch {
    return null;
  }
}

function hasTable(db: KnowledgeDB, table: string): boolean {
  return db.execSqlFirst("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table) !== undefined;
}

export function previewPull(shared: KnowledgeDB, key: string): PullPreview {
  const like = `${key}:%`;
  const nodes = (shared.execSqlFirst("SELECT COUNT(*) AS n FROM nodes WHERE id LIKE ?", like) as { n: number }).n;
  const edges = (
    shared.execSqlFirst(
      "SELECT COUNT(*) AS n FROM edges WHERE removed_at IS NULL AND from_id LIKE ? AND to_id LIKE ?",
      like,
      like
    ) as { n: number }
  ).n;
  const border = (
    shared.execSqlFirst(
      "SELECT COUNT(*) AS n FROM edges WHERE removed_at IS NULL AND ((from_id LIKE ?) != (to_id LIKE ?)) AND (from_id LIKE ? OR to_id LIKE ?)",
      like,
      like,
      like,
      like
    ) as { n: number }
  ).n;
  const slots = (shared.execSqlFirst("SELECT COUNT(*) AS n FROM slots WHERE project = ?", key) as { n: number }).n;
  return { nodes, edges, border, slots };
}

export function projectPullFromShared(project: KnowledgeDB, shared: KnowledgeDB, key: string): PullResult {
  const like = `${key}:`;
  // Namespace проекта: префиксованные узлы + сам корневой узел <key>
  // (якорь проекта из project init/import живёт без двоеточия).
  const nodes = shared
    .getAllNodesRaw()
    .filter((n) => n.id.startsWith(like) || n.id === key) as unknown as Row[];
  const nodeIds = new Set(nodes.map((n) => String(n.id)));

  const allEdges = shared.getAllEdgesRaw() as unknown as Row[];
  const innerEdges = allEdges.filter((e) => nodeIds.has(String(e.from_id)) && nodeIds.has(String(e.to_id)));
  const borderEdges = allEdges.filter(
    (e) => nodeIds.has(String(e.from_id)) !== nodeIds.has(String(e.to_id))
  );

  const slots = shared.execSqlAll("SELECT * FROM slots WHERE project = ?", key) as Row[];
  // Лениво создаваемые таблицы (план 04+) могут отсутствовать в любой из
  // баз — отсутствие = «переносить нечего», а не ошибка.
  const tableAware = (table: string): boolean => hasTable(shared, table) && hasTable(project, table);
  const statusHistory = tableAware("status_history")
    ? chunkedIn(shared, "SELECT * FROM status_history", "node_id", nodeIds)
    : [];
  const artifacts = tableAware("node_artifacts")
    ? chunkedIn(shared, "SELECT * FROM node_artifacts", "node_id", nodeIds)
    : [];

  // Опоры: обе стороны (decision и support) обязаны быть в namespace.
  const baselinesAll =
    tableAware("support_baselines") && tableAware("support_revisions")
      ? chunkedIn(shared, "SELECT * FROM support_baselines", "decision_id", nodeIds)
      : [];
  const baselines = baselinesAll.filter((b) => nodeIds.has(String(b.support_id)));
  const revisionsAll =
    tableAware("support_revisions") && tableAware("support_baselines")
      ? chunkedIn(shared, "SELECT * FROM support_revisions", "decision_id", nodeIds)
      : [];
  const revisions = revisionsAll.filter((r) => nodeIds.has(String(r.support_id)));

  // Трейлы: переносим только целиком (частичная цепь рассуждения вводит в заблуждение).
  const memberRows =
    tableAware("trail_members") && tableAware("trails")
      ? chunkedIn(shared, "SELECT * FROM trail_members", "node_id", nodeIds)
      : [];
  const trailsById = new Map<string, Row[]>();
  for (const member of memberRows) {
    const trailId = String(member.trail_id);
    const bucket = trailsById.get(trailId) ?? [];
    bucket.push(member);
    trailsById.set(trailId, bucket);
  }
  const completeTrailIds = new Set<string>();
  for (const [trailId, members] of trailsById) {
    const total = shared.execSqlFirst("SELECT COUNT(*) AS n FROM trail_members WHERE trail_id = ?", trailId) as {
      n: number;
    };
    if (total.n === members.length) completeTrailIds.add(trailId);
  }
  const trails = completeTrailIds.size
    ? chunkedIn(shared, "SELECT * FROM trails", "id", completeTrailIds)
    : [];
  const completeMembers = memberRows.filter((m) => completeTrailIds.has(String(m.trail_id)));

  // Digest-источники: дайджест и ВСЕ его участники — в namespace.
  const digestRows = tableAware("digest_sources")
    ? chunkedIn(shared, "SELECT * FROM digest_sources", "digest_id", nodeIds)
    : [];
  const digestSources = digestRows.filter((row) => {
    const members = digestSourceMembers(row.sources);
    return members !== null && members.every((m) => nodeIds.has(m.node_id));
  });

  const auditRuns = tableAware("provenance_audit_runs")
    ? chunkedIn(shared, "SELECT * FROM provenance_audit_runs", "root_id", nodeIds)
    : [];
  const vecRows = hasTable(shared, "nodes_vec") && hasTable(project, "nodes_vec")
    ? (shared.execSqlAll("SELECT * FROM nodes_vec WHERE id LIKE ? OR id = ?", like, key) as Row[])
    : [];

  // Локальные расхождения (узел уже есть и содержимое другое) — только счёт.
  let differingNodes = 0;
  for (const node of nodes) {
    const local = project.execSqlFirst(
      "SELECT * FROM nodes WHERE id = ?",
      String(node.id)
    ) as Row | undefined;
    if (local && meaningFingerprint(local) !== meaningFingerprint(node)) differingNodes += 1;
  }

  project.runInTransaction(() => {
    // Узлы: новые — вставляются; существующие с другим содержимым — локальные
    // выигрывают (S9.2.6), идентичные — no-op. INSERT OR REPLACE безвреден
    // только для точно совпадающих строк. Памятки о мостах вставляются
    // ПОСЛЕ узлов: их pointer-ребро требует существования локального конца.
    const insertable = nodes.filter((node) => {
      const local = project.execSqlFirst("SELECT * FROM nodes WHERE id = ?", String(node.id)) as Row | undefined;
      return local === undefined;
    });
    upsertRows(project, "nodes", insertable);
    upsertRows(project, "edges", innerEdges);
    upsertRows(project, "slots", slots);
    if (artifacts.length > 0) upsertRows(project, "node_artifacts", artifacts);
    if (statusHistory.length > 0) upsertRows(project, "status_history", statusHistory);
    if (baselines.length > 0) upsertRows(project, "support_baselines", baselines);
    if (revisions.length > 0) upsertRows(project, "support_revisions", revisions);
    if (trails.length > 0) upsertRows(project, "trails", trails);
    if (completeMembers.length > 0) upsertRows(project, "trail_members", completeMembers);
    if (digestSources.length > 0) upsertRows(project, "digest_sources", digestSources);
    if (auditRuns.length > 0) upsertRows(project, "provenance_audit_runs", auditRuns);
    if (vecRows.length > 0) upsertRows(project, "nodes_vec", vecRows);

    // Памятки о пограничных рёбрах: чужой ID живёт только в тексте —
    // foreign_key_check и DAG informed_by не ломаются (план 46 S9.2.3).
    for (const edge of borderEdges) {
      const fromId = String(edge.from_id);
      const toId = String(edge.to_id);
      const relation = String(edge.relation ?? "connects_to");
      const localEnd = nodeIds.has(fromId) ? fromId : toId;
      const otherEnd = nodeIds.has(fromId) ? toId : fromId;
      const hash = createHash("sha1").update(`${fromId}|${relation}|${toId}`).digest("hex").slice(0, 8);
      const memoId = `${key}:cross-ref-${hash}`;
      const description = typeof edge.description === "string" ? edge.description : null;
      if (!project.nodeExists(memoId)) {
        project.insertNode({
          id: memoId,
          name: `Cross-project pointer: ${relation} → ${otherEnd}`,
          kind: "journal",
          summary:
            `Ведёт в общую межпроектную базу: ${fromId} —${relation}→ ${otherEnd}. ` +
            `Полные данные и взаимосвязи чужого проекта смотри там; этот узел — только указатель, не копия.`,
          why: description ?? `Пограничное ребро из общей базы: ${fromId} —${relation}→ ${otherEnd}.`,
          created_via: "agent",
        });
      }
      if (project.nodeExists(localEnd)) {
        // Идемпотентность: повторный pull не плодит дубли pointer-рёбер.
        const already = project.execSqlFirst(
          "SELECT 1 FROM edges WHERE from_id = ? AND to_id = ? AND relation = 'connects_to' AND removed_at IS NULL",
          memoId,
          localEnd
        );
        if (!already) {
          project.insertEdge({
            from_id: memoId,
            to_id: localEnd,
            relation: "connects_to",
            description: "cross-project pointer",
          });
        }
      }
    }
  });

  return {
    nodes: nodes.length,
    memos: borderEdges.length,
    edges: innerEdges.length,
    slots: slots.length,
    supportBaselines: baselines.length,
    supportRevisions: revisions.length,
    trails: trails.length,
    artifacts: artifacts.length,
    statusHistory: statusHistory.length,
    digestSources: digestSources.length,
    auditRuns: auditRuns.length,
    borderEdges: borderEdges.length,
    differingNodes,
  };
}
