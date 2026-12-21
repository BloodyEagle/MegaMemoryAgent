import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkForeignSh,
  checkSafeFilePath,
  readBlock,
  removeBlock,
  upsertBlock,
  type ManagedBlockSpec,
} from "./managed-block.js";
import { resolveSyncPaths, syncPush } from "./sync.js";

const SYNC_START_MARKER = "# >>> megamemory:sync";
const SYNC_END_MARKER = "# <<< megamemory:sync";
const HOOK_NAMES = ["post-merge", "post-rewrite", "post-checkout"] as const;
export type SyncHookName = (typeof HOOK_NAMES)[number];

const GITIGNORE_SPEC: ManagedBlockSpec = {
  startMarker: SYNC_START_MARKER,
  endMarker: SYNC_END_MARKER,
  body: ["!.megamemory/", ".megamemory/*", "!.megamemory/shared.db"].join("\n"),
  eolMode: "preserve",
  errorPrefix: "megamemory sync",
};

const GITATTRIBUTES_SPEC: ManagedBlockSpec = {
  startMarker: SYNC_START_MARKER,
  endMarker: SYNC_END_MARKER,
  body: ".megamemory/shared.db binary",
  eolMode: "preserve",
  errorPrefix: "megamemory sync",
};

export interface SyncInitOptions {
  repoPath: string;
  dbPath?: string;
  nodeExecPath?: string;
  entryPoint?: string;
}

export interface SyncInitResult {
  repoRoot: string;
  hooksDirNote: string;
  hooks: Record<SyncHookName, { path: string; status: "installed" | "already_present" }>;
  gitignoreStatus: "installed" | "already_present";
  gitattributesStatus: "installed" | "already_present";
  snapshotAction: "created" | "existing_shared" | "no_live_db";
  sharedPath: string;
}

export interface SyncUninstallResult {
  repoRoot: string;
  hooks: Record<SyncHookName, "removed" | "absent">;
  gitignoreStatus: "removed" | "absent";
  gitattributesStatus: "removed" | "absent";
}

export interface SyncHooksInspection {
  inRepo: boolean;
  repoRoot?: string;
  hooksPath?: string;
  hooks: Partial<Record<SyncHookName, { path: string; installed: boolean; executable: boolean }>>;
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

function escapeShDoubleQuoted(value: string): string {
  return value.replace(/\\/g, "/").replace(/(["$`])/g, "\\$1");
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

function buildHookBody(name: SyncHookName, nodeExecPath: string, entryPoint: string): string {
  const nodePosix = escapeShDoubleQuoted(nodeExecPath);
  const entryPosix = escapeShDoubleQuoted(entryPoint);
  const cmd = `"${nodePosix}" "${entryPosix}" sync pull --quiet < /dev/null || echo "megamemory: sync pull не удался — выполни megamemory sync pull" >&2`;
  if (name === "post-checkout") {
    return `if [ "$3" = "1" ]; then\n  ${cmd}\nfi`;
  }
  return cmd;
}

function makeHookSpec(name: SyncHookName, nodeExecPath?: string, entryPoint?: string): ManagedBlockSpec {
  const body = nodeExecPath && entryPoint ? buildHookBody(name, nodeExecPath, entryPoint) : "";
  const isCheckout = name === "post-checkout";
  const singleLinePattern = /^".+" ".+" sync pull --quiet < \/dev\/null \|\| echo "megamemory: sync pull не удался — выполни megamemory sync pull" >&2$/;
  const checkoutPattern = /^if \[ "\$3" = "1" \]; then\n  ".+" ".+" sync pull --quiet < \/dev\/null \|\| echo "megamemory: sync pull не удался — выполни megamemory sync pull" >&2\nfi$/;
  return {
    startMarker: SYNC_START_MARKER,
    endMarker: SYNC_END_MARKER,
    body,
    header: "#!/bin/sh\n",
    executable: true,
    eolMode: "lf",
    errorPrefix: "megamemory sync",
    foreignShError: `megamemory sync: чужой ${name} должен иметь POSIX sh shebang с LF, без BOM; файл не изменён.`,
    validateBody: (normalized) => (isCheckout ? checkoutPattern.test(normalized) : singleLinePattern.test(normalized)),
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

function verifyGitIgnoreRules(repoRoot: string): void {
  const sharedIgnored = isIgnoredByGit(repoRoot, ".megamemory/shared.db");
  const liveIgnored = isIgnoredByGit(repoRoot, ".megamemory/knowledge.db");
  const baseIgnored = isIgnoredByGit(repoRoot, ".megamemory/base.db");
  const backupIgnored = isIgnoredByGit(repoRoot, ".megamemory/backups/pre-sync-check.db");

  const problems: string[] = [];
  if (sharedIgnored) problems.push(".megamemory/shared.db игнорируется (должен отслеживаться git)");
  if (!liveIgnored) problems.push(".megamemory/knowledge.db не игнорируется");
  if (!baseIgnored) problems.push(".megamemory/base.db не игнорируется");
  if (!backupIgnored) problems.push(".megamemory/backups/ не игнорируется");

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
 * @returns Summary of installed blocks, hooks, and snapshot action.
 */
export function syncInit(options: SyncInitOptions): SyncInitResult {
  const repoDir = path.resolve(options.repoPath);
  const root = runGit(repoDir, ["rev-parse", "--show-toplevel"])!;
  const nodeExec = options.nodeExecPath ?? process.execPath;
  const entry = resolveSyncEntryPoint(options.entryPoint);

  if (!fs.existsSync(entry)) {
    throw new Error(
      `megamemory sync init: не найден исполняемый entry point ${entry}. `
      + "Сначала собери пакет (npm run build) или переустанови @bloodyeagle/megamemory.",
    );
  }

  const hooksPathConfig = runGit(root, ["config", "--get", "core.hooksPath"], true);
  const hookPaths: Record<SyncHookName, string> = {
    "post-merge": resolveValidatedHookPath(root, "post-merge"),
    "post-rewrite": resolveValidatedHookPath(root, "post-rewrite"),
    "post-checkout": resolveValidatedHookPath(root, "post-checkout"),
  };

  // Pre-validate all target files before writing anything so a failure leaves the repo untouched.
  const gitignorePath = path.join(root, ".gitignore");
  const gitattributesPath = path.join(root, ".gitattributes");
  checkSafeFilePath(gitignorePath, "megamemory sync");
  checkSafeFilePath(gitattributesPath, "megamemory sync");

  for (const name of HOOK_NAMES) {
    const spec = makeHookSpec(name, nodeExec, entry);
    const p = hookPaths[name];
    const st = checkSafeFilePath(p, "megamemory sync");
    const bytes = st ? fs.readFileSync(p) : Buffer.alloc(0);
    const existing = readBlock(bytes, spec);
    if (!existing) {
      checkForeignSh(bytes, spec.foreignShError);
    }
  }

  const gitignoreRes = upsertBlock(gitignorePath, GITIGNORE_SPEC);
  verifyGitIgnoreRules(root);
  const gitattributesRes = upsertBlock(gitattributesPath, GITATTRIBUTES_SPEC);

  const hooksResult = {} as Record<SyncHookName, { path: string; status: "installed" | "already_present" }>;
  for (const name of HOOK_NAMES) {
    const spec = makeHookSpec(name, nodeExec, entry);
    const res = upsertBlock(hookPaths[name], spec);
    hooksResult[name] = { path: hookPaths[name], status: res.status };
  }

  const livePath = options.dbPath
    ? path.resolve(options.dbPath)
    : path.join(root, ".megamemory", "knowledge.db");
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
  const repoDir = path.resolve(repoPath);
  const root = runGit(repoDir, ["rev-parse", "--show-toplevel"])!;

  const hooks = {} as Record<SyncHookName, "removed" | "absent">;
  for (const name of HOOK_NAMES) {
    const hookPath = resolveValidatedHookPath(root, name);
    const res = removeBlock(hookPath, makeHookSpec(name));
    hooks[name] = res.status;
  }

  const gitignoreRes = removeBlock(path.join(root, ".gitignore"), GITIGNORE_SPEC);
  const gitattributesRes = removeBlock(path.join(root, ".gitattributes"), GITATTRIBUTES_SPEC);

  return {
    repoRoot: root,
    hooks,
    gitignoreStatus: gitignoreRes.status,
    gitattributesStatus: gitattributesRes.status,
  };
}

/**
 * Read-only inspection of sync hooks and repository managed blocks for `megamemory sync status`.
 * @param repoPath Path inside the git repository.
 * @returns Inspection result without modifying any file.
 */
export function inspectSyncHooks(repoPath: string): SyncHooksInspection {
  let root: string | undefined;
  try {
    root = runGit(path.resolve(repoPath), ["rev-parse", "--show-toplevel"]);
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
      hooks[name] = {
        path: hookPath,
        installed: block !== undefined,
        executable: st ? (st.mode & 0o111) !== 0 : false,
      };
    } catch {
      hooks[name] = { path: name, installed: false, executable: false };
    }
  }

  let gitignoreBlock = false;
  try {
    const gi = path.join(root, ".gitignore");
    if (fs.existsSync(gi)) gitignoreBlock = readBlock(fs.readFileSync(gi), GITIGNORE_SPEC) !== undefined;
  } catch {
    gitignoreBlock = false;
  }

  let gitattributesBlock = false;
  try {
    const ga = path.join(root, ".gitattributes");
    if (fs.existsSync(ga)) gitattributesBlock = readBlock(fs.readFileSync(ga), GITATTRIBUTES_SPEC) !== undefined;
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
