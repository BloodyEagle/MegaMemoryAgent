import { describe, it, expect, afterEach, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { KnowledgeDB } from "../db.js";
import { checkArtifacts } from "../artifacts.js";
import { resolveRepoRoot, toPortableRepoPath, toPortableFileRef, toPortableFileRefs } from "../db-path.js";
import { ensureSchema } from "../migrate-schema.js";
import { closeAndCleanup, cleanupDir } from "./helpers/cleanup.js";

// План 46 §5 / S8, инварианты I8 и I10: file_refs и repo_path наблюдений
// портабельны (repo-относительные), check_artifacts работает из другой
// папки/диска при том же содержимом; наблюдения двух проектов не путаются.

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-portable-"));
});

afterEach(async () => {
  await cleanupDir(tmpDir);
});

function git(cwd: string, args: string): void {
  execFileSync("git", args.split(" "), { cwd, stdio: "ignore" });
}

/** Реальный git-репозиторий с одним закоммиченным файлом; возвращает корень. */
function makeRepo(dir: string, fileName = "src.txt", content = "stable content\n"): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init -b main");
  git(dir, "config user.email t@example.com");
  git(dir, "config user.name t");
  git(dir, "config commit.gpgsign false");
  const filePath = path.join(dir, fileName);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  git(dir, "add -A");
  git(dir, `commit -m init`);
  return dir;
}

describe("repo-root resolvers (план 46 S8)", () => {
  it("resolveRepoRoot walks up to .git (dir or file)", () => {
    const root = path.join(tmpDir, "repo");
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(root, "packages", "api"), { recursive: true });
    fs.mkdirSync(path.join(root, ".git"));
    expect(resolveRepoRoot(path.join(root, "packages", "api"))).toBe(root);
    expect(resolveRepoRoot(path.join(root, "packages"))).toBe(root);
    expect(resolveRepoRoot(root)).toBe(root);

    // worktree/сабмодуль: .git — файл
    const wt = path.join(tmpDir, "wt");
    fs.mkdirSync(wt);
    fs.writeFileSync(path.join(wt, ".git"), "gitdir: elsewhere");
    expect(resolveRepoRoot(wt)).toBe(wt);

    expect(resolveRepoRoot(tmpDir)).toBeNull();
  });

  it("toPortableRepoPath: root → «», subdir → posix-relative, outside → null", () => {
    const root = makeRepo(path.join(tmpDir, "repo"));
    expect(toPortableRepoPath(root)).toBe("");
    expect(toPortableRepoPath(path.join(root, "packages", "api"))).toBe("packages/api");
    expect(toPortableRepoPath(tmpDir)).toBeNull();
    // каталог вне корня другого репо
    const outside = path.join(tmpDir, "outside");
    fs.mkdirSync(outside);
    expect(toPortableRepoPath(outside)).toBeNull();
  });

  it("toPortableFileRef: absolute inside root → relative, locator kept, git:/relative untouched", () => {
    const root = makeRepo(path.join(tmpDir, "repo"), "src", "x");
    const winAbs = path.join(root, "src", "db.ts") + ":120-180";
    expect(toPortableFileRef(winAbs, root)).toBe("src/db.ts:120-180");
    expect(toPortableFileRef("git:tag:v1", root)).toBe("git:tag:v1");
    expect(toPortableFileRef("src/rel.ts", root)).toBe("src/rel.ts");
    expect(toPortableFileRef(path.join(tmpDir, "outside", "f.ts"), root)).toBe(
      path.join(tmpDir, "outside", "f.ts")
    );
    expect(toPortableFileRefs([winAbs, "git:tag:v1"], root)).toEqual(["src/db.ts:120-180", "git:tag:v1"]);
    // уже относительный список возвращается тем же массивом
    const rel = ["src/rel.ts"];
    expect(toPortableFileRefs(rel, root)).toBe(rel);
  });
});

describe("I10: check_artifacts survives a machine/folder move (план 46 S8)", () => {
  it("portable pin resolves against the copy's own root; no false change", async () => {
    // «Машина Алисы»: репо + база внутри него, наблюдение с портабельным pin.
    const aliceRoot = makeRepo(path.join(tmpDir, "alice", "kaeru"), "src/feature.ts");
    const aliceDb = new KnowledgeDB(path.join(aliceRoot, ".megamemory", "knowledge.db"));
    ensureSchema(aliceDb);
    aliceDb.insertNode({
      id: "kaeru:feat",
      name: "Feature",
      kind: "feature",
      summary: "Feature module anchored on src/feature.ts",
      file_refs: ["src/feature.ts"],
    });
    const first = await checkArtifacts(aliceDb, { node_ids: ["kaeru:feat"], cwd: aliceRoot });
    expect(first.changed).toEqual([]);
    // pin — портабельный ("" — корень репо), а не абсолют Алисы.
    expect(aliceDb.getNodeArtifacts("kaeru:feat")[0].repo_path).toBe("");
    aliceDb.close();

    // «Машина Боба»: та же копия проекта на другом диске/каталоге.
    const bobRoot = path.join(tmpDir, "bob", "work", "kaeru");
    fs.mkdirSync(path.dirname(bobRoot), { recursive: true });
    fs.cpSync(path.join(tmpDir, "alice", "kaeru"), bobRoot, { recursive: true });
    const bobDb = new KnowledgeDB(path.join(bobRoot, ".megamemory", "knowledge.db"));
    try {
      const second = await checkArtifacts(bobDb, { node_ids: ["kaeru:feat"], cwd: bobRoot });
      // Тот же контент на другой машине → unchanged, не «changed».
      expect(second.changed).toEqual([]);
      expect(second.missing).toEqual([]);
      expect(second.checked).toBe(1);
    } finally {
      await closeAndCleanup(bobDb, tmpDir);
    }
  });

  it("legacy absolute pin still resolves and migrates to portable on re-check", async () => {
    const root = makeRepo(path.join(tmpDir, "repo"), "src/legacy.ts");
    const db = new KnowledgeDB(path.join(root, ".megamemory", "knowledge.db"));
    ensureSchema(db);
    db.insertNode({
      id: "n",
      name: "Legacy",
      kind: "feature",
      summary: "Observation pinned by an older megamemory",
      file_refs: ["src/legacy.ts"],
    });
    // Старое абсолютное закрепление (как писали версии до плана 46) —
    // с настоящим дайджестом файла, чтобы перепроверка не дала ложного changed.
    db.upsertNodeArtifact({
      node_id: "n",
      kind: "file",
      ref: "src/legacy.ts",
      digest: createHash("sha256").update("stable content\n").digest("hex"),
      prev_digest: null,
      size_bytes: "stable content\n".length,
      checked_at: new Date().toISOString(),
      changed_at: null,
      checked_by: "agent",
      repo_path: root,
    });
    try {
      const res = await checkArtifacts(db, { node_ids: ["n"] });
      expect(res.changed).toEqual([]);
      // Ленивая миграция: absolute → портабельный при первой перепроверке.
      expect(db.getNodeArtifacts("n")[0].repo_path).toBe("");
    } finally {
      await closeAndCleanup(db, tmpDir);
    }
  });

  it("I8: two projects on one shared db keep their own roots via explicit cwd", async () => {
    const rootA = makeRepo(path.join(tmpDir, "proj-a"), "src/a.ts", "alpha\n");
    const rootB = makeRepo(path.join(tmpDir, "proj-b"), "src/b.ts", "beta\n");
    const shared = new KnowledgeDB(path.join(tmpDir, "shared.db"));
    ensureSchema(shared);
    shared.insertNode({
      id: "kaeru:a",
      name: "A",
      kind: "feature",
      summary: "kaeru anchors src/a.ts",
      file_refs: ["src/a.ts"],
    });
    shared.insertNode({
      id: "megamemory:b",
      name: "B",
      kind: "feature",
      summary: "megamemory anchors src/b.ts",
      file_refs: ["src/b.ts"],
    });
    try {
      // Два «процесса MCP» одной общей базы: каждый со своим cwd/REPO_PATH.
      const resA = await checkArtifacts(shared, { node_ids: ["kaeru:a"], cwd: rootA });
      const resB = await checkArtifacts(shared, { node_ids: ["megamemory:b"], cwd: rootB });
      expect(resA.changed).toEqual([]);
      expect(resB.changed).toEqual([]);
      // Оба наблюдения портабельны (корень — "" для обоих проектов).
      expect(shared.getNodeArtifacts("kaeru:a")[0].repo_path).toBe("");
      expect(shared.getNodeArtifacts("megamemory:b")[0].repo_path).toBe("");
      // Подкаталоги разных проектов не сливаются.
      const subA = path.join(rootA, "packages", "api");
      fs.mkdirSync(subA, { recursive: true });
      const resA2 = await checkArtifacts(shared, { node_ids: ["kaeru:a"], cwd: subA });
      expect(resA2.changed).toEqual([]);
    } finally {
      await closeAndCleanup(shared, tmpDir);
    }
  });
});
