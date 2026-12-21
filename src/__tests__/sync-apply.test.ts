import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KnowledgeDB } from "../db.js";
import { MergeEngine } from "../merge.js";
import { ensureSchema } from "../migrate-schema.js";
import { ftsSearch } from "../search.js";
import { MODEL_NAME, embeddingProfile } from "../embeddings.js";
import {
  KNOWLEDGE_TABLES,
  rowsEqual,
  primaryKeyColumns,
  applyIntoLive,
  contentEquals,
  replaceKnowledge,
} from "../sync-apply.js";
import { cleanupDir } from "./helpers/cleanup.js";

const DIM = 96;

function makeVector(seed: string, dim = DIM): Buffer {
  const vec = new Float32Array(dim);
  for (const w of seed.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!w) continue;
    let h = 0;
    for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    vec[h % dim] += 1;
  }
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dim; i++) vec[i] /= norm;
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

function vectorToJson(buf: Buffer): string {
  const clean = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return JSON.stringify([...new Float32Array(clean)]);
}

function enableVectors(db: KnowledgeDB) {
  return db.beginVectorGeneration({
    model: MODEL_NAME,
    profile: embeddingProfile(MODEL_NAME, DIM),
    dim: DIM,
  });
}

function shadowRow(
  db: KnowledgeDB,
  id: string
): { id: string; generation: number | null } | undefined {
  const has = db.execSqlFirst(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes_vec'"
  );
  if (!has) return undefined;
  return db.execSqlFirst(
    "SELECT id, generation FROM nodes_vec WHERE id = ?",
    id
  ) as { id: string; generation: number | null } | undefined;
}

function insertNode(
  db: KnowledgeDB,
  id: string,
  overrides: Partial<{
    name: string;
    kind: string;
    summary: string;
    why: string | null;
    parent_id: string | null;
    valid_until: string | null;
    epistemic_status: string | null;
    embedding: Buffer | null;
  }> = {}
): void {
  db.insertNode({
    id,
    name: overrides.name ?? id,
    kind: overrides.kind ?? "feature",
    summary: overrides.summary ?? `Summary for ${id}`,
    why: overrides.why ?? null,
    file_refs: null,
    parent_id: overrides.parent_id ?? null,
    created_by_task: null,
    embedding: overrides.embedding ?? null,
    valid_until: overrides.valid_until ?? null,
  });
  if (overrides.epistemic_status !== undefined) {
    db.execSqlRun(
      "UPDATE nodes SET epistemic_status = ? WHERE id = ?",
      overrides.epistemic_status,
      id
    );
  }
}

let tmpDir: string;
const openDbs: KnowledgeDB[] = [];

function openDb(
  fileName: string,
  opts?: ConstructorParameters<typeof KnowledgeDB>[1]
): { db: KnowledgeDB; filePath: string } {
  const filePath = path.join(tmpDir, fileName);
  const db = new KnowledgeDB(filePath, opts);
  openDbs.push(db);
  return { db, filePath };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-sync-apply-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of openDbs) {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }
  openDbs.length = 0;
  await cleanupDir(tmpDir);
});

describe("sync-apply helpers", () => {
  it("rowsEqual compares scalars and BLOBs byte-for-byte", () => {
    const a1 = Buffer.from([1, 2, 3, 4]);
    const a2 = Buffer.from([1, 2, 3, 4]);
    const b = Buffer.from([1, 2, 3, 5]);
    expect(rowsEqual({ id: "x", blob: a1, n: null }, { id: "x", blob: a2, n: null })).toBe(true);
    expect(rowsEqual({ id: "x", blob: a1 }, { id: "x", blob: b })).toBe(false);
    expect(rowsEqual({ id: "x", blob: a1 }, { id: "x", blob: null })).toBe(false);
    expect(
      rowsEqual(
        { id: "x", blob: new Uint8Array([1, 2, 3, 4]) },
        { id: "x", blob: a1 }
      )
    ).toBe(true);
  });

  it("primaryKeyColumns returns PK order and falls back to rowid for PK-less tables", () => {
    const { db } = openDb("pk.db");
    expect(primaryKeyColumns(db, "nodes")).toEqual(["id"]);
    expect(primaryKeyColumns(db, "support_baselines")).toEqual([
      "decision_id",
      "support_id",
      "edge_key",
    ]);
    expect(primaryKeyColumns(db, "slots")).toEqual(["project", "role"]);
    db.execSql("CREATE TABLE no_pk_test (a TEXT, b INTEGER)");
    expect(primaryKeyColumns(db, "no_pk_test")).toEqual(["rowid"]);
  });
});

describe("sync-apply (plan 44 S2)", () => {
  it("S2.1 equivalence: applyIntoLive(live, merge(a, b)) matches MergeEngine output on all knowledge tables", () => {
    const { db: live, filePath: livePath } = openDb("live.db");
    const { db: remote, filePath: remotePath } = openDb("remote.db");

    insertNode(live, "shared", { name: "Shared", summary: "Same summary" });
    insertNode(live, "only-local", { name: "Only Local", summary: "Local fact" });
    insertNode(live, "conflict-node", { name: "Conflict", summary: "Local version" });
    live.insertEdge({
      from_id: "only-local",
      to_id: "shared",
      relation: "depends_on",
      description: "local dep",
    });

    insertNode(remote, "shared", { name: "Shared", summary: "Same summary" });
    insertNode(remote, "only-remote", { name: "Only Remote", summary: "Remote fact" });
    insertNode(remote, "conflict-node", { name: "Conflict", summary: "Remote version" });
    remote.insertEdge({
      from_id: "only-remote",
      to_id: "shared",
      relation: "informed_by",
      description: "remote support",
    });

    const mergedPath = path.join(tmpDir, "merged.db");
    const refOutPath = path.join(tmpDir, "ref-out.db");
    const engine = new MergeEngine();
    engine.merge(livePath, remotePath, mergedPath);
    engine.merge(livePath, remotePath, refOutPath);

    const { db: merged } = openDb("merged.db", { readonly: true });
    const { db: refOut } = openDb("ref-out.db", { readonly: true });

    const stats = live.runInTransaction(() => applyIntoLive(live, merged));
    expect(stats.inserted).toBeGreaterThan(0);
    expect(contentEquals(live, merged)).toBe(true);
    // All non-timestamp tables match reference merge output too (nodes & edges IDs/contents)
    expect(live.getAllNodesRaw().map((n) => n.id).sort()).toEqual(
      refOut.getAllNodesRaw().map((n) => n.id).sort()
    );
    expect(live.getAllEdgesRaw().length).toBe(refOut.getAllEdgesRaw().length);
  });

  it("S2.2 idempotency: second applyIntoLive produces 0 changes", () => {
    const { db: live, filePath: livePath } = openDb("live.db");
    const { db: remote, filePath: remotePath } = openDb("remote.db");

    insertNode(live, "node-a", { name: "Alpha", summary: "Alpha summary" });
    insertNode(remote, "node-b", { name: "Beta", summary: "Beta summary" });
    remote.insertEdge({
      from_id: "node-b",
      to_id: "node-b",
      relation: "connects_to",
      description: "self link",
    });

    const mergedPath = path.join(tmpDir, "merged.db");
    new MergeEngine().merge(livePath, remotePath, mergedPath);
    const { db: merged } = openDb("merged.db", { readonly: true });

    const first = live.runInTransaction(() => applyIntoLive(live, merged));
    expect(first.inserted + first.updated + first.deleted).toBeGreaterThan(0);

    const second = live.runInTransaction(() => applyIntoLive(live, merged));
    expect(second.inserted).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.deleted).toBe(0);
    expect(second.vectors).toEqual({ published: 0, cleared: 0, deferred: 0 });
  });

  it("S2.3 concurrent RW connection (MCP simulation): apply succeeds without EBUSY/EPERM and reader sees new nodes", () => {
    const { db: live, filePath: livePath } = openDb("live.db");
    const { db: mcpConn } = openDb("live.db");
    const { db: remote, filePath: remotePath } = openDb("remote.db");

    insertNode(live, "existing", { name: "Existing", summary: "Already present" });
    insertNode(remote, "existing", { name: "Existing", summary: "Already present" });
    insertNode(remote, "from-teammate", {
      name: "From Teammate",
      summary: "Arrived via sync while MCP connection is open",
    });

    // Verify MCP connection holds an active handle and can read
    expect(mcpConn.getNode("existing")?.name).toBe("Existing");
    expect(mcpConn.getNode("from-teammate")).toBeUndefined();

    const mergedPath = path.join(tmpDir, "merged.db");
    new MergeEngine().merge(livePath, remotePath, mergedPath);
    const { db: merged } = openDb("merged.db", { readonly: true });

    expect(() => live.runInTransaction(() => applyIntoLive(live, merged))).not.toThrow();

    // MCP connection sees the new node immediately without reopening
    const seen = mcpConn.getNode("from-teammate");
    expect(seen).toBeDefined();
    expect(seen?.summary).toBe("Arrived via sync while MCP connection is open");
  });

  it("S2.4 mid-apply failure triggers ROLLBACK and leaves knowledge tables byte-identical", () => {
    const { db: live, filePath: livePath } = openDb("live.db");
    const { db: snapshot } = openDb("snapshot.db");
    const { db: remote, filePath: remotePath } = openDb("remote.db");

    const origEmb = makeVector("original live embedding");
    insertNode(live, "keep-me", {
      name: "Keep Me",
      summary: "Original summary",
      embedding: origEmb,
    });
    replaceKnowledge(snapshot, live);

    insertNode(remote, "remote-decision", { name: "Decision", summary: "Remote decision" });
    insertNode(remote, "remote-support", { name: "Support", summary: "Remote support" });
    remote.insertEdge({
      from_id: "remote-decision",
      to_id: "remote-support",
      relation: "informed_by",
      description: "because test",
    });
    const edgeRow = remote.execSqlFirst(
      "SELECT id FROM edges WHERE from_id = 'remote-decision' AND to_id = 'remote-support'"
    ) as { id: number };
    remote.upsertSupportBaseline({
      decision_id: "remote-decision",
      support_id: "remote-support",
      edge_key: String(edgeRow.id),
      claim_digest: "c1",
      status_digest: "s1",
      edge_digest: "e1",
      format_version: 2,
      confirmed_at: "2026-12-21T00:00:00.000Z",
      confirmed_by: "agent",
    });

    const mergedPath = path.join(tmpDir, "merged.db");
    new MergeEngine().merge(livePath, remotePath, mergedPath);
    const { db: merged } = openDb("merged.db", { readonly: true });

    // Inject a trigger that fails midway during INSERT into support_revisions
    live.execSql(`
      CREATE TRIGGER fail_on_support_revisions
      BEFORE INSERT ON support_revisions
      BEGIN
        SELECT RAISE(ABORT, 'injected mid-apply failure');
      END;
    `);

    expect(() =>
      live.runInTransaction(() => applyIntoLive(live, merged))
    ).toThrow(/injected mid-apply failure/);

    live.execSql("DROP TRIGGER fail_on_support_revisions");
    expect(contentEquals(live, snapshot)).toBe(true);
    expect(live.getNode("remote-decision")).toBeUndefined();
  });

  it("S2.5 local tables (meta, timeline, usage) of live DB are untouched", () => {
    const { db: live, filePath: livePath } = openDb("live.db");
    ensureSchema(live);
    const { db: remote, filePath: remotePath } = openDb("remote.db");
    ensureSchema(remote);

    live.setMetaValue("local_custom_key", "local_custom_value");
    live.execSqlRun(
      "INSERT INTO timeline (tool, params, result_summary, is_write, is_error, affected_ids) VALUES ('create_concept', '{}', 'local timeline entry', 1, 0, '[]')"
    );
    live.execSqlRun(
      "INSERT INTO usage (tool, query, nodes, returned_chars, returned_tokens) VALUES ('understand', 'local query', 1, 100, 25)"
    );

    const metaBefore = live.execSqlAll("SELECT key, value FROM meta ORDER BY key");
    const timelineBefore = live.execSqlAll("SELECT seq, tool, params, result_summary, is_write, is_error, affected_ids FROM timeline ORDER BY seq");
    const usageBefore = live.execSqlAll("SELECT id, tool, query, nodes, returned_chars, returned_tokens FROM usage ORDER BY id");

    insertNode(remote, "new-node", { name: "New Node", summary: "Added remotely" });
    remote.setMetaValue("local_custom_key", "remote_override_attempt");
    remote.setMetaValue("remote_only_meta", "should_not_appear");
    remote.execSqlRun(
      "INSERT INTO timeline (tool, params, result_summary, is_write, is_error, affected_ids) VALUES ('create_concept', '{}', 'remote timeline', 1, 0, '[]')"
    );
    remote.execSqlRun(
      "INSERT INTO usage (tool, query, nodes, returned_chars, returned_tokens) VALUES ('understand', 'remote query', 2, 200, 50)"
    );

    const mergedPath = path.join(tmpDir, "merged.db");
    new MergeEngine().merge(livePath, remotePath, mergedPath);
    const { db: merged } = openDb("merged.db", { readonly: true });

    live.runInTransaction(() => applyIntoLive(live, merged));

    expect(live.execSqlAll("SELECT key, value FROM meta ORDER BY key")).toEqual(metaBefore);
    expect(live.execSqlAll("SELECT seq, tool, params, result_summary, is_write, is_error, affected_ids FROM timeline ORDER BY seq")).toEqual(timelineBefore);
    expect(live.execSqlAll("SELECT id, tool, query, nodes, returned_chars, returned_tokens FROM usage ORDER BY id")).toEqual(usageBefore);
    expect(live.getMetaValue("remote_only_meta")).toBeUndefined();
    expect(live.getNode("new-node")).toBeDefined();
  });

  it("S2.6 FTS: newly applied node is found by text search", () => {
    const { db: live, filePath: livePath } = openDb("live.db");
    ensureSchema(live);
    const { db: remote, filePath: remotePath } = openDb("remote.db");
    ensureSchema(remote);

    insertNode(live, "local-one", {
      name: "Local Module",
      summary: "Handles authentication tokens",
    });
    insertNode(remote, "remote-one", {
      name: "Quantum Flux Capacitor",
      summary: "Stabilizes hyperdrive oscillation telemetry",
    });

    const mergedPath = path.join(tmpDir, "merged.db");
    new MergeEngine().merge(livePath, remotePath, mergedPath);
    const { db: merged } = openDb("merged.db", { readonly: true });

    live.runInTransaction(() => applyIntoLive(live, merged));

    const hits = ftsSearch(live, "hyperdrive oscillation", 10);
    expect(hits.map((h) => h.id)).toContain("remote-one");
    const localHits = ftsSearch(live, "authentication tokens", 10);
    expect(localHits.map((h) => h.id)).toContain("local-one");
  });

  it("S2.7 vectors: unchanged kept, current-gen updated via publishNodeEmbedding, ineligible cleared via clearNodeVector, foreign-gen deferred to reembed", () => {
    const { db: live } = openDb("live.db");
    const active = enableVectors(live);

    // Prepare initial live state:
    // (a) unchanged-node: valid vector of active generation
    insertNode(live, "unchanged-node", {
      name: "Unchanged",
      summary: "stays identical across sync",
    });
    const unchangedVec = makeVector("stays identical across sync");
    expect(
      live.publishNodeEmbedding(
        {
          ...active,
          id: "unchanged-node",
          name: "Unchanged",
          kind: "feature",
          summary: "stays identical across sync",
        },
        unchangedVec
      )
    ).toBe(true);

    // (b) updated-node: starts with old text/vector, will be updated remotely with active generation
    insertNode(live, "updated-node", {
      name: "Updated",
      summary: "old summary text",
    });
    expect(
      live.publishNodeEmbedding(
        {
          ...active,
          id: "updated-node",
          name: "Updated",
          kind: "feature",
          summary: "old summary text",
        },
        makeVector("old summary text")
      )
    ).toBe(true);

    // (c1) refuted-node, (c2) expired-node, (c3) deleted-node: all start with active vectors
    for (const id of ["refuted-node", "expired-node", "deleted-node"] as const) {
      insertNode(live, id, { name: id, summary: `summary for ${id}` });
      expect(
        live.publishNodeEmbedding(
          {
            ...active,
            id,
            name: id,
            kind: "feature",
            summary: `summary for ${id}`,
          },
          makeVector(`summary for ${id}`)
        )
      ).toBe(true);
    }

    // Build merged DB directly representing the post-merge state
    const { db: merged } = openDb("merged-vec.db");
    replaceKnowledge(merged, live);

    // (b) updated remotely with a fresh vector of the SAME active generation
    const newRemoteVec = makeVector("brand new distributed consensus algorithm");
    merged.execSqlRun(
      "UPDATE nodes SET summary = ?, embedding = ?, embedding_generation = ? WHERE id = 'updated-node'",
      "brand new distributed consensus algorithm",
      newRemoteVec,
      active.generation
    );

    // (c1) became refuted
    merged.execSqlRun(
      "UPDATE nodes SET epistemic_status = 'refuted' WHERE id = 'refuted-node'"
    );
    // (c2) became expired
    merged.execSqlRun(
      "UPDATE nodes SET valid_until = '2020-01-01T00:00:00.000Z' WHERE id = 'expired-node'"
    );
    // (c3) soft-deleted
    merged.execSqlRun(
      "UPDATE nodes SET removed_at = '2026-12-21T00:00:00.000Z' WHERE id = 'deleted-node'"
    );

    // (d) foreign generation node added remotely
    const foreignVec = makeVector("foreign generation vector");
    insertNode(merged, "foreign-gen-node", {
      name: "Foreign Gen",
      summary: "computed with a different generation",
      embedding: foreignVec,
    });
    merged.execSqlRun(
      "UPDATE nodes SET embedding_generation = ? WHERE id = 'foreign-gen-node'",
      active.generation + 99
    );

    const publishSpy = vi.spyOn(live, "publishNodeEmbedding");
    const clearSpy = vi.spyOn(live, "clearNodeVector");

    const res = live.runInTransaction(() => applyIntoLive(live, merged));

    // (a) unchanged-node was NOT touched by publishNodeEmbedding or clearNodeVector, shadow row intact
    expect(shadowRow(live, "unchanged-node")).toMatchObject({
      id: "unchanged-node",
      generation: active.generation,
    });
    expect(
      publishSpy.mock.calls.some(([arg]) => arg.id === "unchanged-node")
    ).toBe(false);
    expect(clearSpy.mock.calls.some(([id]) => id === "unchanged-node")).toBe(false);

    // (b) updated-node published via publishNodeEmbedding and found by vectorTopK
    expect(res.vectors.published).toBe(1);
    expect(
      publishSpy.mock.calls.some(([arg]) => arg.id === "updated-node")
    ).toBe(true);
    expect(shadowRow(live, "updated-node")).toMatchObject({
      id: "updated-node",
      generation: active.generation,
    });

    // (c) refuted, expired, deleted vectors cleared via clearNodeVector
    expect(res.vectors.cleared).toBe(3);
    for (const id of ["refuted-node", "expired-node", "deleted-node"] as const) {
      expect(clearSpy).toHaveBeenCalledWith(id);
      expect(shadowRow(live, id)).toBeUndefined();
      const row = live.getNodeIncludingRemoved(id)!;
      expect(row.embedding).toBeNull();
      expect(row.embedding_generation).toBeNull();
    }

    // (d) foreign-gen-node NOT published into nodes_vec and appears in getNodesNeedingReembed
    expect(res.vectors.deferred).toBe(1);
    expect(
      publishSpy.mock.calls.some(([arg]) => arg.id === "foreign-gen-node")
    ).toBe(false);
    expect(shadowRow(live, "foreign-gen-node")).toBeUndefined();
    const reembedIds = live.getNodesNeedingReembed(active, 50).map((n) => n.id);
    expect(reembedIds).toContain("foreign-gen-node");
    expect(reembedIds).not.toContain("unchanged-node");
    expect(reembedIds).not.toContain("updated-node");

    // Verify vectorTopK locates updated-node (note: vectorTopK only requires complete
    // shadow coverage for nodes carrying active.generation; foreign-gen-node is
    // excluded from getAllActiveNodesWithEmbeddings because its generation differs).
    const top = live.vectorTopK(vectorToJson(newRemoteVec), 5, active);
    expect(top).not.toBeNull();
    expect(top![0].id).toBe("updated-node");
  });

  it("S2.8 FK violation in merged graph rejects before COMMIT and leaves live DB unchanged", () => {
    const { db: live } = openDb("live.db");
    const { db: snapshot } = openDb("snapshot.db");
    const { db: badMerged } = openDb("bad-merged.db");

    insertNode(live, "safe-node", { name: "Safe", summary: "Must remain intact" });
    replaceKnowledge(snapshot, live);

    insertNode(badMerged, "safe-node", { name: "Safe", summary: "Would overwrite" });
    insertNode(badMerged, "orphan-child", { name: "Orphan", summary: "Broken parent FK" });
    // Disable FK on source temporarily to plant a broken foreign key
    badMerged.pragma("foreign_keys = OFF");
    badMerged.execSqlRun(
      "UPDATE nodes SET parent_id = 'non-existent-parent' WHERE id = 'orphan-child'"
    );
    badMerged.pragma("foreign_keys = ON");

    expect(() =>
      live.runInTransaction(() => applyIntoLive(live, badMerged))
    ).toThrow(/foreign key violation/i);

    expect(contentEquals(live, snapshot)).toBe(true);
    expect(live.getNode("orphan-child")).toBeUndefined();
  });

  it("S2.9 replaceKnowledge(base, shared): contentEquals is true after replace and false after edit", () => {
    const { db: base } = openDb("base.db");
    const { db: shared } = openDb("shared.db");

    insertNode(base, "stale-node", { name: "Stale", summary: "Old base node" });

    insertNode(shared, "parent-node", {
      name: "Parent",
      summary: "Shared parent",
      embedding: makeVector("shared parent"),
    });
    insertNode(shared, "child-node", {
      name: "Child",
      summary: "Shared child",
      parent_id: "parent-node",
    });
    shared.insertEdge({
      from_id: "child-node",
      to_id: "parent-node",
      relation: "depends_on",
      description: "child depends on parent",
    });

    expect(contentEquals(base, shared)).toBe(false);

    replaceKnowledge(base, shared);
    expect(contentEquals(base, shared)).toBe(true);

    // Edit one byte in a BLOB and verify contentEquals detects the divergence
    const mutated = makeVector("shared parent");
    mutated[0] = (mutated[0] + 1) & 0xff;
    shared.execSqlRun("UPDATE nodes SET embedding = ? WHERE id = ?", mutated, "parent-node");
    expect(contentEquals(base, shared)).toBe(false);
  });

  it("S2.10 guard: merging fixtures with rows in every knowledge table produces no non-empty user table outside KNOWLEDGE_TABLES + local/derived", () => {
    const { db: left, filePath: leftPath } = openDb("guard-left.db");
    const { db: right, filePath: rightPath } = openDb("guard-right.db");
    ensureSchema(left);
    ensureSchema(right);

    // Populate every table in KNOWLEDGE_TABLES across left and right
    // 1. nodes
    insertNode(left, "mod-1", { name: "Module 1", kind: "module", summary: "Module 1 summary" });
    insertNode(left, "dec-1", { name: "Decision 1", kind: "decision", summary: "Decision 1 summary" });
    insertNode(left, "sup-1", { name: "Support 1", kind: "feature", summary: "Support 1 summary" });
    insertNode(left, "dig-1", { name: "Digest 1", kind: "digest", summary: "Digest 1 summary", parent_id: "mod-1" });
    insertNode(left, "conflict-edge-from", { name: "From", summary: "From summary" });
    insertNode(left, "conflict-edge-to", { name: "To", summary: "To summary" });

    insertNode(right, "mod-1", { name: "Module 1", kind: "module", summary: "Module 1 summary" });
    insertNode(right, "dec-2", { name: "Decision 2", kind: "decision", summary: "Decision 2 summary" });
    insertNode(right, "sup-2", { name: "Support 2", kind: "feature", summary: "Support 2 summary" });
    insertNode(right, "conflict-edge-from", { name: "From", summary: "From summary" });
    insertNode(right, "conflict-edge-to", { name: "To", summary: "To summary" });

    // 2. edges (including one conflicting edge to populate merge_conflicts)
    left.insertEdge({
      from_id: "dec-1",
      to_id: "sup-1",
      relation: "informed_by",
      description: "left rationale",
    });
    left.insertEdge({
      from_id: "conflict-edge-from",
      to_id: "conflict-edge-to",
      relation: "connects_to",
      description: "left edge desc",
    });
    right.insertEdge({
      from_id: "dec-2",
      to_id: "sup-2",
      relation: "informed_by",
      description: "right rationale",
    });
    right.insertEdge({
      from_id: "conflict-edge-from",
      to_id: "conflict-edge-to",
      relation: "connects_to",
      description: "right edge desc",
    });

    // 3. support_baselines + 4. support_revisions
    const leftEdgeId = (
      left.execSqlFirst(
        "SELECT id FROM edges WHERE from_id = 'dec-1' AND to_id = 'sup-1'"
      ) as { id: number }
    ).id;
    left.upsertSupportBaseline({
      decision_id: "dec-1",
      support_id: "sup-1",
      edge_key: String(leftEdgeId),
      claim_digest: "claim-1",
      status_digest: "status-1",
      edge_digest: "edge-1",
      format_version: 2,
      confirmed_at: "2026-12-21T00:00:00.000Z",
      confirmed_by: "agent",
    });
    left.execSqlRun(
      `INSERT INTO support_revisions(decision_id,support_id,edge_key,claim_digest,status_digest,edge_digest,format_version,confirmed_at,recorded_at,source,reason)
       VALUES ('dec-1','sup-1',?,'claim-1','status-1','edge-1',2,'2026-12-21T00:00:00.000Z','2026-12-21T00:00:00.000Z','agent','confirmed')`,
      String(leftEdgeId)
    );

    // 5. slots
    left.execSqlRun(
      "INSERT INTO slots (project, role, node_id, updated_at) VALUES ('', 'entrypoint', 'mod-1', '2026-12-21T00:00:00.000Z')"
    );

    // 6. trails + 7. trail_members
    left.execSqlRun(
      "INSERT INTO trails (id, name, summary, stale, created_at) VALUES ('trail-1', 'Trail 1', 'Why dec-1 follows', 0, '2026-12-21T00:00:00.000Z')"
    );
    left.execSqlRun(
      "INSERT INTO trail_members (trail_id, position, node_id, fingerprint) VALUES ('trail-1', 0, 'sup-1', 'fp-1')"
    );
    left.execSqlRun(
      "INSERT INTO trail_members (trail_id, position, node_id, fingerprint) VALUES ('trail-1', 1, 'dec-1', 'fp-2')"
    );

    // 8. node_artifacts
    left.execSqlRun(
      `INSERT INTO node_artifacts (node_id, kind, ref, digest, checked_at, checked_by)
       VALUES ('sup-1', 'file', 'src/example.ts', 'abc123', '2026-12-21T00:00:00.000Z', 'check_artifacts')`
    );

    // 9. status_history
    left.ensureSchemaTable("status_history");
    left.execSqlRun(
      `INSERT INTO status_history (node_id, from_status, to_status, reason, field, at)
       VALUES ('dec-1', 'open', 'validated', 'verified in test', 'epistemic_status', '2026-12-21T00:00:00.000Z')`
    );

    // 10. aliases
    left.recordAlias("legacy-mod-1", "mod-1");

    // 11. digest_sources
    left.ensureDigestSourcesTable();
    left.execSqlRun(
      "INSERT INTO digest_sources (digest_id, sources, format_version) VALUES ('dig-1', ?, 1)",
      JSON.stringify([{ node_id: "sup-1", updated_at: "2026-12-21T00:00:00.000Z" }])
    );

    // 12. provenance_audit_runs
    left.ensureProvenanceAuditTable();
    left.execSqlRun(
      `INSERT INTO provenance_audit_runs (root_id, direction, params, result, created_at)
       VALUES ('sup-1', 'impact', '{}', '{"at_risk":[]}', '2026-12-21T00:00:00.000Z')`
    );

    // 13. merge_conflicts (produced automatically by the conflicting edge above)

    const mergedPath = path.join(tmpDir, "guard-merged.db");
    new MergeEngine().merge(leftPath, rightPath, mergedPath);
    const { db: merged } = openDb("guard-merged.db", { readonly: true });

    // Every single table in KNOWLEDGE_TABLES must have >= 1 row in merged output
    for (const table of KNOWLEDGE_TABLES) {
      const row = merged.execSqlFirst(`SELECT COUNT(*) AS n FROM "${table}"`) as { n: number };
      expect(row.n, `Expected table "${table}" to be non-empty in merged output`).toBeGreaterThan(0);
    }

    // No non-empty user table may exist outside KNOWLEDGE_TABLES ∪ {meta, timeline, usage, FTS*, nodes_vec}
    const allowedNonKnowledge = new Set(["meta", "timeline", "usage", "nodes_vec"]);
    const isFtsTable = (name: string): boolean =>
      name === "nodes_fts" ||
      name.startsWith("nodes_fts_") ||
      name === "nodes_fts_tri" ||
      name.startsWith("nodes_fts_tri_");
    const knowledgeSet = new Set<string>(KNOWLEDGE_TABLES);

    const allTables = merged.execSqlAll(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
    ) as Array<{ name: string }>;

    const unexpectedNonEmpty: string[] = [];
    for (const { name } of allTables) {
      if (knowledgeSet.has(name) || allowedNonKnowledge.has(name) || isFtsTable(name)) {
        continue;
      }
      const count = (merged.execSqlFirst(`SELECT COUNT(*) AS n FROM "${name}"`) as { n: number }).n;
      if (count > 0) unexpectedNonEmpty.push(name);
    }
    expect(unexpectedNonEmpty).toEqual([]);

    // Also verify applying this full-table merged output into live produces exact equality
    liveApplyCheck: {
      const { db: liveCopy } = openDb("guard-live-copy.db");
      ensureSchema(liveCopy);
      replaceKnowledge(liveCopy, left);
      liveCopy.runInTransaction(() => applyIntoLive(liveCopy, merged));
      expect(contentEquals(liveCopy, merged)).toBe(true);
      break liveApplyCheck;
    }
  });
});
