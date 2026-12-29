/**
 * План 48: `parent_id` в `update_concept` — репарентинг узла через MCP.
 *
 * U-кейсы — порт апстрима 0xK3vin/MegaMemory (PR #20), F/M/P/W/E — наши.
 * Авто-дайджест (F6/F7) живёт в обработчике `src/index.ts`, поэтому проверяется
 * на реальном MCP-подпроцессе, а не через `updateConcept` из tools.ts.
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KnowledgeDB } from "../db.js";
import { maybeAutoDigest } from "../digest.js";
import { renderAllMarkdown } from "../export.js";
import { ensureSchema } from "../migrate-schema.js";
import { MergeEngine } from "../merge.js";
import { trailGet, trailSave, updateConcept } from "../tools.js";
import { addNode, auditFixture, sqlState, type AuditFixture } from "./helpers/audit.js";

vi.mock("@huggingface/transformers", () => ({
  pipeline: vi.fn(() => { throw new Error("Audit tests must not load an inference model"); }),
}));

let fixture: AuditFixture;
beforeEach(() => {
  fixture = auditFixture();
  fixture.isolateHome();
  vi.stubEnv("MEGAMEMORY_PROVENANCE_REQUIRE_SUPPORT", "0");
  vi.stubEnv("MEGAMEMORY_REQUIRE_SUPPORT", "0");
  vi.stubEnv("MEGAMEMORY_PROVENANCE_AUTO_GROUND", "0");
  vi.stubEnv("MEGAMEMORY_AUTO_DIGEST", "0");
});
afterEach(async () => {
  try { await fixture.close(); } finally { vi.unstubAllEnvs(); }
});

function freshDb() {
  const db = fixture.db();
  ensureSchema(db);
  db.setMetaValue("embed_model", "audit-disabled-vector-space");
  return db;
}

function rootIds(db: KnowledgeDB): string[] {
  return db.getRootNodes().map((node) => node.id).sort();
}

function nodesById(db: KnowledgeDB): Map<string, Record<string, unknown>> {
  return new Map(db.getAllNodesRaw().map((node) => [node.id, { ...node }]));
}

describe("plan 48: update_concept parent_id", () => {
  it("U1: reparents a root concept under another concept", async () => {
    const db = freshDb();
    addNode(db, "root-a");
    addNode(db, "root-b");

    const result = await updateConcept(db, { id: "root-a", changes: { parent_id: "root-b" } });

    expect(db.getNode("root-a")!.parent_id).toBe("root-b");
    expect(db.getChildren("root-b").map((node) => node.id)).toContain("root-a");
    expect(rootIds(db)).not.toContain("root-a");
    expect(result.message).toContain('Reparented under "root-b".');
  });

  it("U2: sets parent_id to null to make the concept a root", async () => {
    const db = freshDb();
    addNode(db, "parent");
    addNode(db, "child", { parent_id: "parent" });
    expect(db.getNode("child")!.parent_id).toBe("parent");

    const result = await updateConcept(db, { id: "child", changes: { parent_id: null } });

    expect(db.getNode("child")!.parent_id).toBeNull();
    expect(rootIds(db)).toContain("child");
    expect(result.message).toContain("Reparented: now a root.");
  });

  it('U3: treats empty string parent_id as omitted and keeps the current parent', async () => {
    const db = freshDb();
    addNode(db, "parent");
    addNode(db, "child", { parent_id: "parent" });

    const result = await updateConcept(db, {
      id: "child",
      changes: { parent_id: "", summary: "Updated summary: the empty string must not detach the node." },
    });

    expect(db.getNode("child")!.summary).toContain("empty string must not detach");
    expect(db.getNode("child")!.parent_id).toBe("parent");
    expect(result.message).not.toContain("Reparented");
  });

  it("U4: rejects a non-existent parent without changing the node", async () => {
    const db = freshDb();
    addNode(db, "node-a");
    const before = sqlState(db);

    await expect(updateConcept(db, { id: "node-a", changes: { parent_id: "missing-parent" } }))
      .rejects.toThrow('Parent concept "missing-parent" does not exist.');

    expect(sqlState(db)).toEqual(before);
  });

  it("U5: rejects setting a concept as its own parent", async () => {
    const db = freshDb();
    addNode(db, "node-a");
    const before = sqlState(db);

    await expect(updateConcept(db, { id: "node-a", changes: { parent_id: "node-a" } }))
      .rejects.toThrow('Concept "node-a" cannot be its own parent.');

    expect(sqlState(db)).toEqual(before);
  });

  it("U6: rejects reparenting under a descendant (cycle)", async () => {
    const db = freshDb();
    addNode(db, "root");
    addNode(db, "child", { parent_id: "root" });
    addNode(db, "grandchild", { parent_id: "child" });
    const before = sqlState(db);

    await expect(updateConcept(db, { id: "root", changes: { parent_id: "grandchild" } }))
      .rejects.toThrow('Cannot set parent of "root" to "grandchild": it would create a cycle.');

    expect(sqlState(db)).toEqual(before);
  });

  it("U7: does not regenerate embedding when only parent_id changes", async () => {
    const db = freshDb();
    addNode(db, "node-a");
    addNode(db, "node-b");

    // Фикстура запрещает инференс: если бы update полез в модель, тест упал бы.
    await expect(updateConcept(db, { id: "node-a", changes: { parent_id: "node-b" } })).resolves.toBeTruthy();
    expect(db.getNode("node-a")!.parent_id).toBe("node-b");
  });

  it("U7b: regenerates embedding inputs when name changes together with parent_id", async () => {
    const db = freshDb();
    addNode(db, "node-a");
    addNode(db, "node-b");

    await expect(updateConcept(db, { id: "node-a", changes: { name: "node-a-renamed", parent_id: "node-b" } })).resolves.toBeTruthy();

    expect(db.getNode("node-a")!.name).toBe("node-a-renamed");
    expect(db.getNode("node-a")!.parent_id).toBe("node-b");
  });

  it("F1 [fork]: no-op reparent to the current parent still reports the move", async () => {
    const db = freshDb();
    addNode(db, "parent");
    addNode(db, "child", { parent_id: "parent" });
    const before = db.getNode("child")!;

    const result = await updateConcept(db, { id: "child", changes: { parent_id: "parent" } });

    expect(result.message).toContain('Reparented under "parent".');
    const after = db.getNode("child")!;
    expect({ ...after, updated_at: null }).toEqual({ ...before, updated_at: null });
  });

  it("F2 [fork]: a removed parent is rejected", async () => {
    const db = freshDb();
    addNode(db, "parent");
    addNode(db, "child");
    db.softDeleteNode("parent", "fixture cleanup");
    const before = sqlState(db);

    await expect(updateConcept(db, { id: "child", changes: { parent_id: "parent" } }))
      .rejects.toThrow('Parent concept "parent" does not exist.');

    expect(sqlState(db)).toEqual(before);
  });

  it("F3 [fork]: an existing cycle in the data does not hang the check", async () => {
    const db = freshDb();
    addNode(db, "a");
    addNode(db, "b");
    addNode(db, "c");
    // FK проверяет существование, а не ацикличность — цикл создаётся сырым SQL.
    db.execSqlRun("UPDATE nodes SET parent_id = 'b' WHERE id = 'a'");
    db.execSqlRun("UPDATE nodes SET parent_id = 'a' WHERE id = 'b'");
    const before = nodesById(db);

    const result = await updateConcept(db, { id: "c", changes: { parent_id: "a" } });
    expect(result.message).toContain('Reparented under "a".');

    const after = nodesById(db);
    for (const [id, row] of before) {
      const next = after.get(id)!;
      if (id === "c") {
        expect(next.parent_id).toBe("a");
        const { parent_id: _p, updated_at: _u, ...rest } = next;
        const { parent_id: _bp, updated_at: _bu, ...restBefore } = row;
        expect(rest).toEqual(restBefore);
      } else {
        const { updated_at: _u, ...rest } = next;
        const { updated_at: _bu, ...restBefore } = row;
        expect(rest).toEqual(restBefore);
      }
    }
  });

  it("F8 [fork]: a cycle through a removed intermediate node is rejected", async () => {
    const db = freshDb();
    addNode(db, "root-x");
    addNode(db, "mid-r", { parent_id: "root-x" });
    addNode(db, "child-c", { parent_id: "mid-r" });
    // removeConcept не проверяет детей — «удалённый узел с живым ребёнком»
    // достижим штатно. Обход должен идти по удалённым тоже (2.19.1): getNode
    // фильтрует removed_at и остановка на mid-r проскочила бы цикл.
    db.softDeleteNode("mid-r", "fixture cleanup");
    const before = sqlState(db);

    await expect(updateConcept(db, { id: "root-x", changes: { parent_id: "child-c" } }))
      .rejects.toThrow('Cannot set parent of "root-x" to "child-c": it would create a cycle.');

    expect(sqlState(db)).toEqual(before);
  });

  it.each(["refuted", "abandoned"] as const)(
    "F5 [fork]: a %s parent is accepted — this is a hierarchy pointer, not a support",
    async (status) => {
      const db = freshDb();
      addNode(db, "parent");
      addNode(db, "child");
      db.setEpistemicStatus("parent", status, "An external counterexample invalidates the parent claim", null);

      await updateConcept(db, { id: "child", changes: { parent_id: "parent" } });

      expect(db.getNode("child")!.parent_id).toBe("parent");
    },
  );

  it("F5b [fork]: an expired parent is accepted", async () => {
    const db = freshDb();
    addNode(db, "parent", { valid_until: "2020-01-01" });
    addNode(db, "child");

    await updateConcept(db, { id: "child", changes: { parent_id: "parent" } });

    expect(db.getNode("child")!.parent_id).toBe("parent");
  });

  it("M1 [fork]: reparent on one side + content edit on the other is a merge conflict", async () => {
    const left = freshDb();
    const right = freshDb();
    for (const db of [left, right]) {
      addNode(db, "root");
      addNode(db, "moved", { parent_id: "root" });
      addNode(db, "anchor");
    }
    await updateConcept(left, { id: "moved", changes: { parent_id: "anchor" } });
    await updateConcept(right, { id: "moved", changes: { summary: "Right-side wording change on the same node." } });

    const outputPath = fixture.file("merged.db");
    new MergeEngine().merge(left.dbPath, right.dbPath, outputPath);
    const merged = fixture.db("merged.db");

    expect(merged.pragma("foreign_key_check")).toEqual([]);
    const conflicts = merged.getConflictNodes();
    expect(conflicts.length).toBeGreaterThan(0);
    // Обе версии на месте — ни одна не потеряна молча.
    const versions = merged.getAllNodesRaw().filter((node) => node.name === "moved");
    expect(versions.length).toBeGreaterThanOrEqual(2);
  });

  it("P1 [fork]: reparent does not rot a trail (fingerprint excludes parent_id)", async () => {
    const db = freshDb();
    addNode(db, "member");
    addNode(db, "holder");
    const trail = trailSave(db, {
      name: "reparent-chain",
      summary: "Reasoning depends on the member's claim, not on where it sits in the tree.",
      node_ids: ["member"],
    });
    expect(trailGet(db, trail.id).state).toBe("fresh");

    await updateConcept(db, { id: "member", changes: { parent_id: "holder" } });

    expect(trailGet(db, trail.id).state).toBe("fresh");
  });

  it("W1 [fork]: project namespace — reparent under a prefixed parent keeps the node id", async () => {
    const db = fixture.track(new KnowledgeDB(fixture.file("kaeru.db"), { projectKey: "kaeru" }));
    ensureSchema(db);
    db.setMetaValue("embed_model", "audit-disabled-vector-space");
    addNode(db, "kaeru:mod");
    addNode(db, "kaeru:child");

    await updateConcept(db, { id: "kaeru:child", changes: { parent_id: "kaeru:mod" } });

    expect(db.getNode("kaeru:child")!.parent_id).toBe("kaeru:mod");
    expect(db.getNode("kaeru:child")!.id).toBe("kaeru:child");
  });

  it("W2 [fork]: getRootNodes no longer lists the moved node", async () => {
    const db = fixture.track(new KnowledgeDB(fixture.file("kaeru-roots.db"), { projectKey: "kaeru" }));
    ensureSchema(db);
    db.setMetaValue("embed_model", "audit-disabled-vector-space");
    addNode(db, "kaeru:mod");
    addNode(db, "kaeru:child");
    expect(db.getRootNodes().map((node) => node.id)).toContain("kaeru:child");

    await updateConcept(db, { id: "kaeru:child", changes: { parent_id: "kaeru:mod" } });

    expect(db.getRootNodes().map((node) => node.id)).not.toContain("kaeru:child");
  });

  it("E1 [fork]: export keeps the old id path while frontmatter names the new parent", async () => {
    const db = freshDb();
    addNode(db, "old");
    addNode(db, "old/slug", { parent_id: "old" });
    addNode(db, "new");

    await updateConcept(db, { id: "old/slug", changes: { parent_id: "new" } });

    const files = renderAllMarkdown(db);
    expect(db.getNode("old/slug")!.parent_id).toBe("new");
    expect(files.has("old/slug.md")).toBe(true);
    expect(files.get("old/slug.md")).toContain('parent: "new"');
  });
});

describe("plan 48: auto-digest of the new parent (MCP handler)", () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

  function mcpEnv(dbFile: string, extra: Record<string, string> = {}): Record<string, string> {
    const home = path.dirname(dbFile);
    return {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      NODE_OPTIONS: "",
      HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
      XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home,
      MEGAMEMORY_DB_PATH: dbFile,
      MEGAMEMORY_SEARCH: "fts",
      MEGAMEMORY_AUTO_MIGRATE: "0",
      HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1",
      ...extra,
    };
  }

  async function withMcpClient<T>(
    dbFile: string,
    extra: Record<string, string>,
    run: (client: Client) => Promise<T>,
  ): Promise<T> {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        "--import", pathToFileURL(path.join(projectRoot, "node_modules/tsx/dist/loader.mjs")).href,
        path.join(projectRoot, "src/index.ts"), "--db", dbFile,
      ],
      cwd: path.dirname(dbFile),
      env: mcpEnv(dbFile, extra),
      stderr: "pipe",
    });
    const client = new Client({ name: "plan48-auto-digest", version: "1" });
    try {
      await client.connect(transport, { timeout: 20_000 });
      return await run(client);
    } finally {
      await client.close();
    }
  }

  async function callUpdate(client: Client, id: string, parentId: string | null): Promise<string> {
    const result = await client.callTool(
      { name: "update_concept", arguments: { id, changes: { parent_id: parentId } } },
      undefined,
      { timeout: 10_000 },
    );
    const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    return (JSON.parse(text) as { message: string }).message;
  }

  it("F6 [fork]: auto-digest fires exactly like on create and is idempotent", async () => {
    const db = fixture.db("f6.db");
    ensureSchema(db);
    db.setMetaValue("embed_model", "audit-disabled-vector-space");
    addNode(db, "mod");
    addNode(db, "elsewhere");
    for (let index = 1; index <= 4; index += 1) addNode(db, `c${index}`, { parent_id: "mod" });
    addNode(db, "c5", { parent_id: "elsewhere" });
    await fixture.release(db);
    const file = fixture.file("f6.db");

    const messages: string[] = [];
    await withMcpClient(file, { MEGAMEMORY_AUTO_DIGEST: "1" }, async (client) => {
      messages.push(await callUpdate(client, "c5", "mod"));
      messages.push(await callUpdate(client, "c5", "mod"));
    });

    expect(messages[0]).toContain("Digest built:");
    expect(messages[1]).not.toContain("Digest built");
    const check = fixture.db("f6.db");
    expect(check.getChildren("mod").some((node) => node.kind === "digest")).toBe(true);
    expect(check.getNode("c5")!.parent_id).toBe("mod");
  });

  it("F7 [fork]: an auto-digest failure never fails the update", async () => {
    const db = fixture.db("f7.db");
    ensureSchema(db);
    db.setMetaValue("embed_model", "audit-disabled-vector-space");
    addNode(db, "mod");
    for (let index = 1; index <= 5; index += 1) addNode(db, `c${index}`, { parent_id: "mod" });

    // Узнаём будущий id дайджеста и занимаем его узлом другого вида: сборка
    // дайджеста упадёт на первичном ключе, а existingDigest его не увидит.
    vi.stubEnv("MEGAMEMORY_AUTO_DIGEST", "1");
    let digestId: string | null = null;
    try {
      digestId = (await maybeAutoDigest(db, "mod"))!.digestId;
    } finally {
      vi.stubEnv("MEGAMEMORY_AUTO_DIGEST", "0");
    }
    expect(digestId).toBeTruthy();
    db.execSqlRun("DELETE FROM nodes WHERE id = ?", digestId!);
    addNode(db, digestId!, { kind: "feature", parent_id: "mod" });
    await fixture.release(db);
    const file = fixture.file("f7.db");

    const message = await withMcpClient(file, { MEGAMEMORY_AUTO_DIGEST: "1" }, (client) =>
      callUpdate(client, "c5", "mod"));

    expect(message).not.toContain("Digest built");
    expect(message).toContain("Updated concept");
    const check = fixture.db("f7.db");
    expect(check.getNode("c5")!.parent_id).toBe("mod");
  });
});

