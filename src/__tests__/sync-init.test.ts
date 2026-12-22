import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KnowledgeDB } from "../db.js";
import { syncPush } from "../sync.js";
import { inspectSyncHooks, resolveSyncEntryPoint, syncInit, syncUninstall } from "../sync-init.js";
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
  syncInit({ repoPath: cloneA });
  git(cloneA, ["add", ".gitignore", ".gitattributes", ".megamemory/shared.db"]);
  git(cloneA, ["commit", "-m", "enable sync"]);
  git(cloneA, ["push"]);

  git(cloneB, ["pull"]);
  syncInit({ repoPath: cloneB });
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

    syncInit({ repoPath: dir });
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
      expect(() => syncInit({ repoPath: badDir })).toThrow(/POSIX sh/);
      expect(fs.readFileSync(hookFile).equals(raw)).toBe(true);
    }
  });

  it("8. honors custom core.hooksPath", () => {
    const dir = makeTempDir("mm-sync-hookspath-");
    initRepo(dir);
    git(dir, ["config", "core.hooksPath", ".githooks"]);

    const res = syncInit({ repoPath: dir });
    expect(res.hooks["post-merge"].path).toContain(".githooks");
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
    syncInit({ repoPath: cloneB, entryPoint: wrapperEntry });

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

  it("10. refuses when resolved entry point does not exist", () => {
    const dir = makeTempDir("mm-sync-noentry-");
    initRepo(dir);
    expect(() =>
      syncInit({ repoPath: dir, entryPoint: path.join(dir, "does-not-exist", "index.js") }),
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

    syncInit({ repoPath: dir });
    expect(fs.existsSync(path.join(dir, ".megamemory", "shared.db"))).toBe(true);

    syncUninstall(dir);
    expect(fs.readFileSync(path.join(dir, ".gitignore")).equals(giOrig)).toBe(true);
    expect(fs.readFileSync(path.join(dir, ".gitattributes")).equals(gaOrig)).toBe(true);
    expect(fs.existsSync(path.join(dir, ".git", "hooks", "post-merge"))).toBe(false);
    expect(fs.existsSync(path.join(dir, ".git", "hooks", "post-rewrite"))).toBe(false);
    expect(fs.existsSync(path.join(dir, ".git", "hooks", "post-checkout"))).toBe(false);
    expect(fs.existsSync(dbPath)).toBe(true);
    expect(fs.existsSync(path.join(dir, ".megamemory", "shared.db"))).toBe(true);
    expect(readNodeSummaries(dbPath).get("keep-me")).toBe("safe");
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
    const initA = syncInit({ repoPath: path.join(cloneA, "packages", "api"), dbPath: subDbA });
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
    syncInit({ repoPath: path.join(cloneB, "packages", "api"), dbPath: subDbB });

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

    expect(() => syncInit({ repoPath: dir })).toThrow(/отслеживается git/);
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

  it("16. repeat sync init upgrades legacy hook block and updates changed entry path; manual edits still fail; .gitignore rolls back on check-ignore failure", () => {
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

    const initRes = syncInit({ repoPath: dir });
    expect(initRes.hooks["post-merge"].status).toBe("updated");
    const upgradedText = fs.readFileSync(postMergePath, "utf8");
    expect(upgradedText).toContain('if [ -x "');
    expect(upgradedText).toContain('--db ".megamemory/knowledge.db"');

    // Manual tampering inside the managed block must still be refused
    fs.writeFileSync(postMergePath, upgradedText.replace("sync pull", "sync hacked"), "utf8");
    expect(() => syncInit({ repoPath: dir })).toThrow(/managed block/);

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
