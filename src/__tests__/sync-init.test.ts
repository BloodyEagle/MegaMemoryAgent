import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KnowledgeDB } from "../db.js";
import { readProjectHooksConfig } from "../hooks-config.js";
import { runHooks } from "../hooks.js";
import { syncHookRun, syncPush } from "../sync.js";
import { runSync } from "../sync-cli.js";
import {
  applyProjectSyncHooks,
  inspectProjectHooks,
  inspectSyncHooks,
  resolveSyncEntryPoint,
  syncInit,
  syncUninstall,
} from "../sync-init.js";
import { cleanupDir } from "./helpers/cleanup.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "mm-sync-init-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[], allowFail = false): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Sync Init Test",
      GIT_AUTHOR_EMAIL: "syncinit@test.local",
      GIT_COMMITTER_NAME: "Sync Init Test",
      GIT_COMMITTER_EMAIL: "syncinit@test.local",
    },
  });
  if (res.error) throw res.error;
  if (!allowFail && res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr}`);
  }
  return { status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function initRepo(dir: string): void {
  git(dir, ["init"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "user.email", "test@local"]);
}

function insertNode(dbPath: string, id: string, summary: string): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new KnowledgeDB(dbPath);
  try {
    db.insertNode({
      id,
      name: id,
      kind: "feature",
      summary,
      why: "test",
      file_refs: null,
      parent_id: null,
      created_by_task: null,
      embedding: null,
    });
  } finally {
    db.close();
  }
}

function readNodeSummaries(dbPath: string): Map<string, string> {
  const db = new KnowledgeDB(dbPath, { readonly: true });
  try {
    const rows = db.execSqlAll("SELECT id, summary FROM nodes WHERE removed_at IS NULL") as Array<{
      id: string;
      summary: string;
    }>;
    return new Map(rows.map((r) => [r.id, r.summary]));
  } finally {
    db.close();
  }
}

function setupTwoClonesWithHooks(): { root: string; bare: string; cloneA: string; cloneB: string } {
  const root = makeTempDir("mm-sync-hooks-");
  const bare = path.join(root, "remote.git");
  const cloneA = path.join(root, "clone-a");
  const cloneB = path.join(root, "clone-b");
  git(root, ["init", "--bare", bare]);
  git(root, ["clone", bare, cloneA]);
  git(cloneA, ["config", "user.name", "A"]);
  git(cloneA, ["config", "user.email", "a@local"]);
  fs.writeFileSync(path.join(cloneA, "file.txt"), "v0\n");
  git(cloneA, ["add", "file.txt"]);
  git(cloneA, ["commit", "-m", "initial"]);
  git(cloneA, ["push", "-u", "origin", "HEAD"]);

  git(root, ["clone", bare, cloneB]);
  git(cloneB, ["config", "user.name", "B"]);
  git(cloneB, ["config", "user.email", "b@local"]);

  const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
  insertNode(dbA, "base", "from-base");
  syncInit({ repoPath: cloneA, hooks: ["merge"] });
  git(cloneA, ["add", ".gitignore", ".gitattributes", ".megamemory/shared.db"]);
  git(cloneA, ["commit", "-m", "enable sync"]);
  git(cloneA, ["push"]);

  git(cloneB, ["pull"]);
  syncInit({ repoPath: cloneB, hooks: ["merge"] });
  return { root, bare, cloneA, cloneB };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await cleanupDir(tempDirs.pop()!);
  }
});

describe("sync init & uninstall (Plan 44 S4b-S4d)", () => {
  it("1. hostile .gitignore (.megamemory/, *.db) -> verdicts pass and git status shows only shared.db", () => {
    const dir = makeTempDir("mm-sync-hostile-");
    initRepo(dir);
    fs.writeFileSync(path.join(dir, ".gitignore"), ".megamemory/\n*.db\n");
    const dbPath = path.join(dir, ".megamemory", "knowledge.db");
    insertNode(dbPath, "n1", "hello");

    const res = syncInit({ repoPath: dir });
    expect(res.snapshotAction).toBe("created");

    const st = git(dir, ["status", "--short", "-uall", ".megamemory"]).stdout.trim();
    expect(st).toBe("?? .megamemory/shared.db");
  });

  it("2. refuses when managed block is not at the end of .gitignore and rules override it", () => {
    const dir = makeTempDir("mm-sync-notend-");
    initRepo(dir);
    fs.writeFileSync(
      path.join(dir, ".gitignore"),
      "# >>> megamemory:sync (managed block — не править вручную)\n"
      + "# megamemory:origin=created\n"
      + "!.megamemory/\n.megamemory/*\n!.megamemory/shared.db\n"
      + "# <<< megamemory:sync\n"
      + "*.db\n",
    );

    expect(() => syncInit({ repoPath: dir })).toThrow(/в конец \.gitignore/);
  });

  it("3. git pull (merge) runs post-merge hook and applies shared.db into live DB", () => {
    const { cloneA, cloneB } = setupTwoClonesWithHooks();
    const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
    const dbB = path.join(cloneB, ".megamemory", "knowledge.db");
    insertNode(dbB, "local-b", "stays");

    // Diverge file.txt so git pull performs a real merge commit (triggering post-merge)
    fs.writeFileSync(path.join(cloneB, "b-only.txt"), "b\n");
    git(cloneB, ["add", "b-only.txt"]);
    git(cloneB, ["commit", "-m", "b local"]);

    insertNode(dbA, "from-merge", "arrived via post-merge");
    syncPush({ dbPath: dbA });
    git(cloneA, ["add", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "a node"]);
    git(cloneA, ["push"]);

    git(cloneB, ["pull", "--no-rebase"]);
    const mapB = readNodeSummaries(dbB);
    expect(mapB.get("from-merge")).toBe("arrived via post-merge");
    expect(mapB.get("local-b")).toBe("stays");
  });

  it("4. git pull --rebase (fast-forward) triggers hook and applies shared.db into live DB", () => {
    const { cloneA, cloneB } = setupTwoClonesWithHooks();
    const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
    const dbB = path.join(cloneB, ".megamemory", "knowledge.db");

    insertNode(dbA, "from-ff-rebase", "arrived via ff rebase");
    syncPush({ dbPath: dbA });
    git(cloneA, ["add", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "a ff"]);
    git(cloneA, ["push"]);

    git(cloneB, ["pull", "--rebase"]);
    const mapB = readNodeSummaries(dbB);
    expect(mapB.get("from-ff-rebase")).toBe("arrived via ff rebase");
  });

  it("5. git checkout of another branch runs post-checkout hook and applies shared.db into live DB", () => {
    const { cloneA, cloneB } = setupTwoClonesWithHooks();
    const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
    const dbB = path.join(cloneB, ".megamemory", "knowledge.db");

    git(cloneA, ["checkout", "-b", "feature-x"]);
    insertNode(dbA, "branch-node", "from feature-x");
    syncPush({ dbPath: dbA });
    git(cloneA, ["add", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "feature-x node"]);
    git(cloneA, ["push", "-u", "origin", "feature-x"]);

    git(cloneB, ["fetch", "origin", "feature-x"]);
    git(cloneB, ["checkout", "-b", "feature-x", "origin/feature-x"]);

    const mapB = readNodeSummaries(dbB);
    expect(mapB.get("branch-node")).toBe("from feature-x");
  });

  it("6. hook failure does not fail git pull (exits 0 and prints stderr warning)", () => {
    const { cloneA, cloneB } = setupTwoClonesWithHooks();

    // Corrupt shared.db on A so sync pull fails in B's hook
    fs.writeFileSync(path.join(cloneA, ".megamemory", "shared.db"), "not-a-sqlite-file");
    git(cloneA, ["add", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "corrupt shared"]);
    git(cloneA, ["push"]);

    const res = git(cloneB, ["pull"], true);
    expect(res.status).toBe(0);
    expect(res.stderr).toContain("megamemory: sync pull");
  });

  it("7. preserves POSIX LF foreign post-merge hook byte-for-byte; refuses BOM/CRLF/non-sh shebang", () => {
    const dir = makeTempDir("mm-sync-foreign-");
    initRepo(dir);
    const postMerge = path.join(dir, ".git", "hooks", "post-merge");
    const foreignBytes = Buffer.from("#!/bin/sh\necho foreign-hook\n", "utf8");
    fs.writeFileSync(postMerge, foreignBytes);

    syncInit({ repoPath: dir, hooks: ["merge"] });
    const afterInstall = fs.readFileSync(postMerge);
    expect(afterInstall.subarray(0, foreignBytes.length).equals(foreignBytes)).toBe(true);

    syncUninstall(dir);
    expect(fs.readFileSync(postMerge).equals(foreignBytes)).toBe(true);

    // Unsupported formats refused without modifying the file
    for (const bad of [
      "#!/usr/bin/python3\nprint('hi')\n",
      "#!/bin/sh\r\necho crlf\r\n",
      "\uFEFF#!/bin/sh\necho bom\n",
    ]) {
      const badDir = makeTempDir("mm-sync-bad-hook-");
      initRepo(badDir);
      const hookFile = path.join(badDir, ".git", "hooks", "post-merge");
      const raw = Buffer.from(bad, "utf8");
      fs.writeFileSync(hookFile, raw);
      expect(() => syncInit({ repoPath: badDir, hooks: ["merge"] })).toThrow(/POSIX sh/);
      expect(fs.readFileSync(hookFile).equals(raw)).toBe(true);
    }
  });

  it("8. honors custom core.hooksPath", () => {
    const dir = makeTempDir("mm-sync-hookspath-");
    initRepo(dir);
    git(dir, ["config", "core.hooksPath", ".githooks"]);

    const res = syncInit({ repoPath: dir, hooks: ["merge"] });
    expect(res.hooks["post-merge"]?.path).toContain(".githooks");
    expect(fs.existsSync(path.join(dir, ".githooks", "post-merge"))).toBe(true);
    expect(fs.existsSync(path.join(dir, ".githooks", "post-rewrite"))).toBe(true);
    expect(fs.existsSync(path.join(dir, ".githooks", "post-checkout"))).toBe(true);
  });

  it("9. hook works when entry path contains spaces and Cyrillic characters", () => {
    const { root, cloneA, cloneB } = setupTwoClonesWithHooks();
    const realEntry = resolveSyncEntryPoint();
    const specialDir = path.join(root, "папка с пробелами");
    fs.mkdirSync(specialDir, { recursive: true });
    const wrapperEntry = path.join(specialDir, "запуск sync.mjs");
    const entryUrl = `file:///${realEntry.replace(/\\/g, "/")}`;
    fs.writeFileSync(wrapperEntry, `await import(${JSON.stringify(entryUrl)});\n`, "utf8");

    // Reinstall hooks on B pointing at the Cyrillic + spaces entry point
    syncUninstall(cloneB);
    syncInit({ repoPath: cloneB, entryPoint: wrapperEntry, hooks: ["merge"] });

    const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
    const dbB = path.join(cloneB, ".megamemory", "knowledge.db");
    insertNode(dbA, "cyrillic-path-node", "pulled via cyrillic path");
    syncPush({ dbPath: dbA });
    git(cloneA, ["add", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "cyrillic test"]);
    git(cloneA, ["push"]);

    git(cloneB, ["pull"]);
    expect(readNodeSummaries(dbB).get("cyrillic-path-node")).toBe("pulled via cyrillic path");
  });

  it("10. refuses when resolved entry point does not exist when hooks are requested", () => {
    const dir = makeTempDir("mm-sync-noentry-");
    initRepo(dir);
    expect(() =>
      syncInit({ repoPath: dir, entryPoint: path.join(dir, "does-not-exist", "index.js"), hooks: ["merge"] }),
    ).toThrow(/entry point/);
  });

  it("11. uninstall restores original bytes of .gitignore/.gitattributes/hooks and keeps DB files intact", () => {
    const dir = makeTempDir("mm-sync-uninstall-");
    initRepo(dir);
    const giOrig = Buffer.from("node_modules/\r\ndist/\r\n", "utf8");
    const gaOrig = Buffer.from("*.png binary\n", "utf8");
    fs.writeFileSync(path.join(dir, ".gitignore"), giOrig);
    fs.writeFileSync(path.join(dir, ".gitattributes"), gaOrig);

    const dbPath = path.join(dir, ".megamemory", "knowledge.db");
    insertNode(dbPath, "keep-me", "safe");

    syncInit({ repoPath: dir, hooks: ["save", "merge", "push"] });
    expect(fs.existsSync(path.join(dir, ".megamemory", "shared.db"))).toBe(true);

    syncUninstall(dir);
    expect(fs.readFileSync(path.join(dir, ".gitignore")).equals(giOrig)).toBe(true);
    expect(fs.readFileSync(path.join(dir, ".gitattributes")).equals(gaOrig)).toBe(true);
    expect(fs.existsSync(path.join(dir, ".git", "hooks", "pre-commit"))).toBe(false);
    expect(fs.existsSync(path.join(dir, ".git", "hooks", "post-merge"))).toBe(false);
    expect(fs.existsSync(path.join(dir, ".git", "hooks", "post-rewrite"))).toBe(false);
    expect(fs.existsSync(path.join(dir, ".git", "hooks", "post-checkout"))).toBe(false);
    expect(fs.existsSync(path.join(dir, ".git", "hooks", "pre-push"))).toBe(false);
    expect(fs.existsSync(dbPath)).toBe(true);
    expect(fs.existsSync(path.join(dir, ".megamemory", "shared.db"))).toBe(true);
    expect(readNodeSummaries(dbPath).get("keep-me")).toBe("safe");
    expect(readProjectHooksConfig(dbPath).config).toEqual({
      save: false,
      merge: false,
      push: false,
      commitMsg: false,
    });
  });

  it("12. monorepo subproject: init from subdir prefixes blocks and bakes --db <rel>/.megamemory/knowledge.db; root git pull updates subproject DB without touching root DB", () => {
    const root = makeTempDir("mm-sync-mono-");
    const bare = path.join(root, "remote.git");
    const cloneA = path.join(root, "clone-a");
    const cloneB = path.join(root, "clone-b");
    git(root, ["init", "--bare", bare]);
    git(root, ["clone", bare, cloneA]);
    git(cloneA, ["config", "user.name", "A"]);
    git(cloneA, ["config", "user.email", "a@local"]);
    fs.mkdirSync(path.join(cloneA, "packages", "api"), { recursive: true });
    fs.writeFileSync(path.join(cloneA, "packages", "api", "index.ts"), "export {};\n");
    git(cloneA, ["add", "packages/api/index.ts"]);
    git(cloneA, ["commit", "-m", "init monorepo"]);
    git(cloneA, ["push", "-u", "origin", "HEAD"]);

    git(root, ["clone", bare, cloneB]);
    git(cloneB, ["config", "user.name", "B"]);
    git(cloneB, ["config", "user.email", "b@local"]);

    // Seed subproject DB on A and run syncInit targeting packages/api/.megamemory/knowledge.db
    const subDbA = path.join(cloneA, "packages", "api", ".megamemory", "knowledge.db");
    insertNode(subDbA, "api-node-1", "from api on A");
    const initA = syncInit({
      repoPath: path.join(cloneA, "packages", "api"),
      dbPath: subDbA,
      hooks: ["merge"],
    });
    expect(initA.relDir).toBe("packages/api/.megamemory");
    expect(initA.relDbPath).toBe("packages/api/.megamemory/knowledge.db");

    const giText = fs.readFileSync(path.join(cloneA, ".gitignore"), "utf8");
    expect(giText).toContain("!packages/api/.megamemory/");
    expect(giText).toContain("packages/api/.megamemory/*");
    expect(giText).toContain("!packages/api/.megamemory/shared.db");
    const gaText = fs.readFileSync(path.join(cloneA, ".gitattributes"), "utf8");
    expect(gaText).toContain("packages/api/.megamemory/shared.db binary");
    const hookText = fs.readFileSync(path.join(cloneA, ".git", "hooks", "post-merge"), "utf8");
    expect(hookText).toContain('--db "packages/api/.megamemory/knowledge.db"');

    git(cloneA, ["add", ".gitignore", ".gitattributes", "packages/api/.megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "enable subproject sync"]);
    git(cloneA, ["push"]);

    // B clones, has an unrelated root DB, sets up sync for packages/api
    git(cloneB, ["pull"]);
    const rootDbB = path.join(cloneB, ".megamemory", "knowledge.db");
    insertNode(rootDbB, "root-only", "must stay untouched");
    const subDbB = path.join(cloneB, "packages", "api", ".megamemory", "knowledge.db");
    syncInit({
      repoPath: path.join(cloneB, "packages", "api"),
      dbPath: subDbB,
      hooks: ["merge"],
    });

    // A pushes a second node to subproject
    insertNode(subDbA, "api-node-2", "second api node");
    syncPush({ dbPath: subDbA });
    git(cloneA, ["add", "packages/api/.megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "api node 2"]);
    git(cloneA, ["push"]);

    // B runs git pull from the repo ROOT -> hook must update subDbB, NOT rootDbB
    git(cloneB, ["pull"]);
    const subMapB = readNodeSummaries(subDbB);
    expect(subMapB.get("api-node-1")).toBe("from api on A");
    expect(subMapB.get("api-node-2")).toBe("second api node");

    const rootMapB = readNodeSummaries(rootDbB);
    expect(rootMapB.get("root-only")).toBe("must stay untouched");
    expect(rootMapB.has("api-node-1")).toBe(false);
    expect(rootMapB.has("api-node-2")).toBe(false);
  });

  it("13. refuses when DB directory is outside the repository working tree without modifying anything", () => {
    const repoDir = makeTempDir("mm-sync-out-repo-");
    const externalDir = makeTempDir("mm-sync-out-db-");
    initRepo(repoDir);
    const outsideDb = path.join(externalDir, ".megamemory", "knowledge.db");
    insertNode(outsideDb, "ext", "outside");

    expect(() => syncInit({ repoPath: repoDir, dbPath: outsideDb })).toThrow(/вне рабочего дерева/);
    expect(fs.existsSync(path.join(repoDir, ".gitignore"))).toBe(false);
    expect(fs.existsSync(path.join(repoDir, ".gitattributes"))).toBe(false);
    expect(fs.existsSync(path.join(repoDir, ".git", "hooks", "post-merge"))).toBe(false);
  });

  it("14. refuses when a hook file is tracked by git (e.g. .husky + core.hooksPath) without modifying anything", () => {
    const dir = makeTempDir("mm-sync-husky-");
    initRepo(dir);
    const huskyDir = path.join(dir, ".husky");
    fs.mkdirSync(huskyDir, { recursive: true });
    const postMergePath = path.join(huskyDir, "post-merge");
    const origHook = Buffer.from("#!/bin/sh\necho husky\n", "utf8");
    fs.writeFileSync(postMergePath, origHook);
    git(dir, ["add", ".husky/post-merge"]);
    git(dir, ["commit", "-m", "add husky hook"]);
    git(dir, ["config", "core.hooksPath", ".husky"]);

    expect(() => syncInit({ repoPath: dir, hooks: ["merge"] })).toThrow(/отслеживается git/);
    expect(fs.readFileSync(postMergePath).equals(origHook)).toBe(true);
    expect(fs.existsSync(path.join(dir, ".gitignore"))).toBe(false);
  });

  it("15. deleted baked entry after init -> git pull exits 0 with hint and inspectSyncHooks reports missingEntry", () => {
    const { root, cloneA, cloneB } = setupTwoClonesWithHooks();
    const realEntry = resolveSyncEntryPoint();
    const ephemeralEntry = path.join(root, "ephemeral-entry.mjs");
    const entryUrl = `file:///${realEntry.replace(/\\/g, "/")}`;
    fs.writeFileSync(ephemeralEntry, `await import(${JSON.stringify(entryUrl)});\n`, "utf8");

    syncInit({ repoPath: cloneB, entryPoint: ephemeralEntry });
    // Remove the baked entry point (simulating npx cache cleanup / nvm switch)
    fs.unlinkSync(ephemeralEntry);

    const inspection = inspectSyncHooks(cloneB);
    expect(inspection.hooks["post-merge"]?.installed).toBe(true);
    expect(inspection.hooks["post-merge"]?.missingEntry).toBe(true);

    const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
    insertNode(dbA, "after-delete", "new node");
    syncPush({ dbPath: dbA });
    git(cloneA, ["add", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "trigger pull"]);
    git(cloneA, ["push"]);

    const pullRes = git(cloneB, ["pull"], true);
    expect(pullRes.status).toBe(0);
    expect(pullRes.stderr).toContain("устарели запечённые пути");
  });

  it("16. repeat sync init with --hooks upgrades legacy hook block and updates changed entry path; manual edits still fail; .gitignore rolls back on check-ignore failure", () => {
    const dir = makeTempDir("mm-sync-upgrade-");
    initRepo(dir);
    const postMergePath = path.join(dir, ".git", "hooks", "post-merge");
    const legacyHook =
      "#!/bin/sh\n"
      + "# >>> megamemory:sync (managed block — не править вручную)\n"
      + "# megamemory:origin=created\n"
      + '"/old/node" "/old/dist/index.js" sync pull --quiet < /dev/null || echo "megamemory: sync pull не удался — выполни megamemory sync pull" >&2\n'
      + "# <<< megamemory:sync\n";
    fs.writeFileSync(postMergePath, legacyHook, "utf8");

    const beforeInspect = inspectSyncHooks(dir);
    expect(beforeInspect.hooks["post-merge"]?.installed).toBe(true);
    expect(beforeInspect.hooks["post-merge"]?.outdated).toBe(true);
    expect(beforeInspect.groups.merge.legacyBlock).toBe(true);
    expect(beforeInspect.groups.merge.mismatch).toBe("block_without_config");

    const initRes = syncInit({ repoPath: dir, hooks: ["merge"] });
    expect(initRes.hooks["post-merge"]?.status).toBe("updated");
    const upgradedText = fs.readFileSync(postMergePath, "utf8");
    expect(upgradedText).toContain("# >>> megamemory:hook:merge:.megamemory");
    expect(upgradedText).not.toContain("# >>> megamemory:sync");
    expect(upgradedText).toContain('if [ -x "');
    expect(upgradedText).toContain('sync hook-run merge --db ".megamemory/knowledge.db"');

    // Manual tampering inside the managed block must still be refused
    fs.writeFileSync(postMergePath, upgradedText.replace("sync hook-run merge", "sync hacked"), "utf8");
    expect(() => syncInit({ repoPath: dir, hooks: ["merge"] })).toThrow(/managed block/);

    // P2-5: BOM in .gitattributes refuses before modifying .gitignore
    const bomDir = makeTempDir("mm-sync-p25-");
    initRepo(bomDir);
    const bomAttrs = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("*.bin binary\n")]);
    fs.writeFileSync(path.join(bomDir, ".gitattributes"), bomAttrs);
    expect(() => syncInit({ repoPath: bomDir })).toThrow(/BOM/);
    expect(fs.existsSync(path.join(bomDir, ".gitignore"))).toBe(false);
    expect(fs.readFileSync(path.join(bomDir, ".gitattributes")).equals(bomAttrs)).toBe(true);
  });
});

describe("Per-project git hooks (Plan 45 H1-H11)", () => {
  it("H1: default-off — syncInit without --hooks creates .gitignore/.gitattributes/shared.db and installs NO git hooks", () => {
    const root = makeTempDir("mm-p45-default-off-");
    const bare = path.join(root, "remote.git");
    const cloneA = path.join(root, "clone-a");
    git(root, ["init", "--bare", bare]);
    git(root, ["clone", bare, cloneA]);
    git(cloneA, ["config", "user.name", "A"]);
    git(cloneA, ["config", "user.email", "a@local"]);

    const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
    insertNode(dbA, "n1", "initial");

    const res = syncInit({ repoPath: cloneA });
    expect(res.snapshotAction).toBe("created");
    expect(res.enabledGroups).toEqual([]);
    expect(Object.keys(res.hooks)).toEqual([]);

    for (const h of ["pre-commit", "post-merge", "post-rewrite", "post-checkout", "pre-push", "commit-msg"]) {
      expect(fs.existsSync(path.join(cloneA, ".git", "hooks", h))).toBe(false);
    }
    expect(readProjectHooksConfig(dbA).config).toEqual({
      save: false,
      merge: false,
      push: false,
      commitMsg: false,
    });

    // Commit and push succeed without triggering any hook
    fs.writeFileSync(path.join(cloneA, "readme.txt"), "hello\n");
    git(cloneA, ["add", ".gitignore", ".gitattributes", ".megamemory/shared.db", "readme.txt"]);
    git(cloneA, ["commit", "-m", "initial commit"]);
    // Add unpublished node in live DB: git push still passes because push hook is off by default
    insertNode(dbA, "unpublished", "stays local");
    git(cloneA, ["push", "-u", "origin", "HEAD"]);
  });

  it("H5: save (pre-commit) auto-snapshots & stages shared.db, skips when up-to-date, works under live WAL connection, rejects when shared != base, and stops after disable", async () => {
    const root = makeTempDir("mm-p45-save-");
    const bare = path.join(root, "remote.git");
    const cloneA = path.join(root, "clone-a");
    const cloneB = path.join(root, "clone-b");
    git(root, ["init", "--bare", bare]);
    git(root, ["clone", bare, cloneA]);
    git(cloneA, ["config", "user.name", "A"]);
    git(cloneA, ["config", "user.email", "a@local"]);
    fs.writeFileSync(path.join(cloneA, "app.txt"), "v0\n");
    git(cloneA, ["add", "app.txt"]);
    git(cloneA, ["commit", "-m", "init"]);
    git(cloneA, ["push", "-u", "origin", "HEAD"]);
    git(root, ["clone", bare, cloneB]);
    git(cloneB, ["config", "user.name", "B"]);
    git(cloneB, ["config", "user.email", "b@local"]);

    const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
    insertNode(dbA, "seed", "seed-v1");
    syncInit({ repoPath: cloneA });
    git(cloneA, ["add", ".gitignore", ".gitattributes", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "sync init"]);
    git(cloneA, ["push"]);

    runHooks(["enable", "save", "--repo", cloneA]);
    expect(readProjectHooksConfig(dbA).config.save).toBe(true);

    // 1) Add a node to live DB and commit a code file -> pre-commit auto-updates & stages shared.db
    insertNode(dbA, "auto-saved", "from pre-commit");
    fs.writeFileSync(path.join(cloneA, "app.txt"), "v1\n");
    git(cloneA, ["add", "app.txt"]);
    git(cloneA, ["commit", "-m", "feat: code + auto shared.db"]);
    const stat1 = git(cloneA, ["show", "--stat", "--format=", "HEAD"]).stdout;
    expect(stat1).toContain(".megamemory/shared.db");
    expect(stat1).toContain("app.txt");

    // 2) Second commit with no DB changes -> shared.db is NOT modified or included
    const sharedMtimeBefore = fs.statSync(path.join(cloneA, ".megamemory", "shared.db")).mtimeMs;
    fs.writeFileSync(path.join(cloneA, "app.txt"), "v2\n");
    git(cloneA, ["add", "app.txt"]);
    git(cloneA, ["commit", "-m", "chore: code only"]);
    const stat2 = git(cloneA, ["show", "--stat", "--format=", "HEAD"]).stdout;
    expect(stat2).not.toContain(".megamemory/shared.db");
    expect(fs.statSync(path.join(cloneA, ".megamemory", "shared.db")).mtimeMs).toBe(sharedMtimeBefore);

    // 3) Live DB held open by a second RW KnowledgeDB connection (simulating running MCP on Windows)
    const mcpConn = new KnowledgeDB(dbA);
    try {
      mcpConn.insertNode({
        id: "while-mcp-open",
        name: "while-mcp-open",
        kind: "feature",
        summary: "committed while MCP holds WAL",
        why: "test",
        file_refs: null,
        parent_id: null,
        created_by_task: null,
        embedding: null,
      });
      fs.writeFileSync(path.join(cloneA, "app.txt"), "v3\n");
      git(cloneA, ["add", "app.txt"]);
      git(cloneA, ["commit", "-m", "feat: commit while MCP open"]);
      const stat3 = git(cloneA, ["show", "--stat", "--format=", "HEAD"]).stdout;
      expect(stat3).toContain(".megamemory/shared.db");
    } finally {
      mcpConn.close();
    }
    git(cloneA, ["push"]);

    // 4) Divergent shared.db (unpulled remote change: shared != base) -> pre-commit refuses (exit 1), --no-verify passes
    git(cloneB, ["pull"]);
    const dbB = path.join(cloneB, ".megamemory", "knowledge.db");
    insertNode(dbB, "remote-only", "from B");
    syncPush({ dbPath: dbB, forceBypassDivergence: true });
    git(cloneB, ["add", ".megamemory/shared.db"]);
    git(cloneB, ["commit", "-m", "B updates shared.db"]);
    git(cloneB, ["push"]);

    // Pull on A without merge hook enabled -> shared.db changes on disk, base.db still old -> shared != base
    git(cloneA, ["pull"]);
    fs.writeFileSync(path.join(cloneA, "app.txt"), "v4\n");
    git(cloneA, ["add", "app.txt"]);
    const blocked = git(cloneA, ["commit", "-m", "should fail due to unpulled shared"], true);
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain("sync pull");

    const bypassed = git(cloneA, ["commit", "--no-verify", "-m", "explicit bypass"], true);
    expect(bypassed.status).toBe(0);

    // 5) Disable save -> block removed, config false, hook-run save is no-op, next commit doesn't touch shared.db
    runHooks(["disable", "save", "--repo", cloneA]);
    expect(fs.existsSync(path.join(cloneA, ".git", "hooks", "pre-commit"))).toBe(false);
    expect(readProjectHooksConfig(dbA).config.save).toBe(false);
    expect((await syncHookRun({ group: "save", dbPath: dbA, repoPath: cloneA })).action).toBe("disabled");

    insertNode(dbA, "after-disable", "not auto saved");
    fs.writeFileSync(path.join(cloneA, "app.txt"), "v5\n");
    git(cloneA, ["add", "app.txt"]);
    git(cloneA, ["commit", "-m", "after disable"]);
    const stat5 = git(cloneA, ["show", "--stat", "--format=", "HEAD"]).stdout;
    expect(stat5).not.toContain(".megamemory/shared.db");
  });

  it("H6: merge enable/disable on clone B controls automatic pull into live DB", () => {
    const root = makeTempDir("mm-p45-merge-");
    const bare = path.join(root, "remote.git");
    const cloneA = path.join(root, "clone-a");
    const cloneB = path.join(root, "clone-b");
    git(root, ["init", "--bare", bare]);
    git(root, ["clone", bare, cloneA]);
    git(cloneA, ["config", "user.name", "A"]);
    git(cloneA, ["config", "user.email", "a@local"]);
    fs.writeFileSync(path.join(cloneA, "f.txt"), "v0\n");
    git(cloneA, ["add", "f.txt"]);
    git(cloneA, ["commit", "-m", "init"]);
    git(cloneA, ["push", "-u", "origin", "HEAD"]);
    git(root, ["clone", bare, cloneB]);
    git(cloneB, ["config", "user.name", "B"]);
    git(cloneB, ["config", "user.email", "b@local"]);

    const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
    const dbB = path.join(cloneB, ".megamemory", "knowledge.db");
    insertNode(dbA, "n0", "seed");
    syncInit({ repoPath: cloneA });
    git(cloneA, ["add", ".gitignore", ".gitattributes", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "sync init"]);
    git(cloneA, ["push"]);

    git(cloneB, ["pull"]);
    syncInit({ repoPath: cloneB });
    runHooks(["enable", "merge", "--repo", cloneB]);

    // A pushes n1 -> B's git pull automatically merges n1 into live dbB
    insertNode(dbA, "n1", "merged-auto");
    syncPush({ dbPath: dbA });
    git(cloneA, ["add", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "n1"]);
    git(cloneA, ["push"]);

    git(cloneB, ["pull"]);
    expect(readNodeSummaries(dbB).get("n1")).toBe("merged-auto");

    // Disable merge on B -> A pushes n2 -> B's git pull updates shared.db on disk, NOT live dbB
    runHooks(["disable", "merge", "--repo", cloneB]);
    expect(readProjectHooksConfig(dbB).config.merge).toBe(false);
    insertNode(dbA, "n2", "must-not-auto-merge");
    syncPush({ dbPath: dbA });
    git(cloneA, ["add", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "n2"]);
    git(cloneA, ["push"]);

    git(cloneB, ["pull"]);
    expect(readNodeSummaries(dbB).has("n2")).toBe(false);
  });

  it("H7: push (pre-push) blocks unpublished live DB and uncommitted shared.db, passes when clean or --no-verify or disabled, and does not consume stdin", () => {
    const root = makeTempDir("mm-p45-push-");
    const bare = path.join(root, "remote.git");
    const cloneA = path.join(root, "clone-a");
    git(root, ["init", "--bare", bare]);
    git(root, ["clone", bare, cloneA]);
    git(cloneA, ["config", "user.name", "A"]);
    git(cloneA, ["config", "user.email", "a@local"]);
    fs.writeFileSync(path.join(cloneA, "code.txt"), "v0\n");
    git(cloneA, ["add", "code.txt"]);
    git(cloneA, ["commit", "-m", "init"]);
    git(cloneA, ["push", "-u", "origin", "HEAD"]);

    const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
    insertNode(dbA, "seed", "v0");
    syncInit({ repoPath: cloneA });
    git(cloneA, ["add", ".gitignore", ".gitattributes", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "sync init"]);
    git(cloneA, ["push"]);

    runHooks(["enable", "push", "--repo", cloneA]);
    expect(readProjectHooksConfig(dbA).config.push).toBe(true);

    // 1) Add node to live DB without sync push -> git push is blocked (exit 1) and history/files unchanged
    insertNode(dbA, "unpublished", "not pushed to shared");
    fs.writeFileSync(path.join(cloneA, "code.txt"), "v1\n");
    git(cloneA, ["add", "code.txt"]);
    git(cloneA, ["commit", "-m", "code v1"]);
    const headBefore = git(cloneA, ["rev-parse", "HEAD"]).stdout.trim();

    const blockedLive = git(cloneA, ["push"], true);
    expect(blockedLive.status).toBe(1);
    expect(blockedLive.stderr).toContain("megamemory sync push");
    expect(git(cloneA, ["rev-parse", "HEAD"]).stdout.trim()).toBe(headBefore);

    // 2) Run sync push, forget to commit shared.db -> git push is still blocked (exit 1)
    syncPush({ dbPath: dbA });
    const blockedDirty = git(cloneA, ["push"], true);
    expect(blockedDirty.status).toBe(1);
    expect(blockedDirty.stderr).toContain("не закоммичен");

    // 3) Commit shared.db -> git push succeeds (exit 0)
    // Also verify pre-push does NOT consume stdin for a subsequent hook command appended after our block
    const prePushPath = path.join(cloneA, ".git", "hooks", "pre-push");
    const stdinMarkerFile = path.join(root, "pre-push-stdin.txt");
    fs.appendFileSync(
      prePushPath,
      `cat > "${stdinMarkerFile.replace(/\\/g, "/")}"\n`,
      "utf8",
    );
    git(cloneA, ["add", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "commit shared.db"]);
    const okPush = git(cloneA, ["push"], true);
    expect(okPush.status, okPush.stderr).toBe(0);
    expect(fs.readFileSync(stdinMarkerFile, "utf8").trim().length).toBeGreaterThan(0);

    // 4) --no-verify bypasses gate even with unpublished live DB
    insertNode(dbA, "bypass-node", "bypassed");
    fs.writeFileSync(path.join(cloneA, "code.txt"), "v2\n");
    git(cloneA, ["add", "code.txt"]);
    git(cloneA, ["commit", "-m", "code v2"]);
    expect(git(cloneA, ["push", "--no-verify"], true).status).toBe(0);

    // 5) Disable push -> git push passes even with unpublished live DB
    runHooks(["disable", "push", "--repo", cloneA]);
    expect(readProjectHooksConfig(dbA).config.push).toBe(false);
    fs.writeFileSync(path.join(cloneA, "code.txt"), "v3\n");
    git(cloneA, ["add", "code.txt"]);
    git(cloneA, ["commit", "-m", "code v3"]);
    expect(git(cloneA, ["push"], true).status).toBe(0);
  });

  it("H2: monorepo with two subprojects (packages/a and packages/b) has independent hooks and .gitignore blocks", () => {
    const root = makeTempDir("mm-p45-mono-");
    initRepo(root);
    const dbA = path.join(root, "packages", "a", ".megamemory", "knowledge.db");
    const dbB = path.join(root, "packages", "b", ".megamemory", "knowledge.db");
    insertNode(dbA, "a1", "a initial");
    insertNode(dbB, "b1", "b initial");

    syncInit({ repoPath: root, dbPath: dbA, hooks: ["save", "push"] });
    syncInit({ repoPath: root, dbPath: dbB, hooks: ["merge"] });

    // Both scoped blocks coexist in .gitignore and .gitattributes
    const gi = fs.readFileSync(path.join(root, ".gitignore"), "utf8");
    expect(gi).toContain("# >>> megamemory:sync:packages/a/.megamemory");
    expect(gi).toContain("# >>> megamemory:sync:packages/b/.megamemory");
    const preCommit = fs.readFileSync(path.join(root, ".git", "hooks", "pre-commit"), "utf8");
    expect(preCommit).toContain("# >>> megamemory:hook:save:packages/a/.megamemory");
    expect(preCommit).not.toContain("packages/b");
    const postMerge = fs.readFileSync(path.join(root, ".git", "hooks", "post-merge"), "utf8");
    expect(postMerge).toContain("# >>> megamemory:hook:merge:packages/b/.megamemory");
    expect(postMerge).not.toContain("packages/a");

    git(root, ["add", ".gitignore", ".gitattributes", "packages/a/.megamemory/shared.db", "packages/b/.megamemory/shared.db"]);
    git(root, ["commit", "-m", "initial monorepo sync"]);

    // Modify BOTH subproject live DBs; commit a code file -> ONLY packages/a/shared.db is auto-saved & staged
    insertNode(dbA, "a2", "a auto saved");
    insertNode(dbB, "b2", "b must stay untouched");
    fs.writeFileSync(path.join(root, "touch.txt"), "x\n");
    git(root, ["add", "touch.txt"]);
    git(root, ["commit", "-m", "only a saves"]);
    const stat = git(root, ["show", "--stat", "--format=", "HEAD"]).stdout;
    expect(stat).toContain("packages/a/.megamemory/shared.db");
    expect(stat).not.toContain("packages/b/.megamemory/shared.db");

    // Disable save in packages/a -> packages/b merge remains intact
    runHooks(["disable", "save", "--repo", root, "--db", dbA]);
    expect(readProjectHooksConfig(dbA).config).toEqual({ save: false, merge: false, push: true, commitMsg: false });
    expect(readProjectHooksConfig(dbB).config).toEqual({ save: false, merge: true, push: false, commitMsg: false });
    expect(fs.existsSync(path.join(root, ".git", "hooks", "post-merge"))).toBe(true);
    expect(fs.existsSync(path.join(root, ".git", "hooks", "pre-commit"))).toBe(false);
    expect(fs.existsSync(path.join(root, ".git", "hooks", "pre-push"))).toBe(true);

    // Uninstall only packages/a -> packages/b blocks in .gitignore/.gitattributes and post-merge remain intact
    syncUninstall(root, dbA);
    const giAfter = fs.readFileSync(path.join(root, ".gitignore"), "utf8");
    expect(giAfter).not.toContain("packages/a/.megamemory");
    expect(giAfter).toContain("# >>> megamemory:sync:packages/b/.megamemory");
    expect(fs.existsSync(path.join(root, ".git", "hooks", "post-merge"))).toBe(true);
    expect(fs.existsSync(path.join(root, ".git", "hooks", "pre-push"))).toBe(false);
  });

  it("H8: hooks enable save before sync init fails cleanly without creating files; .husky tracked pre-commit/pre-push refused before any write", () => {
    const dir = makeTempDir("mm-p45-no-init-");
    initRepo(dir);
    expect(() => runHooks(["enable", "save", "--repo", dir])).toThrow(/megamemory sync init/);
    expect(fs.existsSync(path.join(dir, ".megamemory"))).toBe(false);
    expect(fs.existsSync(path.join(dir, ".git", "hooks", "pre-commit"))).toBe(false);

    // Husky tracked pre-commit and pre-push
    for (const trackedHook of ["pre-commit", "pre-push"] as const) {
      const hDir = makeTempDir(`mm-p45-husky-${trackedHook}-`);
      initRepo(hDir);
      const huskyDir = path.join(hDir, ".husky");
      fs.mkdirSync(huskyDir, { recursive: true });
      const hookFile = path.join(huskyDir, trackedHook);
      const orig = Buffer.from("#!/bin/sh\necho husky\n", "utf8");
      fs.writeFileSync(hookFile, orig);
      git(hDir, ["add", `.husky/${trackedHook}`]);
      git(hDir, ["commit", "-m", `track ${trackedHook}`]);
      git(hDir, ["config", "core.hooksPath", ".husky"]);

      expect(() => syncInit({ repoPath: hDir, hooks: ["save", "merge", "push"] })).toThrow(/отслеживается git/);
      expect(fs.readFileSync(hookFile).equals(orig)).toBe(true);
      expect(fs.existsSync(path.join(hDir, ".gitignore"))).toBe(false);
    }
  });

  it("H9 & H11: deleted entryPoint degrades to exit 0 + stderr warning for save/merge/push; legacy v2.16.0 block migrates on enable and removes on disable", () => {
    const root = makeTempDir("mm-p45-degrade-");
    const bare = path.join(root, "remote.git");
    const cloneA = path.join(root, "clone-a");
    git(root, ["init", "--bare", bare]);
    git(root, ["clone", bare, cloneA]);
    git(cloneA, ["config", "user.name", "A"]);
    git(cloneA, ["config", "user.email", "a@local"]);
    fs.writeFileSync(path.join(cloneA, "file.txt"), "v0\n");
    git(cloneA, ["add", "file.txt"]);
    git(cloneA, ["commit", "-m", "init"]);
    git(cloneA, ["push", "-u", "origin", "HEAD"]);

    const realEntry = resolveSyncEntryPoint();
    const ephemeralEntry = path.join(root, "gone-entry.mjs");
    const entryUrl = `file:///${realEntry.replace(/\\/g, "/")}`;
    fs.writeFileSync(ephemeralEntry, `await import(${JSON.stringify(entryUrl)});\n`, "utf8");

    const dbA = path.join(cloneA, ".megamemory", "knowledge.db");
    insertNode(dbA, "n0", "seed");
    syncInit({ repoPath: cloneA, entryPoint: ephemeralEntry, hooks: ["save", "merge", "push"] });
    git(cloneA, ["add", ".gitignore", ".gitattributes", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "init sync"]);
    git(cloneA, ["push"]);

    // Delete baked entry point -> commit (save) and push (push) both exit 0 with stderr warning
    fs.unlinkSync(ephemeralEntry);
    const insp = inspectProjectHooks({ repoPath: cloneA });
    expect(insp.hooks["pre-commit"]?.missingEntry).toBe(true);
    expect(insp.hooks["post-merge"]?.missingEntry).toBe(true);
    expect(insp.hooks["pre-push"]?.missingEntry).toBe(true);

    insertNode(dbA, "n1", "unpublished");
    fs.writeFileSync(path.join(cloneA, "file.txt"), "v1\n");
    git(cloneA, ["add", "file.txt"]);
    const commitRes = git(cloneA, ["commit", "-m", "commit with missing entry"], true);
    expect(commitRes.status).toBe(0);
    expect(commitRes.stderr).toContain("устарели запечённые пути");

    const pushRes = git(cloneA, ["push"], true);
    expect(pushRes.status).toBe(0);
    expect(pushRes.stderr).toContain("устарели запечённые пути");

    // H11: legacy v2.16.0 block `# >>> megamemory:sync` removed cleanly by `hooks disable merge`
    const legDir = makeTempDir("mm-p45-legacy-disable-");
    initRepo(legDir);
    const pmPath = path.join(legDir, ".git", "hooks", "post-merge");
    const legacyV216 =
      "#!/bin/sh\n"
      + "# >>> megamemory:sync (managed block — не править вручную)\n"
      + "# megamemory:origin=created\n"
      + 'if [ -x "/old/node" ] && [ -f "/old/dist/index.js" ]; then\n'
      + '  "/old/node" "/old/dist/index.js" sync pull --quiet --db ".megamemory/knowledge.db" < /dev/null || echo "megamemory: sync pull не удался — выполни megamemory sync pull" >&2\n'
      + "else\n"
      + '  echo "megamemory: sync не запущен — устарели запечённые пути, повтори megamemory sync init" >&2\n'
      + "fi\n"
      + "# <<< megamemory:sync\n";
    fs.writeFileSync(pmPath, legacyV216, "utf8");
    const inspBefore = inspectProjectHooks({ repoPath: legDir });
    expect(inspBefore.groups.merge.legacyBlock).toBe(true);
    expect(inspBefore.groups.merge.mismatch).toBe("block_without_config");

    applyProjectSyncHooks({ repoPath: legDir, disable: ["merge"], createConfigDir: false });
    expect(fs.existsSync(pmPath)).toBe(false);
    expect(fs.existsSync(path.join(legDir, ".megamemory"))).toBe(false);
  });

  it("CLI sync init --hooks / --hooks=none / preserve and hooks status", async () => {
    const dir = makeTempDir("mm-p45-cli-sync-");
    initRepo(dir);
    const dbPath = path.join(dir, ".megamemory", "knowledge.db");
    insertNode(dbPath, "cli-n1", "seed");

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      // 1) sync init without --hooks -> default-off message, no hooks created
      await runSync(["init", "--repo", dir]);
      expect(logs.join("\n")).toContain("отключены по умолчанию");
      expect(fs.existsSync(path.join(dir, ".git", "hooks", "pre-commit"))).toBe(false);

      // 2) sync init --hooks (bare flag) -> enables save, merge, push
      logs.length = 0;
      await runSync(["init", "--repo", dir, "--hooks"]);
      expect(readProjectHooksConfig(dbPath).config).toEqual({
        save: true,
        merge: true,
        push: true,
        commitMsg: false,
      });
      expect(fs.existsSync(path.join(dir, ".git", "hooks", "pre-commit"))).toBe(true);
      expect(fs.existsSync(path.join(dir, ".git", "hooks", "post-merge"))).toBe(true);
      expect(fs.existsSync(path.join(dir, ".git", "hooks", "pre-push"))).toBe(true);

      // 3) sync status shows all 3 sync groups as enabled
      logs.length = 0;
      await runSync(["status", "--repo", dir]);
      const statusOut = logs.join("\n");
      expect(statusOut).toContain("save=включён (ok)");
      expect(statusOut).toContain("merge=включён (ok)");
      expect(statusOut).toContain("push=включён (ok)");

      // 4) hooks status shows project config and groups
      logs.length = 0;
      runHooks(["status", "--repo", dir]);
      const hooksStatusOut = logs.join("\n");
      expect(hooksStatusOut).toContain("save (pre-commit): конфиг=включён; блок установлен");
      expect(hooksStatusOut).toContain("merge (post-merge, post-rewrite, post-checkout): конфиг=включён; блок установлен");
      expect(hooksStatusOut).toContain("push (pre-push): конфиг=включён; блок установлен");

      // 5) sync init --hooks=none -> disables and removes all sync hooks
      logs.length = 0;
      await runSync(["init", "--repo", dir, "--hooks=none"]);
      expect(readProjectHooksConfig(dbPath).config).toEqual({
        save: false,
        merge: false,
        push: false,
        commitMsg: false,
      });
      expect(fs.existsSync(path.join(dir, ".git", "hooks", "pre-commit"))).toBe(false);
      expect(fs.existsSync(path.join(dir, ".git", "hooks", "post-merge"))).toBe(false);
      expect(fs.existsSync(path.join(dir, ".git", "hooks", "pre-push"))).toBe(false);
    } finally {
      console.log = origLog;
    }
  });

  it("Review P1-1: prefix-colliding relDir (.megamemory and .megamemory-v2) coexist cleanly in .gitignore and hooks", () => {
    const dir = makeTempDir("mm-p45-prefix-");
    initRepo(dir);
    const dbA = path.join(dir, ".megamemory", "knowledge.db");
    const dbB = path.join(dir, ".megamemory-v2", "knowledge.db");
    insertNode(dbA, "pa-1", "project A");
    insertNode(dbB, "pb-1", "project B");

    // Initialize B first (.megamemory-v2), then A (.megamemory) — prefix collision test
    syncInit({ repoPath: dir, dbPath: dbB, hooks: ["save", "push"] });
    syncInit({ repoPath: dir, dbPath: dbA, hooks: ["save", "push"] });

    const preCommit = fs.readFileSync(path.join(dir, ".git", "hooks", "pre-commit"), "utf8");
    expect(preCommit).toContain("# >>> megamemory:hook:save:.megamemory-v2");
    expect(preCommit).toContain("# >>> megamemory:hook:save:.megamemory ");

    // Disable A only -> B remains intact
    applyProjectSyncHooks({ repoPath: dir, dbPath: dbA, disable: ["save"], createConfigDir: false });
    const preCommitAfter = fs.readFileSync(path.join(dir, ".git", "hooks", "pre-commit"), "utf8");
    expect(preCommitAfter).toContain("# >>> megamemory:hook:save:.megamemory-v2");
    expect(preCommitAfter).not.toContain("# >>> megamemory:hook:save:.megamemory ");

    // Uninstall B -> A's .gitignore block remains intact
    syncUninstall(dir, dbB);
    const gi = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
    expect(gi).toContain("# >>> megamemory:sync:.megamemory ");
    expect(gi).not.toContain("# >>> megamemory:sync:.megamemory-v2");
  });

  it("Review P1-2: --repo <subdir> targets subproject consistently across sync init, hooks enable/status, and sync uninstall without touching root", async () => {
    const dir = makeTempDir("mm-p45-repo-subdir-");
    initRepo(dir);
    const subA = path.join(dir, "packages", "a");
    fs.mkdirSync(subA, { recursive: true });

    const rootDb = path.join(dir, ".megamemory", "knowledge.db");
    insertNode(rootDb, "root-n1", "root");
    syncInit({ repoPath: dir, dbPath: rootDb, hooks: ["save"] });

    const origLog = console.log;
    console.log = () => {};
    try {
      // Init subproject via --repo packages/a (no live DB yet)
      await runSync(["init", "--repo", subA]);
      runHooks(["enable", "push", "--repo", subA]);
      expect(readProjectHooksConfig(path.join(subA, ".megamemory", "knowledge.db")).config.push).toBe(true);
      expect(readProjectHooksConfig(rootDb).config.push).toBe(false);

      // Uninstall subproject via --repo packages/a must NOT touch root blocks
      await runSync(["uninstall", "--repo", subA]);
      const gi = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
      expect(gi).toContain("# >>> megamemory:sync:.megamemory ");
      expect(gi).not.toContain("packages/a/.megamemory");
      expect(fs.existsSync(path.join(dir, ".git", "hooks", "pre-commit"))).toBe(true);
      expect(fs.existsSync(path.join(dir, ".git", "hooks", "pre-push"))).toBe(false);
    } finally {
      console.log = origLog;
    }
  });

  it("Review P1-3: pre-push (H7) detects uncommitted WAL writes while a second RW KnowledgeDB connection is open", () => {
    const root = makeTempDir("mm-p45-push-wal-");
    const bare = path.join(root, "remote.git");
    const cloneA = path.join(root, "clone-a");
    fs.mkdirSync(bare, { recursive: true });
    git(bare, ["init", "--bare"]);
    git(root, ["clone", bare, cloneA]);
    git(cloneA, ["config", "user.name", "Test"]);
    git(cloneA, ["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(cloneA, "f.txt"), "1\n", "utf8");
    git(cloneA, ["add", "f.txt"]);
    git(cloneA, ["commit", "-m", "chore: init"]);
    git(cloneA, ["push", "-u", "origin", "HEAD"]);

    const dbPath = path.join(cloneA, ".megamemory", "knowledge.db");
    insertNode(dbPath, "wal-n1", "initial");
    syncInit({ repoPath: cloneA, dbPath, hooks: ["push"] });
    git(cloneA, ["add", ".gitignore", ".gitattributes", ".megamemory/shared.db"]);
    git(cloneA, ["commit", "-m", "chore: sync init"]);
    git(cloneA, ["push"]);

    // Hold open a second RW KnowledgeDB connection and write a node in WAL mode
    const liveConn = new KnowledgeDB(dbPath);
    try {
      liveConn.insertNode({
        id: "wal-n2",
        name: "wal-only-node",
        kind: "feature",
        summary: "Written while MCP connection stays open",
        why: null,
        file_refs: null,
        parent_id: null,
        created_by_task: null,
        embedding: null,
      });

      const pushRes = spawnSync("git", ["push"], { cwd: cloneA, encoding: "utf8", shell: false });
      expect(pushRes.status).not.toBe(0);
      expect(pushRes.stderr).toContain("неопубликованные знания");
    } finally {
      liveConn.close();
    }
  });

  it("Review P1-4: legacy .gitignore block migrates cleanly on syncInit, and manually altered legacy block is rejected", () => {
    const dir = makeTempDir("mm-p45-legacy-gi-");
    initRepo(dir);
    const dbPath = path.join(dir, ".megamemory", "knowledge.db");
    insertNode(dbPath, "leg-1", "seed");

    // 1) Valid legacy v2.16.0 .gitignore block migrates in place
    const legacyValid = [
      "# >>> megamemory:sync (managed block — не править вручную)",
      "# megamemory:origin=created",
      "!.megamemory/",
      ".megamemory/*",
      "!.megamemory/shared.db",
      "# <<< megamemory:sync",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(dir, ".gitignore"), legacyValid, "utf8");
    const res = syncInit({ repoPath: dir, dbPath });
    expect(res.gitignoreStatus).toBe("updated");
    const migrated = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
    expect(migrated).toContain("# >>> megamemory:sync:.megamemory ");
    expect(migrated).not.toContain("# >>> megamemory:sync (managed block");

    // 2) Manually altered legacy block is rejected instead of appending a duplicate
    const dir2 = makeTempDir("mm-p45-legacy-gi-bad-");
    initRepo(dir2);
    const dbPath2 = path.join(dir2, ".megamemory", "knowledge.db");
    const legacyAltered = [
      "# >>> megamemory:sync (managed block — не править вручную)",
      "# megamemory:origin=created",
      "!.megamemory/",
      ".megamemory/*",
      "# manual edit",
      "!.megamemory/shared.db",
      "# <<< megamemory:sync",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(dir2, ".gitignore"), legacyAltered, "utf8");
    expect(() => syncInit({ repoPath: dir2, dbPath: dbPath2 })).toThrow(/повреждённый/);
    expect(fs.readFileSync(path.join(dir2, ".gitignore"), "utf8")).toBe(legacyAltered);
  });

  it("Review P2-1/P2-6/P2-7/P2-8: disable does not create config, install --db does not create missing dir, status shows broken JSON & commit-msg mismatch, --hooks push init parses", async () => {
    const dir = makeTempDir("mm-p45-p2-");
    initRepo(dir);
    const dbPath = path.join(dir, ".megamemory", "knowledge.db");

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      // P2-6: hooks install --db <missing> must not create .megamemory/
      runHooks(["install", "--repo", dir, "--db", dbPath]);
      expect(fs.existsSync(path.dirname(dbPath))).toBe(false);

      // P2-1: hooks disable all when .megamemory/ exists without config must not create megamemory.config.json
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      runHooks(["disable", "all", "--repo", dir]);
      expect(fs.existsSync(path.join(dir, ".megamemory", "megamemory.config.json"))).toBe(false);

      // P2-8: megamemory sync --hooks push init parses push as hooks target
      await runSync(["--hooks", "push", "init", "--repo", dir]);
      expect(readProjectHooksConfig(dbPath).config.push).toBe(true);
      expect(readProjectHooksConfig(dbPath).config.save).toBe(false);

      // P2-7: commit-msg mismatch & broken JSON warning in hooks status
      runHooks(["install", "--repo", dir]);
      fs.unlinkSync(path.join(dir, ".git", "hooks", "commit-msg"));
      logs.length = 0;
      runHooks(["status", "--repo", dir]);
      expect(logs.join("\n")).toContain("commit-msg (commit-msg): конфиг=включён; рассинхрон");

      fs.writeFileSync(path.join(dir, ".megamemory", "megamemory.config.json"), "{ broken", "utf8");
      logs.length = 0;
      runHooks(["status", "--repo", dir]);
      expect(logs.join("\n")).toContain("Предупреждение конфига:");
      expect(() => runHooks(["enable", "save", "--repo", dir])).toThrow(/megamemory\.config\.json/);
    } finally {
      console.log = origLog;
    }
  });
});
