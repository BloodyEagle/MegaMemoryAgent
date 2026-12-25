import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  normalizeProjectKey,
  projectKeyFromEnv,
  projectKeyFromConfig,
  resolveProjectKey,
  writeProjectKeyConfig,
  prefixNodeId,
  stripProjectPrefix,
  projectOfNodeId,
  isCrossProjectEdge,
} from "../project-key.js";
import { cleanupDir } from "./helpers/cleanup.js";

let tmpDir: string | undefined;

afterEach(async () => {
  if (tmpDir) await cleanupDir(tmpDir);
  tmpDir = undefined;
});

function tmpDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-project-key-"));
  tmpDir = dir;
  return path.join(dir, "knowledge.db");
}

function configFilePath(): string {
  return path.join(tmpDir!, "megamemory.config.json");
}

describe("normalizeProjectKey", () => {
  it("validates and lowercases a slug", () => {
    expect(normalizeProjectKey("Kaeru", "env")).toBe("kaeru");
    expect(normalizeProjectKey("  mega-memory2 ", "env")).toBe("mega-memory2");
  });

  it("empty means «no project»", () => {
    expect(normalizeProjectKey("", "env")).toBeUndefined();
    expect(normalizeProjectKey("   ", "env")).toBeUndefined();
  });

  it("rejects invalid keys with a clear error, no silent clipping", () => {
    expect(() => normalizeProjectKey("foo/bar", "env")).toThrow(/недопустимый ключ проекта/);
    expect(() => normalizeProjectKey("kaeru:dev", "env")).toThrow(/недопустимый ключ проекта/);
    expect(() => normalizeProjectKey("kaeru_dev", "env")).toThrow(/недопустимый ключ проекта/);
    expect(() => normalizeProjectKey("a".repeat(33), "env")).toThrow(/недопустимый ключ проекта/);
    expect(() => normalizeProjectKey("привет", "env")).toThrow(/недопустимый ключ проекта/);
  });

  it("accepts a 32-char key at the boundary", () => {
    expect(normalizeProjectKey("a".repeat(32), "env")).toBe("a".repeat(32));
  });
});

describe("projectKeyFromEnv", () => {
  it("unset → undefined", () => {
    expect(projectKeyFromEnv({})).toBeUndefined();
  });

  it("set → normalized; invalid → error", () => {
    expect(projectKeyFromEnv({ MEGAMEMORY_PROJECT: "OmniRoute" })).toBe("omniroute");
    expect(() => projectKeyFromEnv({ MEGAMEMORY_PROJECT: "omni/route" })).toThrow(/MEGAMEMORY_PROJECT/);
  });

  it("empty env value → undefined (falls through to config/default)", () => {
    expect(projectKeyFromEnv({ MEGAMEMORY_PROJECT: "" })).toBeUndefined();
  });
});

describe("projectKeyFromConfig", () => {
  it("no config file → undefined", () => {
    expect(projectKeyFromConfig(tmpDbPath())).toBeUndefined();
  });

  it("project.key present → normalized value", () => {
    const dbPath = tmpDbPath();
    writeProjectKeyConfig(dbPath, "kaeru");
    expect(projectKeyFromConfig(dbPath)).toBe("kaeru");
  });

  it("section or key missing → undefined", () => {
    const dbPath = tmpDbPath();
    fs.writeFileSync(configFilePath(), JSON.stringify({ hooks: { save: true } }), "utf-8");
    expect(projectKeyFromConfig(dbPath)).toBeUndefined();
    fs.writeFileSync(configFilePath(), JSON.stringify({ project: {} }), "utf-8");
    expect(projectKeyFromConfig(dbPath)).toBeUndefined();
  });

  it("invalid JSON → explicit error; non-string key → explicit error", () => {
    const dbPath = tmpDbPath();
    fs.writeFileSync(configFilePath(), "{ broken", "utf-8");
    expect(() => projectKeyFromConfig(dbPath)).toThrow(/не читается как JSON/);
    fs.writeFileSync(configFilePath(), JSON.stringify({ project: { key: 42 } }), "utf-8");
    expect(() => projectKeyFromConfig(dbPath)).toThrow(/project.key/);
  });
});

describe("resolveProjectKey priority: env > config > default", () => {
  it("config wins over default", () => {
    const dbPath = tmpDbPath();
    writeProjectKeyConfig(dbPath, "from-config");
    expect(resolveProjectKey(dbPath, {})).toBe("from-config");
  });

  it("env wins over config", () => {
    const dbPath = tmpDbPath();
    writeProjectKeyConfig(dbPath, "from-config");
    expect(resolveProjectKey(dbPath, { MEGAMEMORY_PROJECT: "from-env" })).toBe("from-env");
  });

  it("no env, no config → «no project»", () => {
    expect(resolveProjectKey(tmpDbPath(), {})).toBe("");
  });

  it("invalid env value is refused even when config is fine", () => {
    const dbPath = tmpDbPath();
    writeProjectKeyConfig(dbPath, "from-config");
    expect(() => resolveProjectKey(dbPath, { MEGAMEMORY_PROJECT: "bad/key" })).toThrow(/недопустимый ключ/);
  });
});

describe("writeProjectKeyConfig", () => {
  it("preserves neighbor sections (hooks, expiry)", () => {
    const dbPath = tmpDbPath();
    fs.writeFileSync(
      configFilePath(),
      JSON.stringify({ hooks: { save: true }, expiry: { journal_days: 7 } }),
      "utf-8"
    );
    writeProjectKeyConfig(dbPath, "kaeru");
    const parsed = JSON.parse(fs.readFileSync(configFilePath(), "utf-8")) as {
      hooks?: { save?: boolean };
      expiry?: { journal_days?: number };
      project?: { key?: string };
    };
    expect(parsed.hooks?.save).toBe(true);
    expect(parsed.expiry?.journal_days).toBe(7);
    expect(parsed.project?.key).toBe("kaeru");
  });

  it("rewrites an existing project.key and refuses an invalid one", () => {
    const dbPath = tmpDbPath();
    writeProjectKeyConfig(dbPath, "old");
    writeProjectKeyConfig(dbPath, "new");
    expect(projectKeyFromConfig(dbPath)).toBe("new");
    expect(() => writeProjectKeyConfig(dbPath, "bad/key")).toThrow(/недопустимый ключ/);
  });
});

describe("node id namespace (план 46 S1)", () => {
  it("prefixNodeId: no key → no-op; key → prefixed; idempotent; foreign prefix kept", () => {
    expect(prefixNodeId("auth-module", "")).toBe("auth-module");
    expect(prefixNodeId("auth-module", "kaeru")).toBe("kaeru:auth-module");
    expect(prefixNodeId("kaeru:auth-module", "kaeru")).toBe("kaeru:auth-module");
    // Чужой namespace не перезаписывается — дайджест наследует префикс родителя.
    expect(prefixNodeId("megamemory:auth", "kaeru")).toBe("megamemory:auth");
    expect(prefixNodeId("auth/child", "kaeru")).toBe("kaeru:auth/child");
  });

  it("projectOfNodeId: prefixed → key; unprefixed → undefined", () => {
    expect(projectOfNodeId("kaeru:auth-module")).toBe("kaeru");
    expect(projectOfNodeId("auth-module")).toBeUndefined();
    expect(projectOfNodeId("kaeru:auth/child")).toBe("kaeru");
    expect(projectOfNodeId(":nokey")).toBeUndefined();
    expect(projectOfNodeId("kaeru:")).toBeUndefined();
  });

  it("stripProjectPrefix removes the namespace when present", () => {
    expect(stripProjectPrefix("kaeru:auth-module")).toBe("auth-module");
    expect(stripProjectPrefix("auth-module")).toBe("auth-module");
    expect(stripProjectPrefix("kaeru:auth/child")).toBe("auth/child");
  });

  it("isCrossProjectEdge: different namespaces (incl. «no project») are cross", () => {
    expect(isCrossProjectEdge("kaeru:x", "megamemory:y")).toBe(true);
    expect(isCrossProjectEdge("kaeru:x", "kaeru:y")).toBe(false);
    expect(isCrossProjectEdge("plain", "kaeru:x")).toBe(true);
    expect(isCrossProjectEdge("plain", "other")).toBe(false);
  });

  it("makeId never emits ':', so the prefix parse is unambiguous", async () => {
    const { makeId } = await import("../id-text.js");
    for (const name of ["a:b", "src/db.ts:120", "git:tag:v1", "a:b:c"]) {
      expect(makeId(name)).not.toContain(":");
    }
    expect(makeId("src/db.ts:120")).toBe("src-dbts120");
  });
});
