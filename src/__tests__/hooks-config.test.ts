import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_PROJECT_HOOKS_CONFIG,
  hooksConfigFileFor,
  parseHookTargets,
  readProjectHooksConfig,
  writeProjectHooksConfig,
} from "../hooks-config.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-hooks-cfg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup issues on Windows
    }
  }
});

describe("hooks-config", () => {
  it("returns all-false defaults when config file is absent or empty JSON (H1)", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, ".megamemory", "knowledge.db");

    const missing = readProjectHooksConfig(dbPath);
    expect(missing.exists).toBe(false);
    expect(missing.error).toBeUndefined();
    expect(missing.config).toEqual(DEFAULT_PROJECT_HOOKS_CONFIG);
    expect(missing.filePath).toBe(hooksConfigFileFor(dbPath));

    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(missing.filePath, "{}\n", "utf-8");

    const empty = readProjectHooksConfig(dbPath);
    expect(empty.exists).toBe(true);
    expect(empty.error).toBeUndefined();
    expect(empty.config).toEqual({
      save: false,
      merge: false,
      push: false,
      commitMsg: false,
    });
  });

  it("reads partial hooks config and fills omitted keys with false", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, ".megamemory", "knowledge.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(
      hooksConfigFileFor(dbPath),
      JSON.stringify({ hooks: { save: true, commit_msg: true } }),
      "utf-8"
    );

    const res = readProjectHooksConfig(dbPath);
    expect(res.exists).toBe(true);
    expect(res.error).toBeUndefined();
    expect(res.config).toEqual({
      save: true,
      merge: false,
      push: false,
      commitMsg: true,
    });
  });

  it("preserves sibling sections and unknown keys inside hooks when writing (H4)", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, ".megamemory", "knowledge.db");
    const configPath = hooksConfigFileFor(dbPath);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    const initial = {
      provenance: { require_support: true, auto_ground: false },
      dedupe: { threshold: 0.92 },
      expiry: { journal_days: 30 },
      custom_note: "keep-me",
      hooks: {
        save: false,
        custom_flag: "preserve-me",
      },
    };
    fs.writeFileSync(configPath, JSON.stringify(initial, null, 2) + "\n", "utf-8");

    const updated = writeProjectHooksConfig(dbPath, { save: true, push: true });
    expect(updated).toEqual({
      save: true,
      merge: false,
      push: true,
      commitMsg: false,
    });

    const raw = fs.readFileSync(configPath, "utf-8");
    expect(raw.endsWith("\n")).toBe(true);
    const onDisk = JSON.parse(raw) as Record<string, unknown>;
    expect(onDisk.provenance).toEqual(initial.provenance);
    expect(onDisk.dedupe).toEqual(initial.dedupe);
    expect(onDisk.expiry).toEqual(initial.expiry);
    expect(onDisk.custom_note).toBe("keep-me");
    expect(onDisk.hooks).toEqual({
      save: true,
      merge: false,
      push: true,
      commit_msg: false,
      custom_flag: "preserve-me",
    });
  });

  it("rejects invalid JSON and non-boolean hook flags in strict mode without overwriting", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, ".megamemory", "knowledge.db");
    const configPath = hooksConfigFileFor(dbPath);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    const brokenJson = "{ invalid json";
    fs.writeFileSync(configPath, brokenJson, "utf-8");

    expect(() => readProjectHooksConfig(dbPath, { strict: true })).toThrow(/megamemory\.config\.json/);
    expect(() => writeProjectHooksConfig(dbPath, { save: true })).toThrow(/megamemory\.config\.json/);
    expect(fs.readFileSync(configPath, "utf-8")).toBe(brokenJson);

    const softBroken = readProjectHooksConfig(dbPath, { strict: false });
    expect(softBroken.exists).toBe(true);
    expect(softBroken.error).toMatch(/JSON/);
    expect(softBroken.config).toEqual(DEFAULT_PROJECT_HOOKS_CONFIG);

    const wrongType = JSON.stringify({ hooks: { save: true, push: "yes" } });
    fs.writeFileSync(configPath, wrongType, "utf-8");

    expect(() => readProjectHooksConfig(dbPath, { strict: true })).toThrow(/hooks\.push/);
    expect(() => writeProjectHooksConfig(dbPath, { merge: true })).toThrow(/hooks\.push/);
    expect(fs.readFileSync(configPath, "utf-8")).toBe(wrongType);

    const softWrongType = readProjectHooksConfig(dbPath, { strict: false });
    expect(softWrongType.exists).toBe(true);
    expect(softWrongType.error).toMatch(/hooks\.push/);
    expect(softWrongType.config).toEqual({
      save: true,
      merge: false,
      push: false,
      commitMsg: false,
    });
  });

  it("does not create directory or file when createDir is false on missing .megamemory (H10)", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, ".megamemory", "knowledge.db");

    const res = writeProjectHooksConfig(dbPath, { commitMsg: true }, { createDir: false });
    expect(res).toEqual({
      save: false,
      merge: false,
      push: false,
      commitMsg: true,
    });
    expect(fs.existsSync(path.dirname(dbPath))).toBe(false);
    expect(fs.existsSync(hooksConfigFileFor(dbPath))).toBe(false);
  });

  it("parses hook targets across single values, comma lists, aliases, syncOnly and allowNone", () => {
    expect(parseHookTargets(["save"])).toEqual(["save"]);
    expect(parseHookTargets(["save,push"])).toEqual(["save", "push"]);
    expect(parseHookTargets(["save", "merge", "commit-msg"])).toEqual([
      "save",
      "merge",
      "commit-msg",
    ]);
    expect(parseHookTargets(["sync"])).toEqual(["save", "merge", "push"]);
    expect(parseHookTargets(["all"])).toEqual(["save", "merge", "push", "commit-msg"]);
    expect(parseHookTargets(["all"], { syncOnly: true })).toEqual(["save", "merge", "push"]);
    expect(parseHookTargets(["none"], { syncOnly: true, allowNone: true })).toEqual([]);

    expect(() => parseHookTargets([])).toThrow();
    expect(() => parseHookTargets([""])).toThrow();
    expect(() => parseHookTargets(["save,"])).toThrow();
    expect(() => parseHookTargets(["unknown"])).toThrow(/Неизвестная цель/);
    expect(() => parseHookTargets(["save,save"])).toThrow(/Дублирующая цель/);
    expect(() => parseHookTargets(["sync,save"])).toThrow(/Дублирующая цель/);
    expect(() => parseHookTargets(["commit-msg"], { syncOnly: true })).toThrow(/commit-msg/);
    expect(() => parseHookTargets(["none"])).toThrow(/none/);
    expect(() => parseHookTargets(["none,save"], { allowNone: true })).toThrow(/none/);
  });
});
