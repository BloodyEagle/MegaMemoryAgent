import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkSafeFilePath,
  readBlock,
  removeBlock,
  upsertBlock,
  validateBlockTarget,
  type ManagedBlockSpec,
} from "./managed-block.js";
import { resolveSyncPaths, syncPush } from "./sync.js";

const SYNC_START_MARKER = "# >>> megamemory:sync";
const SYNC_END_MARKER = "# <<< megamemory:sync";
const HOOK_NAMES = ["post-merge", "post-rewrite", "post-checkout"] as const;
export type SyncHookName = (typeof HOOK_NAMES)[number];

export interface SyncInitOptions {
  repoPath?: string;
  dbPath?: string;
  nodeExecPath?: string;
  entryPoint?: string;
}

export interface SyncInitResult {
  repoRoot: string;
  relDir: string;
  relDbPath: string;
  hooksDirNote: string;
  hooks: Record<SyncHookName, { path: string; status: "installed" | "updated" | "already_present" }>;
  gitignoreStatus: "installed" | "updated" | "already_present";
  gitattributesStatus: "installed" | "updated" | "already_present";
  snapshotAction: "created" | "existing_shared" | "no_live_db";
  sharedPath: string;
}

export interface SyncUninstallResult {
  repoRoot: string;
  hooks: Record<SyncHookName, "removed" | "absent">;
  gitignoreStatus: "removed" | "absent";
  gitattributesStatus: "removed" | "absent";
}

export interface SyncHookHealth {
  path: string;
  installed: boolean;
  executable: boolean;
  outdated?: boolean;
  bakedNode?: string;
  bakedEntry?: string;
  bakedDb?: string;
  missingNode?: boolean;
  missingEntry?: boolean;
  missingDb?: boolean;
}

export interface SyncHooksInspection {
  inRepo: boolean;
  repoRoot?: string;
  hooksPath?: string;
  hooks: Partial<Record<SyncHookName, SyncHookHealth>>;
  gitignoreBlock: boolean;
  gitattributesBlock: boolean;
}

function runGit(repo: string, args: string[], optional = false): string | undefined {
  const result = spawnSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    shell: false,
    timeout: 30_000,
    windowsHide: true,
  });
  if (result.error) {
    throw new Error(`megamemory sync: не удалось запустить Git: ${result.error.message}`, { cause: result.error });
  }
  if (result.signal || result.status === null) {
    throw new Error("megamemory sync: Git не завершился.");
  }
  if (optional && result.status === 1) return undefined;
  if (result.status !== 0) {
    throw new Error(`megamemory sync: ошибка Git (нужен git-репозиторий): ${result.stderr.trim()}`);
  }
  return result.stdout.replace(/\r?\n$/, "");
}

function nearestExistingDir(targetPath: string): string {
  let current = path.resolve(targetPath);
  while (true) {
    try {
      const st = fs.statSync(current);
      if (st.isDirectory()) return current;
    } catch {
      // walk up
    }
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

function canonicalizePath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const parts: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = fs.realpathSync.native(cursor);
      return parts.length > 0 ? path.join(real, ...parts.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return abs;
      parts.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function relativeInsideRoot(root: string, target: string): string | null {
  const canonRoot = canonicalizePath(root);
  const canonTarget = canonicalizePath(target);
  const rel = path.relative(canonRoot, canonTarget);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  return rel.split(path.sep).join("/");
}

function isTrackedByGit(repoRoot: string, targetPath: string): boolean {
  const rel = relativeInsideRoot(repoRoot, targetPath);
  if (!rel) return false;
  const res = spawnSync("git", ["ls-files", "--error-unmatch", "--", rel], {
    cwd: repoRoot,
    encoding: "utf8",
    shell: false,
    timeout: 30_000,
    windowsHide: true,
  });
  if (res.error) {
    throw new Error(`megamemory sync: не удалось запустить git ls-files: ${res.error.message}`, { cause: res.error });
  }
  return res.status === 0;
}

function escapeShDoubleQuoted(value: string): string {
  return value.replace(/\\/g, "/").replace(/(["$`])/g, "\\$1");
}

function unescapeShDoubleQuoted(value: string): string {
  return value.replace(/\\(["$`\\])/g, "$1");
}

/**
 * Resolve the compiled CLI entry point (`dist/index.js`) next to the running module.
 * @param override Optional explicit path override (mainly for tests).
 * @returns Absolute path to the entry point script.
 */
export function resolveSyncEntryPoint(override?: string): string {
  if (override !== undefined) return path.resolve(override);
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const fromDist = path.resolve(thisDir, "index.js");
  if (fs.existsSync(fromDist)) return fromDist;
  return path.resolve(thisDir, "..", "dist", "index.js");
}

function buildGitignoreSpec(relDir?: string): ManagedBlockSpec {
  const body = relDir
    ? [`!${relDir}/`, `${relDir}/*`, `!${relDir}/shared.db`].join("\n")
    : "";
  const pattern = /^!(.+)\/\n\1\/\*\n!\1\/shared\.db$/;
  return {
    startMarker: SYNC_START_MARKER,
    endMarker: SYNC_END_MARKER,
    body,
    eolMode: "preserve",
    errorPrefix: "megamemory sync",
    validateBody: (normalized) => pattern.test(normalized),
  };
}

function buildGitattributesSpec(relDir?: string): ManagedBlockSpec {
  const body = relDir ? `${relDir}/shared.db binary` : "";
  const pattern = /^.+\/shared\.db binary$/;
  return {
    startMarker: SYNC_START_MARKER,
    endMarker: SYNC_END_MARKER,
    body,
    eolMode: "preserve",
    errorPrefix: "megamemory sync",
    validateBody: (normalized) => pattern.test(normalized),
  };
}

function buildHookBody(name: SyncHookName, nodeExecPath: string, entryPoint: string, relDbPath: string): string {
  const nodePosix = escapeShDoubleQuoted(nodeExecPath);
  const entryPosix = escapeShDoubleQuoted(entryPoint);
  const dbPosix = escapeShDoubleQuoted(relDbPath);
  const lines = [
    `if [ -x "${nodePosix}" ] && [ -f "${entryPosix}" ]; then`,
    `  "${nodePosix}" "${entryPosix}" sync pull --quiet --db "${dbPosix}" < /dev/null || echo "megamemory: sync pull не удался — выполни megamemory sync pull" >&2`,
    "else",
    '  echo "megamemory: sync не запущен — устарели запечённые пути, повтори megamemory sync init" >&2',
    "fi",
  ];
  if (name === "post-checkout") {
    return ["if [ \"$3\" = \"1\" ]; then", ...lines.map((l) => `  ${l}`), "fi"].join("\n");
  }
  return lines.join("\n");
}

interface ParsedHookBody {
  format: "current" | "legacy";
  node: string;
  entry: string;
  db?: string;
}

function parseManagedHookBody(normalized: string, isCheckout: boolean): ParsedHookBody | null {
  let inner = normalized;
  if (isCheckout) {
    const m = inner.match(/^if \[ "\$3" = "1" \]; then\n([\s\S]+)\nfi$/);
    if (!m) return null;
    const rawLines = m[1].split("\n");
    if (!rawLines.every((line) => line.startsWith("  "))) return null;
    inner = rawLines.map((line) => line.slice(2)).join("\n");
  }

  // Current S4b/S4e format with [ -x "<node>" ] && [ -f "<entry>" ] guard and explicit --db "<db>".
  const currentMatch = inner.match(
    /^if \[ -x "((?:\\.|[^"\\])+)" \] && \[ -f "((?:\\.|[^"\\])+)" \]; then\n  "((?:\\.|[^"\\])+)" "((?:\\.|[^"\\])+)" sync pull --quiet --db "((?:\\.|[^"\\])+)" < \/dev\/null \|\| echo "megamemory: sync pull не удался — выполни megamemory sync pull" >&2\nelse\n  echo "megamemory: sync не запущен — устарели запечённые пути, повтори megamemory sync init" >&2\nfi$/,
  );
  if (currentMatch && currentMatch[1] === currentMatch[3] && currentMatch[2] === currentMatch[4]) {
    return {
      format: "current",
      node: unescapeShDoubleQuoted(currentMatch[1]),
      entry: unescapeShDoubleQuoted(currentMatch[2]),
      db: unescapeShDoubleQuoted(currentMatch[5]),
    };
  }

  // Legacy pre-S4e managed hook format (recognized as outdated managed block for seamless upgrade on repeat `sync init`).
  const legacyMatch = inner.match(
    /^"((?:\\.|[^"\\])+)" "((?:\\.|[^"\\])+)" sync pull --quiet < \/dev\/null \|\| echo "megamemory: sync pull не удался — выполни megamemory sync pull" >&2$/,
  );
  if (legacyMatch) {
    return {
      format: "legacy",
      node: unescapeShDoubleQuoted(legacyMatch[1]),
      entry: unescapeShDoubleQuoted(legacyMatch[2]),
    };
  }

  return null;
}

function makeHookSpec(
  name: SyncHookName,
  nodeExecPath?: string,
  entryPoint?: string,
  relDbPath?: string,
): ManagedBlockSpec {
  const isCheckout = name === "post-checkout";
  const body = nodeExecPath && entryPoint && relDbPath
    ? buildHookBody(name, nodeExecPath, entryPoint, relDbPath)
    : "";
  return {
    startMarker: SYNC_START_MARKER,
    endMarker: SYNC_END_MARKER,
    body,
    header: "#!/bin/sh\n",
    executable: true,
    eolMode: "lf",
    errorPrefix: "megamemory sync",
    foreignShError: `megamemory sync: чужой ${name} должен иметь POSIX sh shebang с LF, без BOM; файл не изменён.`,
    validateBody: (normalized) => parseManagedHookBody(normalized, isCheckout) !== null,
  };
}

function resolveValidatedHookPath(root: string, hookName: SyncHookName): string {
  const hook = runGit(root, ["rev-parse", "--path-format=absolute", "--git-path", `hooks/${hookName}`])!;
  const lexicalHook = runGit(root, ["rev-parse", "--git-path", `hooks/${hookName}`])!;
  checkSafeFilePath(path.resolve(root, lexicalHook), "megamemory sync");
  const configuredPath = runGit(root, ["config", "--path", "--get", "core.hooksPath"], true);
  if (configuredPath !== undefined) {
    checkSafeFilePath(path.resolve(root, configuredPath, hookName), "megamemory sync");
  }
  checkSafeFilePath(hook, "megamemory sync");
  return hook;
}

function isIgnoredByGit(repoRoot: string, relPath: string): boolean {
  const res = spawnSync("git", ["check-ignore", "--no-index", relPath], {
    cwd: repoRoot,
    encoding: "utf8",
    shell: false,
    timeout: 30_000,
    windowsHide: true,
  });
  if (res.error) {
    throw new Error(`megamemory sync: не удалось запустить git check-ignore: ${res.error.message}`, { cause: res.error });
  }
  if (res.status === 0) return true;
  if (res.status === 1) return false;
  throw new Error(`megamemory sync: ошибка git check-ignore (${relPath}): ${res.stderr.trim()}`);
}

function verifyGitIgnoreRules(repoRoot: string, relDir: string, liveFileName: string): void {
  const sharedRel = `${relDir}/shared.db`;
  const liveRel = `${relDir}/${liveFileName}`;
  const baseRel = `${relDir}/base.db`;
  const backupRel = `${relDir}/backups/pre-sync-check.db`;

  const sharedIgnored = isIgnoredByGit(repoRoot, sharedRel);
  const liveIgnored = isIgnoredByGit(repoRoot, liveRel);
  const baseIgnored = isIgnoredByGit(repoRoot, baseRel);
  const backupIgnored = isIgnoredByGit(repoRoot, backupRel);

  const problems: string[] = [];
  if (sharedIgnored) problems.push(`${sharedRel} игнорируется (должен отслеживаться git)`);
  if (!liveIgnored) problems.push(`${liveRel} не игнорируется`);
  if (!baseIgnored) problems.push(`${baseRel} не игнорируется`);
  if (!backupIgnored) problems.push(`${relDir}/backups/ не игнорируется`);

  if (problems.length > 0) {
    throw new Error(
      `megamemory sync init: правила .gitignore конфликтуют с sync (${problems.join("; ")}). `
      + "Перенеси управляемый блок '# >>> megamemory:sync' в конец .gitignore и повтори megamemory sync init.",
    );
  }
}

/**
 * Initialize git-sync in a repository: `.gitignore`/`.gitattributes` blocks, three git hooks,
 * and an initial `shared.db` snapshot when absent and the live database exists.
 * @param options Init options.
 * @returns Summary of installed/updated blocks, hooks, and snapshot action.
 */
export function syncInit(options: SyncInitOptions): SyncInitResult {
  const livePath = options.dbPath
    ? path.resolve(options.dbPath)
    : path.join(path.resolve(options.repoPath ?? process.cwd()), ".megamemory", "knowledge.db");

  const repoProbeDir = options.repoPath
    ? nearestExistingDir(options.repoPath)
    : nearestExistingDir(path.dirname(livePath));
  const root = runGit(repoProbeDir, ["rev-parse", "--show-toplevel"])!;
  const nodeExec = options.nodeExecPath ?? process.execPath;
  const entry = resolveSyncEntryPoint(options.entryPoint);

  if (!fs.existsSync(entry)) {
    throw new Error(
      `megamemory sync init: не найден исполняемый entry point ${entry}. `
      + "Сначала собери пакет (npm run build) или переустанови @bloodyeagle/megamemory.",
    );
  }

  // S4d / S4e #3 Check 1: DB directory must lie inside the repository working tree (and not be the root itself).
  const dbDir = path.dirname(livePath);
  const relDir = relativeInsideRoot(root, dbDir);
  if (relDir === null) {
    throw new Error(
      `megamemory sync init: каталог базы (${dbDir}) находится вне рабочего дерева git (${root}). `
      + "Снимок shared.db невозможно отследить в этом репозитории; ничего не изменено.",
    );
  }
  if (relDir === "" || relDir === ".") {
    throw new Error(
      `megamemory sync init: база не может лежать прямо в корне репозитория (${root}). `
      + "Размести её в подкаталоге (например, .megamemory/knowledge.db); ничего не изменено.",
    );
  }
  const liveFileName = path.basename(livePath);
  const relDbPath = `${relDir}/${liveFileName}`;

  const hooksPathConfig = runGit(root, ["config", "--get", "core.hooksPath"], true);
  const hookPaths: Record<SyncHookName, string> = {
    "post-merge": resolveValidatedHookPath(root, "post-merge"),
    "post-rewrite": resolveValidatedHookPath(root, "post-rewrite"),
    "post-checkout": resolveValidatedHookPath(root, "post-checkout"),
  };

  // S4d / S4e #3 Check 2: refuse if any of the 3 hook files is tracked by git (e.g. husky).
  for (const name of HOOK_NAMES) {
    if (isTrackedByGit(root, hookPaths[name])) {
      throw new Error(
        `megamemory sync init: файл хука ${name} (${hookPaths[name]}) отслеживается git (например, husky). `
        + "Запечённые пути машинозависимы и не должны коммититься; ничего не изменено.",
      );
    }
  }

  const gitignorePath = path.join(root, ".gitignore");
  const gitattributesPath = path.join(root, ".gitattributes");
  const gitignoreSpec = buildGitignoreSpec(relDir);
  const gitattributesSpec = buildGitattributesSpec(relDir);

  // Pre-validate all target files (including .gitignore and .gitattributes) before any write (P2-5).
  validateBlockTarget(gitignorePath, gitignoreSpec);
  validateBlockTarget(gitattributesPath, gitattributesSpec);
  for (const name of HOOK_NAMES) {
    const spec = makeHookSpec(name, nodeExec, entry, relDbPath);
    validateBlockTarget(hookPaths[name], spec);
  }

  // Snapshot original .gitignore so a failed verifyGitIgnoreRules rolls it back cleanly (P2-5).
  const gitignoreExisted = fs.existsSync(gitignorePath);
  const gitignoreOriginal = gitignoreExisted ? fs.readFileSync(gitignorePath) : null;
  const gitignoreRes = upsertBlock(gitignorePath, gitignoreSpec);
  try {
    verifyGitIgnoreRules(root, relDir, liveFileName);
  } catch (err) {
    if (gitignoreExisted && gitignoreOriginal !== null) {
      fs.writeFileSync(gitignorePath, gitignoreOriginal);
    } else if (!gitignoreExisted && fs.existsSync(gitignorePath)) {
      fs.unlinkSync(gitignorePath);
    }
    throw err;
  }

  const gitattributesRes = upsertBlock(gitattributesPath, gitattributesSpec);

  const hooksResult = {} as Record<SyncHookName, { path: string; status: "installed" | "updated" | "already_present" }>;
  for (const name of HOOK_NAMES) {
    const spec = makeHookSpec(name, nodeExec, entry, relDbPath);
    const res = upsertBlock(hookPaths[name], spec);
    hooksResult[name] = { path: hookPaths[name], status: res.status };
  }

  const paths = resolveSyncPaths(livePath);

  let snapshotAction: SyncInitResult["snapshotAction"];
  if (!fs.existsSync(paths.sharedPath) && fs.existsSync(paths.livePath)) {
    syncPush({ dbPath: paths.livePath });
    snapshotAction = "created";
  } else if (fs.existsSync(paths.sharedPath)) {
    snapshotAction = "existing_shared";
  } else {
    snapshotAction = "no_live_db";
  }

  return {
    repoRoot: root,
    relDir,
    relDbPath,
    hooksDirNote: hooksPathConfig === undefined ? "не задан (Git default)" : JSON.stringify(hooksPathConfig),
    hooks: hooksResult,
    gitignoreStatus: gitignoreRes.status,
    gitattributesStatus: gitattributesRes.status,
    snapshotAction,
    sharedPath: paths.sharedPath,
  };
}

/**
 * Remove megamemory sync hooks and managed blocks in `.gitignore`/`.gitattributes` without touching DB files.
 * @param repoPath Path inside the git repository.
 * @returns Summary of removed items.
 */
export function syncUninstall(repoPath: string): SyncUninstallResult {
  const repoDir = nearestExistingDir(repoPath);
  const root = runGit(repoDir, ["rev-parse", "--show-toplevel"])!;

  const hooks = {} as Record<SyncHookName, "removed" | "absent">;
  for (const name of HOOK_NAMES) {
    const hookPath = resolveValidatedHookPath(root, name);
    const res = removeBlock(hookPath, makeHookSpec(name));
    hooks[name] = res.status;
  }

  const gitignoreRes = removeBlock(path.join(root, ".gitignore"), buildGitignoreSpec());
  const gitattributesRes = removeBlock(path.join(root, ".gitattributes"), buildGitattributesSpec());

  return {
    repoRoot: root,
    hooks,
    gitignoreStatus: gitignoreRes.status,
    gitattributesStatus: gitattributesRes.status,
  };
}

/**
 * Read-only inspection of sync hooks, baked paths, and repository managed blocks for `megamemory sync status`.
 * @param repoPath Path inside the git repository.
 * @returns Inspection result without modifying any file.
 */
export function inspectSyncHooks(repoPath: string): SyncHooksInspection {
  let root: string | undefined;
  try {
    root = runGit(nearestExistingDir(repoPath), ["rev-parse", "--show-toplevel"]);
  } catch {
    return { inRepo: false, hooks: {}, gitignoreBlock: false, gitattributesBlock: false };
  }
  if (!root) {
    return { inRepo: false, hooks: {}, gitignoreBlock: false, gitattributesBlock: false };
  }

  const hooksPath = runGit(root, ["config", "--get", "core.hooksPath"], true);
  const hooks: SyncHooksInspection["hooks"] = {};
  for (const name of HOOK_NAMES) {
    try {
      const hookPath = resolveValidatedHookPath(root, name);
      const st = checkSafeFilePath(hookPath, "megamemory sync");
      const bytes = st ? fs.readFileSync(hookPath) : Buffer.alloc(0);
      const block = readBlock(bytes, makeHookSpec(name));
      if (!block) {
        hooks[name] = {
          path: hookPath,
          installed: false,
          executable: st ? (st.mode & 0o111) !== 0 : false,
        };
        continue;
      }
      const parsed = parseManagedHookBody(block.body, name === "post-checkout");
      const bakedNode = parsed?.node;
      const bakedEntry = parsed?.entry;
      const bakedDb = parsed?.db;
      hooks[name] = {
        path: hookPath,
        installed: true,
        executable: st ? (st.mode & 0o111) !== 0 : false,
        outdated: parsed?.format === "legacy",
        bakedNode,
        bakedEntry,
        bakedDb,
        missingNode: bakedNode ? !fs.existsSync(bakedNode) : undefined,
        missingEntry: bakedEntry ? !fs.existsSync(bakedEntry) : undefined,
        missingDb: bakedDb ? !fs.existsSync(path.resolve(root, bakedDb)) : undefined,
      };
    } catch {
      hooks[name] = { path: name, installed: false, executable: false };
    }
  }

  let gitignoreBlock = false;
  try {
    const gi = path.join(root, ".gitignore");
    if (fs.existsSync(gi)) gitignoreBlock = readBlock(fs.readFileSync(gi), buildGitignoreSpec()) !== undefined;
  } catch {
    gitignoreBlock = false;
  }

  let gitattributesBlock = false;
  try {
    const ga = path.join(root, ".gitattributes");
    if (fs.existsSync(ga)) gitattributesBlock = readBlock(fs.readFileSync(ga), buildGitattributesSpec()) !== undefined;
  } catch {
    gitattributesBlock = false;
  }

  return {
    inRepo: true,
    repoRoot: root,
    hooksPath,
    hooks,
    gitignoreBlock,
    gitattributesBlock,
  };
}
