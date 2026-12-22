import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { KnowledgeDB } from "../db.js";
import { MergeEngine, MERGE_SUFFIX_LEFT, MERGE_SUFFIX_RIGHT } from "../merge.js";
import { runMerge } from "../merge-cli.js";
import { confirmSupports } from "../support-baselines.js";
import { provenanceTrace } from "../provenance.js";
import { resolveConflict } from "../tools.js";
import { cleanupDir } from "./helpers/cleanup.js";

let tmpDir: string;

function dbPath(name: string): string {
  return path.join(tmpDir, name);
}

function createDb(name: string): { db: KnowledgeDB; filePath: string } {
  const filePath = dbPath(name);
  const db = new KnowledgeDB(filePath);
  return { db, filePath };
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
    embedding: null,
  });
}

function copyDb(srcPath: string, destName: string): string {
  const dest = dbPath(destName);
  // Materialize cleanly via VACUUM INTO so WAL pages are included
  const src = new KnowledgeDB(srcPath);
  try {
    src.execSqlRun("VACUUM INTO ?", dest);
  } finally {
    src.close();
  }
  return dest;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "megamemory-merge-base-test-"));
});

afterEach(async () => {
  await cleanupDir(tmpDir);
});

describe("MergeEngine 3-way (--base, Plan 44 S1)", () => {
  it("1. remote changed node, local == base -> takes remote, resolvedByBase = 1, 0 conflicts", () => {
    const base = createDb("base.db");
    insertNode(base.db, "alpha", { summary: "base summary" });
    base.db.close();

    const leftPath = copyDb(base.filePath, "left.db");
    const rightPath = copyDb(base.filePath, "right.db");
    const right = new KnowledgeDB(rightPath);
    right.updateNode("alpha", { summary: "remote summary" });
    right.close();

    const outPath = dbPath("out.db");
    const result = new MergeEngine().merge(leftPath, rightPath, outPath, { base: base.filePath });

    expect(result.conceptConflicts).toBe(0);
    expect(result.edgeConflicts).toBe(0);
    expect(result.resolvedByBase).toBe(1);
    expect(result.clean).toBe(1);

    const out = new KnowledgeDB(outPath, { readonly: true });
    try {
      const node = out.getNodeIncludingRemoved("alpha");
      expect(node?.summary).toBe("remote summary");
      expect(out.getAllNodesRaw()).toHaveLength(1);
    } finally {
      out.close();
    }
  });

  it("2. local changed node, remote == base -> keeps local, resolvedByBase = 1, 0 conflicts", () => {
    const base = createDb("base.db");
    insertNode(base.db, "alpha", { summary: "base summary" });
    base.db.close();

    const leftPath = copyDb(base.filePath, "left.db");
    const rightPath = copyDb(base.filePath, "right.db");
    const left = new KnowledgeDB(leftPath);
    left.updateNode("alpha", { summary: "local summary" });
    left.close();

    const outPath = dbPath("out.db");
    const result = new MergeEngine().merge(leftPath, rightPath, outPath, { base: base.filePath });

    expect(result.conceptConflicts).toBe(0);
    expect(result.edgeConflicts).toBe(0);
    expect(result.resolvedByBase).toBe(1);
    expect(result.clean).toBe(1);

    const out = new KnowledgeDB(outPath, { readonly: true });
    try {
      const node = out.getNodeIncludingRemoved("alpha");
      expect(node?.summary).toBe("local summary");
      expect(out.getAllNodesRaw()).toHaveLength(1);
    } finally {
      out.close();
    }
  });

  it("3. both sides changed differently -> conflict group as without base", () => {
    const base = createDb("base.db");
    insertNode(base.db, "alpha", { summary: "base summary" });
    base.db.close();

    const leftPath = copyDb(base.filePath, "left.db");
    const rightPath = copyDb(base.filePath, "right.db");
    const left = new KnowledgeDB(leftPath);
    left.updateNode("alpha", { summary: "local summary" });
    left.close();
    const right = new KnowledgeDB(rightPath);
    right.updateNode("alpha", { summary: "remote summary" });
    right.close();

    const outPath = dbPath("out.db");
    const result = new MergeEngine().merge(leftPath, rightPath, outPath, { base: base.filePath });

    expect(result.conceptConflicts).toBe(1);
    expect(result.resolvedByBase).toBeUndefined();
    expect(result.mergeGroups).toHaveLength(1);

    const out = new KnowledgeDB(outPath, { readonly: true });
    try {
      expect(out.getNodeIncludingRemoved(`alpha${MERGE_SUFFIX_LEFT}`)?.summary).toBe("local summary");
      expect(out.getNodeIncludingRemoved(`alpha${MERGE_SUFFIX_RIGHT}`)?.summary).toBe("remote summary");
    } finally {
      out.close();
    }
  });

  it("4. both sides changed identically -> clean single copy", () => {
    const base = createDb("base.db");
    insertNode(base.db, "alpha", { summary: "base summary" });
    base.db.close();

    const leftPath = copyDb(base.filePath, "left.db");
    const rightPath = copyDb(base.filePath, "right.db");
    const left = new KnowledgeDB(leftPath);
    left.updateNode("alpha", { summary: "same new summary" });
    left.close();
    const right = new KnowledgeDB(rightPath);
    right.updateNode("alpha", { summary: "same new summary" });
    right.close();

    const outPath = dbPath("out.db");
    const result = new MergeEngine().merge(leftPath, rightPath, outPath, { base: base.filePath });

    expect(result.conceptConflicts).toBe(0);
    expect(result.clean).toBe(1);
    expect(result.resolvedByBase).toBeUndefined();

    const out = new KnowledgeDB(outPath, { readonly: true });
    try {
      expect(out.getNodeIncludingRemoved("alpha")?.summary).toBe("same new summary");
      expect(out.getAllNodesRaw()).toHaveLength(1);
    } finally {
      out.close();
    }
  });

  it("5. without base -> identical output rows as legacy 2-way merge", () => {
    const left = createDb("left.db");
    insertNode(left.db, "same", { summary: "unchanged" });
    insertNode(left.db, "diff", { summary: "left version" });
    insertNode(left.db, "left-only", { summary: "only left" });
    left.db.insertEdge({ from_id: "same", to_id: "left-only", relation: "depends_on", description: "left edge" });
    left.db.close();

    const right = createDb("right.db");
    insertNode(right.db, "same", { summary: "unchanged" });
    insertNode(right.db, "diff", { summary: "right version" });
    insertNode(right.db, "right-only", { summary: "only right" });
    right.db.insertEdge({ from_id: "same", to_id: "right-only", relation: "depends_on", description: "right edge" });
    right.db.close();

    const outA = dbPath("outA.db");
    const outB = dbPath("outB.db");
    const engine = new MergeEngine();
    const resA = engine.merge(left.filePath, right.filePath, outA);
    const resB = engine.merge(left.filePath, right.filePath, outB, {});

    expect(resA.clean).toBe(resB.clean);
    expect(resA.conceptConflicts).toBe(1);
    expect(resB.conceptConflicts).toBe(1);
    expect(resA.resolvedByBase).toBeUndefined();
    expect(resA.protectedTombstones).toBeUndefined();

    const dbA = new KnowledgeDB(outA, { readonly: true });
    const dbB = new KnowledgeDB(outB, { readonly: true });
    try {
      const stripMeta = (n: ReturnType<KnowledgeDB["getAllNodesRaw"]>[number]) => ({
        id: n.id,
        name: n.name,
        kind: n.kind,
        summary: n.summary,
        needs_merge: n.needs_merge,
        removed_at: n.removed_at,
      });
      expect(dbA.getAllNodesRaw().map(stripMeta)).toEqual(dbB.getAllNodesRaw().map(stripMeta));
      const stripEdge = (e: ReturnType<KnowledgeDB["getAllEdgesRaw"]>[number]) => ({
        from_id: e.from_id,
        to_id: e.to_id,
        relation: e.relation,
        description: e.description,
        needs_merge: e.needs_merge,
      });
      expect(dbA.getAllEdgesRaw().map(stripEdge)).toEqual(dbB.getAllEdgesRaw().map(stripEdge));
    } finally {
      dbA.close();
      dbB.close();
    }
  });

  it("6. remote tombstone with no live informed_by supporters -> applied cleanly", () => {
    const base = createDb("base.db");
    insertNode(base.db, "obsolete", { summary: "old node" });
    base.db.close();

    const leftPath = copyDb(base.filePath, "left.db");
    const rightPath = copyDb(base.filePath, "right.db");
    const right = new KnowledgeDB(rightPath);
    right.softDeleteNode("obsolete", "no longer needed");
    right.close();

    const outPath = dbPath("out.db");
    const result = new MergeEngine().merge(leftPath, rightPath, outPath, { base: base.filePath });

    expect(result.conceptConflicts).toBe(0);
    expect(result.resolvedByBase).toBe(1);
    expect(result.removedClean).toBe(1);
    expect(result.protectedTombstones).toBeUndefined();

    const out = new KnowledgeDB(outPath, { readonly: true });
    try {
      const node = out.getNodeIncludingRemoved("obsolete");
      expect(node?.removed_at).not.toBeNull();
      expect(node?.removed_reason).toBe("no longer needed");
    } finally {
      out.close();
    }
  });

  it("7. remote tombstone with live informed_by supporter -> conflict group, node stays alive, protectedTombstones = 1", () => {
    const base = createDb("base.db");
    insertNode(base.db, "support-node", { summary: "important evidence" });
    base.db.close();

    const leftPath = copyDb(base.filePath, "left.db");
    const rightPath = copyDb(base.filePath, "right.db");

    // Local adds a decision relying on support-node
    const left = new KnowledgeDB(leftPath);
    insertNode(left, "decision-node", { kind: "decision", summary: "relies on evidence" });
    left.insertEdge({
      from_id: "decision-node",
      to_id: "support-node",
      relation: "informed_by",
      description: "evidence proves the decision",
    });
    left.close();

    // Remote soft-deletes support-node
    const right = new KnowledgeDB(rightPath);
    right.softDeleteNode("support-node", "remote cleanup");
    right.close();

    const outPath = dbPath("out.db");
    const result = new MergeEngine().merge(leftPath, rightPath, outPath, { base: base.filePath });

    expect(result.protectedTombstones).toBe(1);
    expect(result.conceptConflicts).toBe(1);
    expect(result.resolvedByBase).toBeUndefined();

    const out = new KnowledgeDB(outPath, { readonly: true });
    try {
      const leftCopy = out.getNodeIncludingRemoved(`support-node${MERGE_SUFFIX_LEFT}`);
      const rightCopy = out.getNodeIncludingRemoved(`support-node${MERGE_SUFFIX_RIGHT}`);
      expect(leftCopy?.removed_at).toBeNull();
      expect(rightCopy?.removed_at).not.toBeNull();

      // The decision's informed_by edge stays alive and points to the live left copy
      const edges = out.getAllEdgesRaw().filter((e) => e.from_id === "decision-node" && e.relation === "informed_by");
      expect(edges).toHaveLength(1);
      expect(edges[0].to_id).toBe(`support-node${MERGE_SUFFIX_LEFT}`);
      expect(edges[0].removed_at).toBeNull();
    } finally {
      out.close();
    }
  });

  it("8. edge rationale changed only remotely -> applied cleanly, needs_merge = 0", () => {
    const base = createDb("base.db");
    insertNode(base.db, "a");
    insertNode(base.db, "b");
    base.db.insertEdge({ from_id: "a", to_id: "b", relation: "informed_by", description: "old rationale" });
    base.db.close();

    const leftPath = copyDb(base.filePath, "left.db");
    const rightPath = copyDb(base.filePath, "right.db");
    const right = new KnowledgeDB(rightPath);
    right.execSqlRun(
      "UPDATE edges SET description = ? WHERE from_id = 'a' AND to_id = 'b' AND relation = 'informed_by'",
      "updated rationale"
    );
    right.close();

    const outPath = dbPath("out.db");
    const result = new MergeEngine().merge(leftPath, rightPath, outPath, { base: base.filePath });

    expect(result.edgeConflicts).toBe(0);
    expect(result.conceptConflicts).toBe(0);
    expect(result.resolvedByBase).toBe(1);

    const out = new KnowledgeDB(outPath, { readonly: true });
    try {
      const edges = out.getAllEdgesRaw();
      expect(edges).toHaveLength(1);
      expect(edges[0].description).toBe("updated rationale");
      expect(edges[0].needs_merge).toBe(0);
    } finally {
      out.close();
    }
  });

  it("9. edge changed on both sides -> edge conflict as before", () => {
    const base = createDb("base.db");
    insertNode(base.db, "a");
    insertNode(base.db, "b");
    base.db.insertEdge({ from_id: "a", to_id: "b", relation: "informed_by", description: "base rationale" });
    base.db.close();

    const leftPath = copyDb(base.filePath, "left.db");
    const rightPath = copyDb(base.filePath, "right.db");
    const left = new KnowledgeDB(leftPath);
    left.execSqlRun("UPDATE edges SET description = ? WHERE from_id = 'a' AND to_id = 'b'", "left rationale");
    left.close();
    const right = new KnowledgeDB(rightPath);
    right.execSqlRun("UPDATE edges SET description = ? WHERE from_id = 'a' AND to_id = 'b'", "right rationale");
    right.close();

    const outPath = dbPath("out.db");
    const result = new MergeEngine().merge(leftPath, rightPath, outPath, { base: base.filePath });

    expect(result.edgeConflicts).toBe(1);

    const out = new KnowledgeDB(outPath, { readonly: true });
    try {
      const edges = out.getAllEdgesRaw();
      expect(edges).toHaveLength(1);
      expect(edges[0].needs_merge).toBe(1);
      expect(out.getMergeConflicts()).toHaveLength(1);
    } finally {
      out.close();
    }
  });

  it("10. previously confirmed edge replaced by 3-way -> provenance_trace reports support_check.state = 'changed'", () => {
    const base = createDb("base.db");
    insertNode(base.db, "dec", { kind: "decision", summary: "Architecture choice" });
    insertNode(base.db, "sup", { kind: "feature", summary: "Measured benchmark" });
    base.db.insertEdge({ from_id: "dec", to_id: "sup", relation: "informed_by", description: "old rationale" });

    // Confirm the support in base so both left and right inherit the baseline
    const traceBefore = provenanceTrace(base.db, { node_id: "dec" });
    const supEntry = traceBefore.supports?.[0];
    expect(supEntry).toBeDefined();
    expect(supEntry!.claim_digest).not.toBeNull();
    expect(supEntry!.status_digest).not.toBeNull();
    confirmSupports(base.db, {
      decision_id: "dec",
      expected_claim_digest: traceBefore.current_digests!.claim,
      items: [
        {
          support_id: supEntry!.support_id,
          expected_claim_digest: supEntry!.claim_digest!,
          expected_status_digest: supEntry!.status_digest!,
          expected_edge_digest: supEntry!.edge_digest,
        },
      ],
    });
    expect(provenanceTrace(base.db, { node_id: "dec" }).support_check?.state).toBe("unchanged");
    base.db.close();

    const leftPath = copyDb(base.filePath, "left.db");
    const rightPath = copyDb(base.filePath, "right.db");

    // Remote changes the edge rationale without re-confirming
    const right = new KnowledgeDB(rightPath);
    right.execSqlRun(
      "UPDATE edges SET description = ? WHERE from_id = 'dec' AND to_id = 'sup' AND relation = 'informed_by'",
      "changed remote rationale"
    );
    right.close();

    const outPath = dbPath("out.db");
    const result = new MergeEngine().merge(leftPath, rightPath, outPath, { base: base.filePath });
    expect(result.edgeConflicts).toBe(0);

    const out = new KnowledgeDB(outPath);
    try {
      const traceAfter = provenanceTrace(out, { node_id: "dec" });
      expect(traceAfter.support_check?.state).toBe("changed");
      expect(traceAfter.support_check?.state).not.toBe("unchanged");
    } finally {
      out.close();
    }
  });

  it("11. conflict resolved locally while colleague == base -> no suffixed copies, colleague edges remapped to canonical id, conceptConflicts = 0 (and mirrored)", async () => {
    // Step 1: produce a base DB that contains an unresolved node conflict for "item"
    const s1 = createDb("s1.db");
    insertNode(s1.db, "item", { summary: "v1" });
    insertNode(s1.db, "peer", { summary: "peer node" });
    s1.db.close();

    const s2 = createDb("s2.db");
    insertNode(s2.db, "item", { summary: "v2" });
    insertNode(s2.db, "peer", { summary: "peer node" });
    s2.db.close();

    const basePath = dbPath("base-conflict.db");
    const initialMerge = new MergeEngine().merge(s1.filePath, s2.filePath, basePath);
    expect(initialMerge.conceptConflicts).toBe(1);
    const mergeGroup = initialMerge.mergeGroups[0];

    // Local resolves the conflict to canonical "item" with a brand new third summary
    const resolvedPath = copyDb(basePath, "resolved.db");
    const resolvedDb = new KnowledgeDB(resolvedPath);
    await resolveConflict(resolvedDb, {
      merge_group: mergeGroup,
      resolved: { summary: "v3 resolved combined" },
      reason: "merged both versions",
    });
    resolvedDb.close();

    // Colleague still has base copies (::left / ::right) and adds an edge to item::left
    const colleaguePath = copyDb(basePath, "colleague.db");
    const colleagueDb = new KnowledgeDB(colleaguePath);
    colleagueDb.insertEdge({
      from_id: "peer",
      to_id: `item${MERGE_SUFFIX_LEFT}`,
      relation: "depends_on",
      description: "colleague edge",
    });
    colleagueDb.close();

    // Direction A: resolved on left, colleague on right
    const outLeftResolved = dbPath("out-left-resolved.db");
    const resA = new MergeEngine().merge(resolvedPath, colleaguePath, outLeftResolved, { base: basePath });
    expect(resA.conceptConflicts).toBe(0);
    expect(resA.resolvedByBase).toBeGreaterThanOrEqual(1);

    const outA = new KnowledgeDB(outLeftResolved, { readonly: true });
    try {
      expect(outA.getNodeIncludingRemoved("item")?.summary).toBe("v3 resolved combined");
      expect(outA.getNodeIncludingRemoved(`item${MERGE_SUFFIX_LEFT}`)).toBeUndefined();
      expect(outA.getNodeIncludingRemoved(`item${MERGE_SUFFIX_RIGHT}`)).toBeUndefined();
      const edges = outA.getAllEdgesRaw().filter((e) => e.from_id === "peer");
      expect(edges).toHaveLength(1);
      expect(edges[0].to_id).toBe("item");
    } finally {
      outA.close();
    }

    // Direction B (mirrored): colleague on left, resolved on right
    const outRightResolved = dbPath("out-right-resolved.db");
    const resB = new MergeEngine().merge(colleaguePath, resolvedPath, outRightResolved, { base: basePath });
    expect(resB.conceptConflicts).toBe(0);
    expect(resB.resolvedByBase).toBeGreaterThanOrEqual(1);

    const outB = new KnowledgeDB(outRightResolved, { readonly: true });
    try {
      expect(outB.getNodeIncludingRemoved("item")?.summary).toBe("v3 resolved combined");
      expect(outB.getNodeIncludingRemoved(`item${MERGE_SUFFIX_LEFT}`)).toBeUndefined();
      expect(outB.getNodeIncludingRemoved(`item${MERGE_SUFFIX_RIGHT}`)).toBeUndefined();
      const edges = outB.getAllEdgesRaw().filter((e) => e.from_id === "peer");
      expect(edges).toHaveLength(1);
      expect(edges[0].to_id).toBe("item");
    } finally {
      outB.close();
    }
  });

  it("12. merge_conflicts row changed on one side -> single row with updated state, no duplicate", async () => {
    // Produce a base DB with an unresolved edge conflict in merge_conflicts
    const s1 = createDb("e1.db");
    insertNode(s1.db, "a");
    insertNode(s1.db, "b");
    s1.db.insertEdge({ from_id: "a", to_id: "b", relation: "depends_on", description: "left desc" });
    s1.db.close();

    const s2 = createDb("e2.db");
    insertNode(s2.db, "a");
    insertNode(s2.db, "b");
    s2.db.insertEdge({ from_id: "a", to_id: "b", relation: "depends_on", description: "right desc" });
    s2.db.close();

    const basePath = dbPath("base-edge-conflict.db");
    const initial = new MergeEngine().merge(s1.filePath, s2.filePath, basePath);
    expect(initial.edgeConflicts).toBe(1);

    const baseCheck = new KnowledgeDB(basePath, { readonly: true });
    const conflictGroup = baseCheck.getMergeConflicts()[0].merge_group;
    baseCheck.close();

    // Local resolves the edge conflict; remote stays equal to base
    const localPath = copyDb(basePath, "local-edge-resolved.db");
    const localDb = new KnowledgeDB(localPath);
    await resolveConflict(localDb, {
      merge_group: conflictGroup,
      prefer: "right",
      resolved: { summary: "unused for edge-only" },
      reason: "accept right rationale",
    });
    localDb.close();

    const remotePath = copyDb(basePath, "remote-edge-unresolved.db");

    const outPath = dbPath("out-edge-resolved.db");
    const res = new MergeEngine().merge(localPath, remotePath, outPath, { base: basePath });
    expect(res.edgeConflicts).toBe(0);

    const out = new KnowledgeDB(outPath, { readonly: true });
    try {
      const conflicts = out.getMergeConflicts(undefined, true);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0].state).toBe("resolved");
      const edges = out.getAllEdgesRaw();
      expect(edges).toHaveLength(1);
      expect(edges[0].needs_merge).toBe(0);
      expect(edges[0].description).toBe("right desc");
    } finally {
      out.close();
    }
  });

  it("13. base with different schema user_version -> rejected, output not created", () => {
    const base = createDb("base-old.db");
    insertNode(base.db, "alpha");
    const currentVersion = base.db.getUserVersion();
    base.db.pragma(`user_version = ${currentVersion - 1}`);
    base.db.close();

    const left = createDb("left.db");
    insertNode(left.db, "alpha", { summary: "left" });
    left.db.close();

    const right = createDb("right.db");
    insertNode(right.db, "alpha", { summary: "right" });
    right.db.close();

    const outPath = dbPath("never-created.db");
    expect(() =>
      new MergeEngine().merge(left.filePath, right.filePath, outPath, { base: base.filePath })
    ).toThrow("Merge rejected: base must use the current source schema; nothing was published.");
    expect(fs.existsSync(outPath)).toBe(false);
  });

  it("14. CLI --base prints resolvedByBase count", async () => {
    const base = createDb("cli-base.db");
    insertNode(base.db, "alpha", { summary: "base" });
    base.db.close();

    const leftPath = copyDb(base.filePath, "cli-left.db");
    const rightPath = copyDb(base.filePath, "cli-right.db");
    const right = new KnowledgeDB(rightPath);
    right.updateNode("alpha", { summary: "remote" });
    right.close();

    const outPath = dbPath("cli-out.db");
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    try {
      await runMerge([leftPath, rightPath, "--into", outPath, "--base", base.filePath]);
    } finally {
      spy.mockRestore();
    }

    const combined = logs.join("\n");
    expect(combined).toContain("1 resolved by base");
    expect(combined).toContain("0 conflicts");
  });

  it("15. P1-1: unilateral remote updates to workflow tables and support_baselines resolve cleanly with --base", () => {
    const base = createDb("wf-base.db");
    insertNode(base.db, "dec", { kind: "decision", summary: "Decision v1" });
    insertNode(base.db, "sup", { kind: "feature", summary: "Support v1" });
    insertNode(base.db, "n2", { kind: "feature", summary: "Other node" });
    const edgeId = base.db.insertEdge({
      from_id: "dec",
      to_id: "sup",
      relation: "informed_by",
      description: "backs decision",
    });
    base.db.upsertSupportBaseline({
      decision_id: "dec",
      support_id: "sup",
      edge_key: String(edgeId),
      claim_digest: "claim-v1",
      status_digest: "status-v1",
      edge_digest: "edge-v1",
      format_version: 2,
      confirmed_at: "2026-01-01T00:00:00Z",
      confirmed_by: "agent",
      superseded_at: null,
      artifacts_digest: "art-v1",
      decision_claim_digest: "dec-v1",
    });
    base.db.execSqlRun("INSERT INTO slots (project, role, node_id, updated_at) VALUES ('p', 'handoff', 'sup', '2026-01-01')");
    base.db.execSqlRun("INSERT INTO trails (id, name, summary, stale, created_at, updated_at) VALUES ('t1', 'Trail', 'why', 0, '2026-01-01', '2026-01-01')");
    base.db.execSqlRun("INSERT INTO trail_members (trail_id, position, node_id, fingerprint) VALUES ('t1', 0, 'sup', 'fp-v1')");
    base.db.execSqlRun(
      "INSERT INTO node_artifacts (node_id, kind, ref, digest, prev_digest, size_bytes, checked_at, changed_at, checked_by, repo_path) VALUES ('sup', 'file', 'src/a.ts', 'sha-v1', NULL, 10, '2026-01-01', NULL, 'agent', '/repo')",
    );
    base.db.execSqlRun("CREATE TABLE IF NOT EXISTS aliases (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL, renamed_at TEXT NOT NULL DEFAULT (datetime('now')))");
    base.db.execSqlRun("CREATE TABLE IF NOT EXISTS digest_sources (digest_id TEXT PRIMARY KEY, sources TEXT NOT NULL, format_version INTEGER NOT NULL DEFAULT 1)");
    base.db.execSqlRun("INSERT INTO aliases (old_id, new_id, renamed_at) VALUES ('old-sup', 'sup', '2026-01-01')");
    base.db.execSqlRun("INSERT INTO digest_sources (digest_id, sources, format_version) VALUES ('dec', '[{\"node_id\":\"sup\"}]', 1)");
    base.db.close();

    const leftPath = copyDb(base.filePath, "wf-left.db");
    const rightPath = copyDb(base.filePath, "wf-right.db");

    // Remote (right) updates every workflow table and reconfirms support_baselines
    const right = new KnowledgeDB(rightPath);
    right.upsertSupportBaseline({
      decision_id: "dec",
      support_id: "sup",
      edge_key: String(edgeId),
      claim_digest: "claim-v2",
      status_digest: "status-v1",
      edge_digest: "edge-v1",
      format_version: 2,
      confirmed_at: "2026-02-01T00:00:00Z",
      confirmed_by: "agent",
      superseded_at: null,
      artifacts_digest: "art-v2",
      decision_claim_digest: "dec-v1",
    });
    right.execSqlRun("UPDATE slots SET node_id = 'n2', updated_at = '2026-02-01' WHERE project = 'p' AND role = 'handoff'");
    right.execSqlRun("UPDATE trails SET stale = 1, updated_at = '2026-02-01' WHERE id = 't1'");
    right.execSqlRun("UPDATE trail_members SET fingerprint = 'fp-v2' WHERE trail_id = 't1' AND position = 0");
    right.execSqlRun("UPDATE node_artifacts SET digest = 'sha-v2', checked_at = '2026-02-01' WHERE node_id = 'sup' AND kind = 'file' AND ref = 'src/a.ts'");
    right.execSqlRun("UPDATE aliases SET new_id = 'n2', renamed_at = '2026-02-01' WHERE old_id = 'old-sup'");
    right.execSqlRun("UPDATE digest_sources SET sources = '[{\"node_id\":\"n2\"}]' WHERE digest_id = 'dec'");
    right.close();

    const outPath = dbPath("wf-out.db");
    const res = new MergeEngine().merge(leftPath, rightPath, outPath, { base: base.filePath });
    expect(res.conceptConflicts).toBe(0);

    const out = new KnowledgeDB(outPath, { readonly: true });
    try {
      const slot = out.execSqlFirst("SELECT node_id FROM slots WHERE project = 'p' AND role = 'handoff'") as { node_id: string };
      expect(slot.node_id).toBe("n2");
      const trail = out.execSqlFirst("SELECT stale FROM trails WHERE id = 't1'") as { stale: number };
      expect(trail.stale).toBe(1);
      const member = out.execSqlFirst("SELECT fingerprint FROM trail_members WHERE trail_id = 't1' AND position = 0") as { fingerprint: string };
      expect(member.fingerprint).toBe("fp-v2");
      const art = out.execSqlFirst("SELECT digest FROM node_artifacts WHERE node_id = 'sup'") as { digest: string };
      expect(art.digest).toBe("sha-v2");
      const alias = out.execSqlFirst("SELECT new_id FROM aliases WHERE old_id = 'old-sup'") as { new_id: string };
      expect(alias.new_id).toBe("n2");
      const ds = out.execSqlFirst("SELECT sources FROM digest_sources WHERE digest_id = 'dec'") as { sources: string };
      expect(ds.sources).toBe('[{"node_id":"n2"}]');
      const bl = out.execSqlFirst("SELECT claim_digest, artifacts_digest FROM support_baselines WHERE decision_id = 'dec' AND support_id = 'sup'") as { claim_digest: string; artifacts_digest: string };
      expect(bl.claim_digest).toBe("claim-v2");
      expect(bl.artifacts_digest).toBe("art-v2");
    } finally {
      out.close();
    }
  });

  it("16. P3-4: when remote updates edge rationale and reconfirms, no stray dead: baseline row is left behind", () => {
    const base = createDb("p34-base.db");
    insertNode(base.db, "dec", { kind: "decision", summary: "Decision" });
    insertNode(base.db, "sup", { kind: "feature", summary: "Support" });
    base.db.insertEdge({ from_id: "dec", to_id: "sup", relation: "informed_by", description: "old rationale" });

    const t0 = provenanceTrace(base.db, { node_id: "dec" });
    const s0 = t0.supports![0];
    confirmSupports(base.db, {
      decision_id: "dec",
      expected_claim_digest: t0.current_digests!.claim,
      items: [{
        support_id: s0.support_id,
        expected_claim_digest: s0.claim_digest!,
        expected_status_digest: s0.status_digest!,
        expected_edge_digest: s0.edge_digest,
      }],
    });
    base.db.close();

    const leftPath = copyDb(base.filePath, "p34-left.db");
    const rightPath = copyDb(base.filePath, "p34-right.db");

    // Remote edits edge rationale AND reconfirms it
    const right = new KnowledgeDB(rightPath);
    right.execSqlRun("UPDATE edges SET description = ? WHERE from_id = 'dec' AND to_id = 'sup'", "new rationale");
    const t1 = provenanceTrace(right, { node_id: "dec" });
    const s1 = t1.supports![0];
    confirmSupports(right, {
      decision_id: "dec",
      expected_claim_digest: t1.current_digests!.claim,
      items: [{
        support_id: s1.support_id,
        expected_claim_digest: s1.claim_digest!,
        expected_status_digest: s1.status_digest!,
        expected_edge_digest: s1.edge_digest,
      }],
    });
    right.close();

    const outPath = dbPath("p34-out.db");
    new MergeEngine().merge(leftPath, rightPath, outPath, { base: base.filePath });

    const out = new KnowledgeDB(outPath);
    try {
      const deadRows = out.execSqlAll("SELECT edge_key FROM support_baselines WHERE edge_key LIKE 'dead:%'");
      expect(deadRows).toHaveLength(0);
      expect(provenanceTrace(out, { node_id: "dec" }).support_check?.state).toBe("unchanged");
    } finally {
      out.close();
    }
  });
});
