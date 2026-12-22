import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  hooksConfigFileFor,
  readProjectHooksConfig,
  SYNC_HOOK_GROUPS,
  writeProjectHooksConfig,
  type ProjectHooksConfig,
  type SyncHookGroup,
} from "./hooks-config.js";
import {
  checkSafeFilePath,
  readBlock,
  removeBlock,
  upsertBlock,
  validateBlockTarget,
  type ManagedBlockSpec,
} from "./managed-block.js";
import { resolveSyncPaths, syncPush } from "./sync.js";

const LEGACY_SYNC_START_MARKER = "# >>> megamemory:sync";
const LEGACY_SYNC_END_MARKER = "# <<< megamemory:sync";
const MERGE_HOOK_NAMES = ["post-merge", "post-rewrite", "post-checkout"] as const;
const ALL_SYNC_GIT_HOOKS = ["pre-commit", "post-merge", "post-rewrite", "post-checkout", "pre-push"] as const;

export type SyncGitHookName = (typeof ALL_SYNC_GIT_HOOKS)[number];
export type SyncHookName = (typeof MERGE_HOOK_NAMES)[number];

export const GROUP_GIT_HOOKS: Readonly<Record<SyncHookGroup, readonly SyncGitHookName[]>> = Object.freeze({
  save: ["pre-commit"],
  merge: ["post-merge", "post-rewrite", "post-checkout"],
  push: ["pre-push"],
});

export interface SyncInitOptions {
  repoPath?: string;
  dbPath?: string;
  nodeExecPath?: string;
  entryPoint?: string;
  /**
   * Which sync hook groups to enable during `sync init`:
   * - `"preserve"` (default): keep current `megamemory.config.json` (all `false` on a new project — default-off).
   * - explicit array (e.g. `["save", "merge", "push"]`, or `[]` for `--hooks=none`): enable listed groups and disable the rest.
   */
  hooks?: SyncHookGroup[] | "preserve";
}

export interface SyncInitResult {
  repoRoot: string;
  relDir: string;
  relDbPath: string;
  hooksDirNote: string;
  enabledGroups: SyncHookGroup[];
  hooks: Partial<Record<SyncGitHookName, { path: string; status: "installed" | "updated" | "already_present" | "removed" | "absent" }>>;
  gitignoreStatus: "installed" | "updated" | "already_present";
  gitattributesStatus: "installed" | "updated" | "already_present";
  snapshotAction: "created" | "existing_shared" | "no_live_db";
  sharedPath: string;
}

export interface SyncUninstallResult {
  repoRoot: string;
  relDir: string;
  hooks: Partial<Record<SyncGitHookName, "removed" | "absent">>;
  gitignoreStatus: "removed" | "absent";
  gitattributesStatus: "removed" | "absent";
}

export interface SyncHookHealth {
  path: string;
  installed: boolean;
  executable: boolean;
  legacyBlock?: boolean;
  outdated?: boolean;
  bakedNode?: string;
  bakedEntry?: string;
  bakedDb?: string;
  missingNode?: boolean;
  missingEntry?: boolean;
  missingDb?: boolean;
}

export interface SyncHookGroupInspection {
  group: SyncHookGroup;
  configured: boolean;
  installed: boolean;
  partiallyInstalled: boolean;
  legacyBlock: boolean;
  mismatch: "none" | "block_without_config" | "config_without_block";
  hooks: Partial<Record<SyncGitHookName, SyncHookHealth>>;
}

export interface ProjectHooksInspection {
  inRepo: boolean;
  repoRoot?: string;
  relDir?: string;
  relDbPath?: string;
  dbPath?: string;
  configPath?: string;
  configExists: boolean;
  configError?: string;
  config: ProjectHooksConfig;
  hooksPath?: string;
  groups: Record<SyncHookGroup, SyncHookGroupInspection>;
  hooks: Partial<Record<SyncGitHookName, SyncHookHealth>>;
  gitignoreBlock: boolean;
  gitattributesBlock: boolean;
}

export type SyncHooksInspection = ProjectHooksInspection;

export interface ApplyProjectSyncHooksOptions {
  repoPath?: string;
  dbPath?: string;
  enable?: SyncHookGroup[];
  disable?: SyncHookGroup[];
  requireSyncConfigured?: boolean;
  nodeExecPath?: string;
  entryPoint?: string;
  /** When false and only disabling, avoid creating `.megamemory/` if neither dir nor config exists. */
  createConfigDir?: boolean;
}

export interface ApplyProjectSyncHooksResult {
  repoRoot: string;
  relDir: string;
  relDbPath: string;
  dbPath: string;
  configPath: string;
  hooksDirNote: string;
  config: ProjectHooksConfig;
  hooks: Partial<Record<SyncGitHookName, { path: string; status: "installed" | "updated" | "already_present" | "removed" | "absent" }>>;
  warnings: string[];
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

function assertSafeMarkerRelDir(relDir: string, errorPrefix: string): void {
  // eslint-disable-next-line no-control-regex
  if (/[\r\n\u0000-\u001f\u007f]/.test(relDir)) {
    throw new Error(
      `${errorPrefix}: относительный путь каталога базы содержит управляющие символы (${JSON.stringify(relDir)}); ничего не изменено.`,
    );
  }
}

interface LegacyTextBlock {
  start: number;
  end: number;
  origin: "created" | "empty" | "append" | "append-lf";
  eol: "\n" | "\r\n";
  body: string;
}

const DEFAULT_MANAGED_SUFFIX = " (managed block — не править вручную)";

/**
 * Find a legacy v2.16.0 `# >>> megamemory:sync` block without colliding with scoped
 * `# >>> megamemory:sync:<relDir>` markers (whose prefix is also `# >>> megamemory:sync`).
 */
function findLegacySyncTextBlock(
  bytes: Buffer,
  extractRelDir: (body: string) => string | null,
): (LegacyTextBlock & { relDir: string }) | undefined {
  const openBase = `${LEGACY_SYNC_START_MARKER}${DEFAULT_MANAGED_SUFFIX}`;
  const openBuf = Buffer.from(openBase, "utf8");
  let searchFrom = 0;
  while (searchFrom < bytes.length) {
    const idx = bytes.indexOf(openBuf, searchFrom);
    if (idx === -1) return undefined;
    searchFrom = idx + openBuf.length;
    if (idx > 0 && bytes[idx - 1] !== 10) continue;

    const afterOpen = idx + openBuf.length;
    let eol: "\n" | "\r\n";
    if (bytes[afterOpen] === 13 && bytes[afterOpen + 1] === 10) eol = "\r\n";
    else if (bytes[afterOpen] === 10) eol = "\n";
    else continue;

    const endBuf = Buffer.from(`${LEGACY_SYNC_END_MARKER}${eol}`, "utf8");
    const beginLen = openBuf.length + eol.length;
    let endSearch = idx + beginLen;
    let stop = -1;
    while (endSearch < bytes.length) {
      const candidate = bytes.indexOf(endBuf, endSearch);
      if (candidate === -1) break;
      const prevOk = eol === "\r\n"
        ? candidate >= 2 && bytes[candidate - 2] === 13 && bytes[candidate - 1] === 10
        : candidate >= 1 && bytes[candidate - 1] === 10;
      if (prevOk) {
        stop = candidate;
        break;
      }
      endSearch = candidate + 1;
    }
    if (stop === -1) return undefined;

    const inside = bytes.subarray(idx + beginLen, stop).toString("utf8");
    const originRe = eol === "\r\n"
      ? /^# megamemory:origin=(created|empty|append|append-lf)\r\n/
      : /^# megamemory:origin=(created|empty|append|append-lf)\n/;
    const match = inside.match(originRe);
    if (!match) return undefined;
    const origin = match[1] as LegacyTextBlock["origin"];
    const rawBody = inside.slice(match[0].length);
    const body = (eol === "\r\n" ? rawBody.replace(/\r\n/g, "\n") : rawBody).replace(/\n$/, "");
    const relDir = extractRelDir(body);
    if (!relDir) return undefined;

    return { start: idx, end: stop + endBuf.length, origin, eol, body, relDir };
  }
  return undefined;
}

function removeLegacySyncTextBlockIfMatches(
  filePath: string,
  extractRelDir: (body: string) => string | null,
  relDir: string,
): boolean {
  if (!fs.existsSync(filePath)) return false;
  const bytes = fs.readFileSync(filePath);
  const block = findLegacySyncTextBlock(bytes, extractRelDir);
  if (!block || block.relDir !== relDir) return false;

  let filePrefix = bytes.subarray(0, block.start);
  const suffix = bytes.subarray(block.end);
  if (block.origin === "append-lf") {
    filePrefix = filePrefix.subarray(0, filePrefix.length - Buffer.byteLength(block.eol));
  }
  if ((block.origin === "created" || block.origin === "empty") && suffix.length === 0) {
    if (block.origin === "created") fs.unlinkSync(filePath);
    else fs.writeFileSync(filePath, Buffer.alloc(0));
  } else {
    fs.writeFileSync(filePath, Buffer.concat([filePrefix, suffix]));
  }
  return true;
}

function buildGitignoreSpec(relDir: string): ManagedBlockSpec {
  const body = [`!${relDir}/`, `${relDir}/*`, `!${relDir}/shared.db`].join("\n");
  return {
    startMarker: `# >>> megamemory:sync:${relDir}`,
    endMarker: `# <<< megamemory:sync:${relDir}`,
    body,
    eolMode: "preserve",
    errorPrefix: "megamemory sync",
    validateBody: (normalized) => normalized === body,
  };
}

function parseLegacyGitignoreRelDir(body: string): string | null {
  const m = body.match(/^!(.+)\/\n(.+)\/\*\n!(.+)\/shared\.db$/);
  if (!m || m[1] !== m[2] || m[1] !== m[3]) return null;
  return m[1];
}

function buildGitattributesSpec(relDir: string): ManagedBlockSpec {
  const body = `${relDir}/shared.db binary`;
  return {
    startMarker: `# >>> megamemory:sync:${relDir}`,
    endMarker: `# <<< megamemory:sync:${relDir}`,
    body,
    eolMode: "preserve",
    errorPrefix: "megamemory sync",
    validateBody: (normalized) => normalized === body,
  };
}

function parseLegacyGitattributesRelDir(body: string): string | null {
  const m = body.match(/^(.+)\/shared\.db binary$/);
  return m ? m[1] : null;
}

function readLegacyBlockIfMatchesRelDir(
  filePath: string,
  extractRelDir: (body: string) => string | null,
  relDir: string,
): boolean {
  if (!fs.existsSync(filePath)) return false;
  const bytes = fs.readFileSync(filePath);
  const block = findLegacySyncTextBlock(bytes, extractRelDir);
  return block !== undefined && block.relDir === relDir;
}

function migrateLegacyTextBlockInPlace(
  filePath: string,
  newSpec: ManagedBlockSpec,
  extractRelDir: (body: string) => string | null,
  relDir: string,
): boolean {
  if (!fs.existsSync(filePath)) return false;
  const bytes = fs.readFileSync(filePath);
  const block = findLegacySyncTextBlock(bytes, extractRelDir);
  if (!block || block.relDir !== relDir) return false;

  const startSuffix = newSpec.startSuffix ?? DEFAULT_MANAGED_SUFFIX;
  const eol = block.eol;
  const bodyLines = newSpec.body.length > 0 ? `${newSpec.body.replace(/\n/g, eol)}${eol}` : "";
  const rendered = `${newSpec.startMarker}${startSuffix}${eol}# megamemory:origin=${block.origin}${eol}${bodyLines}${newSpec.endMarker}${eol}`;
  const updated = Buffer.concat([
    bytes.subarray(0, block.start),
    Buffer.from(rendered, "utf8"),
    bytes.subarray(block.end),
  ]);
  fs.writeFileSync(filePath, updated);
  return true;
}

/**
 * Build POSIX sh body for a per-project sync hook group (`save`, `merge`, `push`).
 * @param group Sync hook group.
 * @param gitHookName Target git hook file name.
 * @param nodeExecPath Absolute path to the Node executable.
 * @param entryPoint Absolute path to the CLI entry point (`dist/index.js`).
 * @param relDbPath Relative POSIX path to `knowledge.db` from `repoRoot`.
 * @returns Normalized LF sh lines (without markers or trailing newline).
 */
export function buildGroupHookBody(
  group: SyncHookGroup,
  gitHookName: SyncGitHookName,
  nodeExecPath: string,
  entryPoint: string,
  relDbPath: string,
): string {
  const nodePosix = escapeShDoubleQuoted(nodeExecPath);
  const entryPosix = escapeShDoubleQuoted(entryPoint);
  const dbPosix = escapeShDoubleQuoted(relDbPath);

  if (group === "merge") {
    const lines = [
      `if [ -x "${nodePosix}" ] && [ -f "${entryPosix}" ]; then`,
      `  "${nodePosix}" "${entryPosix}" sync hook-run merge --db "${dbPosix}" < /dev/null || echo "megamemory: sync pull не удался — выполни megamemory sync pull" >&2`,
      "else",
      '  echo "megamemory: хук merge не запущен — устарели запечённые пути, повтори megamemory hooks enable merge" >&2',
      "fi",
    ];
    if (gitHookName === "post-checkout") {
      return ['if [ "$3" = "1" ]; then', ...lines.map((l) => `  ${l}`), "fi"].join("\n");
    }
    return lines.join("\n");
  }

  return [
    `if [ -x "${nodePosix}" ] && [ -f "${entryPosix}" ]; then`,
    `  "${nodePosix}" "${entryPosix}" sync hook-run ${group} --db "${dbPosix}" < /dev/null`,
    "  mm_rc=$?",
    '  if [ "$mm_rc" -ne 0 ]; then',
    '    exit "$mm_rc"',
    "  fi",
    "else",
    `  echo "megamemory: хук ${group} не запущен — устарели запечённые пути, повтори megamemory hooks enable ${group}" >&2`,
    "fi",
  ].join("\n");
}

interface ParsedHookBody {
  format: "current" | "legacy";
  node: string;
  entry: string;
  db?: string;
}

function parseManagedGroupHookBody(
  group: SyncHookGroup,
  gitHookName: SyncGitHookName,
  normalized: string,
): ParsedHookBody | null {
  let inner = normalized;
  if (gitHookName === "post-checkout") {
    const m = inner.match(/^if \[ "\$3" = "1" \]; then\n([\s\S]+)\nfi$/);
    if (!m) return null;
    const rawLines = m[1].split("\n");
    if (!rawLines.every((line) => line.startsWith("  "))) return null;
    inner = rawLines.map((line) => line.slice(2)).join("\n");
  }

  if (group === "merge") {
    const currentMatch = inner.match(
      /^if \[ -x "((?:\\.|[^"\\])+)" \] && \[ -f "((?:\\.|[^"\\])+)" \]; then\n  "((?:\\.|[^"\\])+)" "((?:\\.|[^"\\])+)" sync hook-run merge --db "((?:\\.|[^"\\])+)" < \/dev\/null \|\| echo "megamemory: sync pull не удался — выполни megamemory sync pull" >&2\nelse\n  echo "megamemory: хук merge не запущен — устарели запечённые пути, повтори megamemory hooks enable merge" >&2\nfi$/,
    );
    if (currentMatch && currentMatch[1] === currentMatch[3] && currentMatch[2] === currentMatch[4]) {
      return {
        format: "current",
        node: unescapeShDoubleQuoted(currentMatch[1]),
        entry: unescapeShDoubleQuoted(currentMatch[2]),
        db: unescapeShDoubleQuoted(currentMatch[5]),
      };
    }
    return null;
  }

  const pattern = new RegExp(
    `^if \\[ -x "((?:\\\\.|[^"\\\\])+)" \\] && \\[ -f "((?:\\\\.|[^"\\\\])+)" \\]; then\\n`
    + `  "((?:\\\\.|[^"\\\\])+)" "((?:\\\\.|[^"\\\\])+)" sync hook-run ${group} --db "((?:\\\\.|[^"\\\\])+)" < \\/dev\\/null\\n`
    + `  mm_rc=\\$\\?\\n`
    + `  if \\[ "\\$mm_rc" -ne 0 \\]; then\\n`
    + `    exit "\\$mm_rc"\\n`
    + `  fi\\n`
    + `else\\n`
    + `  echo "megamemory: хук ${group} не запущен — устарели запечённые пути, повтори megamemory hooks enable ${group}" >&2\\n`
    + `fi$`,
  );
  const match = inner.match(pattern);
  if (match && match[1] === match[3] && match[2] === match[4]) {
    return {
      format: "current",
      node: unescapeShDoubleQuoted(match[1]),
      entry: unescapeShDoubleQuoted(match[2]),
      db: unescapeShDoubleQuoted(match[5]),
    };
  }
  return null;
}

function parseLegacySyncHookBody(normalized: string, isCheckout: boolean): ParsedHookBody | null {
  let inner = normalized;
  if (isCheckout) {
    const m = inner.match(/^if \[ "\$3" = "1" \]; then\n([\s\S]+)\nfi$/);
    if (!m) return null;
    const rawLines = m[1].split("\n");
    if (!rawLines.every((line) => line.startsWith("  "))) return null;
    inner = rawLines.map((line) => line.slice(2)).join("\n");
  }

  // Legacy v2.16.0 (Plan 44 S4e) format with --db "<db>".
  const v216Match = inner.match(
    /^if \[ -x "((?:\\.|[^"\\])+)" \] && \[ -f "((?:\\.|[^"\\])+)" \]; then\n  "((?:\\.|[^"\\])+)" "((?:\\.|[^"\\])+)" sync pull --quiet --db "((?:\\.|[^"\\])+)" < \/dev\/null \|\| echo "megamemory: sync pull не удался — выполни megamemory sync pull" >&2\nelse\n  echo "megamemory: sync не запущен — устарели запечённые пути, повтори megamemory sync init" >&2\nfi$/,
  );
  if (v216Match && v216Match[1] === v216Match[3] && v216Match[2] === v216Match[4]) {
    return {
      format: "legacy",
      node: unescapeShDoubleQuoted(v216Match[1]),
      entry: unescapeShDoubleQuoted(v216Match[2]),
      db: unescapeShDoubleQuoted(v216Match[5]),
    };
  }

  // Legacy pre-S4e managed hook format (without --db).
  const preS4eMatch = inner.match(
    /^"((?:\\.|[^"\\])+)" "((?:\\.|[^"\\])+)" sync pull --quiet < \/dev\/null \|\| echo "megamemory: sync pull не удался — выполни megamemory sync pull" >&2$/,
  );
  if (preS4eMatch) {
    return {
      format: "legacy",
      node: unescapeShDoubleQuoted(preS4eMatch[1]),
      entry: unescapeShDoubleQuoted(preS4eMatch[2]),
    };
  }

  return null;
}

function legacyHookMatchesRelDb(parsed: ParsedHookBody, relDbPath: string): boolean {
  if (parsed.db !== undefined) return parsed.db === relDbPath;
  return relDbPath === ".megamemory/knowledge.db";
}

function makeGroupHookSpec(
  group: SyncHookGroup,
  gitHookName: SyncGitHookName,
  relDir: string,
  nodeExecPath?: string,
  entryPoint?: string,
  relDbPath?: string,
): ManagedBlockSpec {
  const body = nodeExecPath && entryPoint && relDbPath
    ? buildGroupHookBody(group, gitHookName, nodeExecPath, entryPoint, relDbPath)
    : "";
  return {
    startMarker: `# >>> megamemory:hook:${group}:${relDir}`,
    endMarker: `# <<< megamemory:hook:${group}:${relDir}`,
    body,
    header: "#!/bin/sh\n",
    executable: true,
    eolMode: "lf",
    errorPrefix: "megamemory hooks",
    foreignShError: `megamemory hooks: чужой ${gitHookName} должен иметь POSIX sh shebang с LF, без BOM; файл не изменён.`,
    validateBody: (normalized) => parseManagedGroupHookBody(group, gitHookName, normalized) !== null,
  };
}

function makeLegacyMergeHookSpec(gitHookName: SyncHookName): ManagedBlockSpec {
  const isCheckout = gitHookName === "post-checkout";
  return {
    startMarker: LEGACY_SYNC_START_MARKER,
    endMarker: LEGACY_SYNC_END_MARKER,
    body: "",
    header: "#!/bin/sh\n",
    executable: true,
    eolMode: "lf",
    errorPrefix: "megamemory sync",
    foreignShError: `megamemory sync: чужой ${gitHookName} должен иметь POSIX sh shebang с LF, без BOM; файл не изменён.`,
    validateBody: (normalized) => parseLegacySyncHookBody(normalized, isCheckout) !== null,
  };
}

function resolveValidatedHookPath(root: string, hookName: SyncGitHookName, errorPrefix = "megamemory sync"): string {
  const hook = runGit(root, ["rev-parse", "--path-format=absolute", "--git-path", `hooks/${hookName}`])!;
  const lexicalHook = runGit(root, ["rev-parse", "--git-path", `hooks/${hookName}`])!;
  checkSafeFilePath(path.resolve(root, lexicalHook), errorPrefix);
  const configuredPath = runGit(root, ["config", "--path", "--get", "core.hooksPath"], true);
  if (configuredPath !== undefined) {
    checkSafeFilePath(path.resolve(root, configuredPath, hookName), errorPrefix);
  }
  checkSafeFilePath(hook, errorPrefix);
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
  const configRel = `${relDir}/megamemory.config.json`;
  const backupRel = `${relDir}/backups/pre-sync-check.db`;

  const sharedIgnored = isIgnoredByGit(repoRoot, sharedRel);
  const liveIgnored = isIgnoredByGit(repoRoot, liveRel);
  const baseIgnored = isIgnoredByGit(repoRoot, baseRel);
  const configIgnored = isIgnoredByGit(repoRoot, configRel);
  const backupIgnored = isIgnoredByGit(repoRoot, backupRel);

  const problems: string[] = [];
  if (sharedIgnored) problems.push(`${sharedRel} игнорируется (должен отслеживаться git)`);
  if (!liveIgnored) problems.push(`${liveRel} не игнорируется`);
  if (!baseIgnored) problems.push(`${baseRel} не игнорируется`);
  if (!configIgnored) problems.push(`${configRel} не игнорируется`);
  if (!backupIgnored) problems.push(`${relDir}/backups/ не игнорируется`);

  if (problems.length > 0) {
    throw new Error(
      `megamemory sync init: правила .gitignore конфликтуют с sync (${problems.join("; ")}). `
      + `Перенеси управляемый блок '# >>> megamemory:sync:${relDir}' в конец .gitignore и повтори megamemory sync init.`,
    );
  }
}

interface ResolvedProjectContext {
  root: string;
  livePath: string;
  dbDir: string;
  relDir: string;
  relDbPath: string;
  liveFileName: string;
}

function resolveProjectContext(
  options: { repoPath?: string; dbPath?: string },
  errorPrefix: string,
): ResolvedProjectContext {
  const repoProbeDir = options.repoPath
    ? nearestExistingDir(options.repoPath)
    : options.dbPath
      ? nearestExistingDir(path.dirname(path.resolve(options.dbPath)))
      : nearestExistingDir(process.cwd());
  const root = runGit(repoProbeDir, ["rev-parse", "--show-toplevel"])!;

  const livePath = options.dbPath
    ? path.resolve(options.dbPath)
    : path.join(options.repoPath ? root : process.cwd(), ".megamemory", "knowledge.db");

  const dbDir = path.dirname(livePath);
  const relDir = relativeInsideRoot(root, dbDir);
  if (relDir === null) {
    throw new Error(
      `${errorPrefix}: каталог базы (${dbDir}) находится вне рабочего дерева git (${root}). `
      + "Снимок shared.db невозможно отследить в этом репозитории; ничего не изменено.",
    );
  }
  if (relDir === "" || relDir === ".") {
    throw new Error(
      `${errorPrefix}: база не может лежать прямо в корне репозитория (${root}). `
      + "Размести её в подкаталоге (например, .megamemory/knowledge.db); ничего не изменено.",
    );
  }
  assertSafeMarkerRelDir(relDir, errorPrefix);
  const liveFileName = path.basename(livePath);
  const relDbPath = `${relDir}/${liveFileName}`;
  return { root, livePath, dbDir, relDir, relDbPath, liveFileName };
}

function hasSyncConfiguredForProject(root: string, relDir: string): boolean {
  const giPath = path.join(root, ".gitignore");
  if (fs.existsSync(giPath)) {
    try {
      const bytes = fs.readFileSync(giPath);
      if (readBlock(bytes, buildGitignoreSpec(relDir)) !== undefined) return true;
      const legacy = findLegacySyncTextBlock(bytes, parseLegacyGitignoreRelDir);
      if (legacy && legacy.relDir === relDir) return true;
    } catch {
      // ignore unreadable/damaged gitignore here; tracked shared.db check below still runs
    }
  }
  return isTrackedByGit(root, path.join(root, relDir, "shared.db"));
}

/**
 * Enable and/or disable per-project sync git hooks (`save`, `merge`, `push`) in `.git/hooks/*`
 * and persist the per-project toggle in `<dbDir>/megamemory.config.json`.
 * Validates all target hook files before writing any file.
 * @param options Target repo/db and hook group lists.
 * @returns Resulting hook statuses and updated project hooks config.
 */
export function applyProjectSyncHooks(options: ApplyProjectSyncHooksOptions): ApplyProjectSyncHooksResult {
  const enableSet = new Set<SyncHookGroup>(options.enable ?? []);
  const disableSet = new Set<SyncHookGroup>(options.disable ?? []);
  for (const g of enableSet) {
    if (disableSet.has(g)) {
      throw new Error(`megamemory hooks: группа "${g}" одновременно указана в enable и disable.`);
    }
  }

  const ctx = resolveProjectContext(options, "megamemory hooks");
  const nodeExec = options.nodeExecPath ?? process.execPath;
  const entry = resolveSyncEntryPoint(options.entryPoint);

  // Strict read of existing config before any file changes so malformed JSON fails atomically.
  const configPath = hooksConfigFileFor(ctx.livePath);
  if (fs.existsSync(configPath)) {
    readProjectHooksConfig(ctx.livePath, { strict: true });
  }

  if (enableSet.size > 0) {
    if (!fs.existsSync(entry)) {
      throw new Error(
        `megamemory hooks: не найден исполняемый entry point ${entry}. `
        + "Сначала собери пакет (npm run build) или переустанови @bloodyeagle/megamemory.",
      );
    }
    if (options.requireSyncConfigured && !hasSyncConfiguredForProject(ctx.root, ctx.relDir)) {
      const list = [...enableSet].join(",");
      throw new Error(
        "Для хуков save/merge/push сначала инициализируй синхронизацию в проекте: "
        + `megamemory sync init (или megamemory sync init --hooks ${list}).`,
      );
    }
  }

  const hooksPathConfig = runGit(ctx.root, ["config", "--get", "core.hooksPath"], true);
  const resolvedPaths = new Map<SyncGitHookName, string>();
  const legacyRemovals = new Map<SyncHookName, { hookPath: string; spec: ManagedBlockSpec }>();

  // Pre-validate every affected hook file before touching anything on disk.
  for (const group of [...enableSet, ...disableSet]) {
    for (const gitHookName of GROUP_GIT_HOOKS[group]) {
      const hookPath = resolveValidatedHookPath(ctx.root, gitHookName, "megamemory hooks");
      resolvedPaths.set(gitHookName, hookPath);

      if (enableSet.has(group)) {
        if (isTrackedByGit(ctx.root, hookPath)) {
          throw new Error(
            `megamemory hooks: файл хука ${gitHookName} (${hookPath}) отслеживается git (например, husky). `
            + "Запечённые пути машинозависимы и не должны коммититься; ничего не изменено.",
          );
        }
        const spec = makeGroupHookSpec(group, gitHookName, ctx.relDir, nodeExec, entry, ctx.relDbPath);
        validateBlockTarget(hookPath, spec);
      } else {
        const spec = makeGroupHookSpec(group, gitHookName, ctx.relDir);
        const st = checkSafeFilePath(hookPath, "megamemory hooks");
        if (st) {
          readBlock(fs.readFileSync(hookPath), spec);
        }
      }

      // Check for matching legacy v2.16.0 `# >>> megamemory:sync` block in merge hooks.
      if (group === "merge") {
        const mergeHookName = gitHookName as SyncHookName;
        const st = checkSafeFilePath(hookPath, "megamemory hooks");
        if (st) {
          const bytes = fs.readFileSync(hookPath);
          const legacySpec = makeLegacyMergeHookSpec(mergeHookName);
          const legacyBlock = readBlock(bytes, legacySpec);
          if (legacyBlock) {
            const parsedLegacy = parseLegacySyncHookBody(legacyBlock.body, mergeHookName === "post-checkout");
            if (parsedLegacy && legacyHookMatchesRelDb(parsedLegacy, ctx.relDbPath)) {
              legacyRemovals.set(mergeHookName, { hookPath, spec: legacySpec });
            }
          }
        }
      }
    }
  }

  const hooksResult: ApplyProjectSyncHooksResult["hooks"] = {};
  const warnings: string[] = [];

  for (const group of enableSet) {
    for (const gitHookName of GROUP_GIT_HOOKS[group]) {
      const hookPath = resolvedPaths.get(gitHookName)!;
      let migratedLegacy = false;
      if (group === "merge") {
        const legacyInfo = legacyRemovals.get(gitHookName as SyncHookName);
        if (legacyInfo) {
          removeBlock(legacyInfo.hookPath, legacyInfo.spec);
          migratedLegacy = true;
        }
      }
      const spec = makeGroupHookSpec(group, gitHookName, ctx.relDir, nodeExec, entry, ctx.relDbPath);
      const res = upsertBlock(hookPath, spec);
      hooksResult[gitHookName] = {
        path: hookPath,
        status: migratedLegacy && res.status === "installed" ? "updated" : res.status,
      };
      if (res.hadForeignBytes && res.status === "installed" && !migratedLegacy) {
        warnings.push(`блок ${group} (${gitHookName}) дописан после чужого хука; ранний exit/exec может обойти его.`);
      }
    }
  }

  for (const group of disableSet) {
    for (const gitHookName of GROUP_GIT_HOOKS[group]) {
      const hookPath = resolvedPaths.get(gitHookName)!;
      let removedAny = false;
      const spec = makeGroupHookSpec(group, gitHookName, ctx.relDir);
      const res = removeBlock(hookPath, spec);
      if (res.status === "removed") removedAny = true;

      if (group === "merge") {
        const legacyInfo = legacyRemovals.get(gitHookName as SyncHookName);
        if (legacyInfo) {
          const legacyRes = removeBlock(legacyInfo.hookPath, legacyInfo.spec);
          if (legacyRes.status === "removed") removedAny = true;
        }
      }

      hooksResult[gitHookName] = {
        path: hookPath,
        status: removedAny ? "removed" : "absent",
      };
    }
  }

  const patch: Partial<ProjectHooksConfig> = {};
  for (const g of enableSet) patch[g] = true;
  for (const g of disableSet) patch[g] = false;

  const shouldCreateDir = options.createConfigDir ?? enableSet.size > 0;
  const updatedConfig = writeProjectHooksConfig(ctx.livePath, patch, {
    createDir: shouldCreateDir,
  });

  return {
    repoRoot: ctx.root,
    relDir: ctx.relDir,
    relDbPath: ctx.relDbPath,
    dbPath: ctx.livePath,
    configPath,
    hooksDirNote: hooksPathConfig === undefined ? "не задан (Git default)" : JSON.stringify(hooksPathConfig),
    config: updatedConfig,
    hooks: hooksResult,
    warnings,
  };
}

/**
 * Initialize git-sync in a repository: `.gitignore`/`.gitattributes` blocks, optional per-project git hooks
 * (all disabled by default unless `--hooks` is passed or already enabled in `megamemory.config.json`),
 * and an initial `shared.db` snapshot when absent and the live database exists.
 * @param options Init options.
 * @returns Summary of installed/updated blocks, hooks, and snapshot action.
 */
export function syncInit(options: SyncInitOptions): SyncInitResult {
  const ctx = resolveProjectContext(options, "megamemory sync init");
  const nodeExec = options.nodeExecPath ?? process.execPath;
  const entry = resolveSyncEntryPoint(options.entryPoint);

  const existingCfg = readProjectHooksConfig(ctx.livePath, { strict: true });
  let groupsToEnable: SyncHookGroup[];
  let groupsToDisable: SyncHookGroup[];

  if (options.hooks === undefined || options.hooks === "preserve") {
    groupsToEnable = SYNC_HOOK_GROUPS.filter((g) => existingCfg.config[g]);
    groupsToDisable = [];
  } else {
    const requested = new Set<SyncHookGroup>(options.hooks);
    groupsToEnable = SYNC_HOOK_GROUPS.filter((g) => requested.has(g));
    groupsToDisable = SYNC_HOOK_GROUPS.filter((g) => !requested.has(g));
  }

  if (groupsToEnable.length > 0 && !fs.existsSync(entry)) {
    throw new Error(
      `megamemory sync init: не найден исполняемый entry point ${entry}. `
      + "Сначала собери пакет (npm run build) или переустанови @bloodyeagle/megamemory.",
    );
  }

  const hooksPathConfig = runGit(ctx.root, ["config", "--get", "core.hooksPath"], true);

  const gitignorePath = path.join(ctx.root, ".gitignore");
  const gitattributesPath = path.join(ctx.root, ".gitattributes");
  const gitignoreSpec = buildGitignoreSpec(ctx.relDir);
  const gitattributesSpec = buildGitattributesSpec(ctx.relDir);

  // Pre-validate .gitignore, .gitattributes, and any affected hook targets BEFORE any write.
  const migrateLegacyGi = readLegacyBlockIfMatchesRelDir(
    gitignorePath,
    parseLegacyGitignoreRelDir,
    ctx.relDir,
  );
  const migrateLegacyGa = readLegacyBlockIfMatchesRelDir(
    gitattributesPath,
    parseLegacyGitattributesRelDir,
    ctx.relDir,
  );

  validateBlockTarget(gitignorePath, gitignoreSpec);
  validateBlockTarget(gitattributesPath, gitattributesSpec);

  for (const group of [...groupsToEnable, ...groupsToDisable]) {
    for (const gitHookName of GROUP_GIT_HOOKS[group]) {
      const hookPath = resolveValidatedHookPath(ctx.root, gitHookName, "megamemory sync");
      if (groupsToEnable.includes(group)) {
        if (isTrackedByGit(ctx.root, hookPath)) {
          throw new Error(
            `megamemory sync init: файл хука ${gitHookName} (${hookPath}) отслеживается git (например, husky). `
            + "Запечённые пути машинозависимы и не должны коммититься; ничего не изменено.",
          );
        }
        validateBlockTarget(hookPath, makeGroupHookSpec(group, gitHookName, ctx.relDir, nodeExec, entry, ctx.relDbPath));
      } else {
        const st = checkSafeFilePath(hookPath, "megamemory sync");
        if (st) readBlock(fs.readFileSync(hookPath), makeGroupHookSpec(group, gitHookName, ctx.relDir));
      }
      if (group === "merge") {
        const st = checkSafeFilePath(hookPath, "megamemory sync");
        if (st) {
          readBlock(fs.readFileSync(hookPath), makeLegacyMergeHookSpec(gitHookName as SyncHookName));
        }
      }
    }
  }

  // Snapshot original .gitignore so a failed verifyGitIgnoreRules rolls it back cleanly (P2-5).
  const gitignoreExisted = fs.existsSync(gitignorePath);
  const gitignoreOriginal = gitignoreExisted ? fs.readFileSync(gitignorePath) : null;
  const migratedGi = migrateLegacyGi
    ? migrateLegacyTextBlockInPlace(
      gitignorePath,
      gitignoreSpec,
      parseLegacyGitignoreRelDir,
      ctx.relDir,
    )
    : false;
  const gitignoreResRaw = migratedGi
    ? { status: "updated" as const }
    : upsertBlock(gitignorePath, gitignoreSpec);
  const gitignoreStatus = gitignoreResRaw.status;
  try {
    verifyGitIgnoreRules(ctx.root, ctx.relDir, ctx.liveFileName);
  } catch (err) {
    if (gitignoreExisted && gitignoreOriginal !== null) {
      fs.writeFileSync(gitignorePath, gitignoreOriginal);
    } else if (!gitignoreExisted && fs.existsSync(gitignorePath)) {
      fs.unlinkSync(gitignorePath);
    }
    throw err;
  }

  const migratedGa = migrateLegacyGa
    ? migrateLegacyTextBlockInPlace(
      gitattributesPath,
      gitattributesSpec,
      parseLegacyGitattributesRelDir,
      ctx.relDir,
    )
    : false;
  const gitattributesResRaw = migratedGa
    ? { status: "updated" as const }
    : upsertBlock(gitattributesPath, gitattributesSpec);
  const gitattributesStatus = gitattributesResRaw.status;

  let hooksResult: SyncInitResult["hooks"] = {};
  if (groupsToEnable.length > 0 || groupsToDisable.length > 0) {
    const applied = applyProjectSyncHooks({
      repoPath: ctx.root,
      dbPath: ctx.livePath,
      enable: groupsToEnable,
      disable: groupsToDisable,
      requireSyncConfigured: false,
      nodeExecPath: nodeExec,
      entryPoint: entry,
      createConfigDir: groupsToEnable.length > 0 || options.hooks !== undefined,
    });
    hooksResult = applied.hooks;
  }

  const paths = resolveSyncPaths(ctx.livePath);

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
    repoRoot: ctx.root,
    relDir: ctx.relDir,
    relDbPath: ctx.relDbPath,
    hooksDirNote: hooksPathConfig === undefined ? "не задан (Git default)" : JSON.stringify(hooksPathConfig),
    enabledGroups: groupsToEnable,
    hooks: hooksResult,
    gitignoreStatus,
    gitattributesStatus,
    snapshotAction,
    sharedPath: paths.sharedPath,
  };
}

/**
 * Remove megamemory sync hooks and managed blocks in `.gitignore`/`.gitattributes` for a project
 * without touching database files or `commit-msg`.
 * @param repoPath Path inside the git repository.
 * @param dbPath Optional path to the project's `knowledge.db` (for monorepo subprojects).
 * @returns Summary of removed items.
 */
export function syncUninstall(repoPath: string, dbPath?: string): SyncUninstallResult {
  const ctx = resolveProjectContext({ repoPath, dbPath }, "megamemory sync uninstall");

  const applied = applyProjectSyncHooks({
    repoPath: ctx.root,
    dbPath: ctx.livePath,
    disable: [...SYNC_HOOK_GROUPS],
    createConfigDir: false,
  });

  const hooks: SyncUninstallResult["hooks"] = {};
  for (const [name, info] of Object.entries(applied.hooks) as Array<
    [SyncGitHookName, { path: string; status: string }]
  >) {
    hooks[name] = info.status === "removed" ? "removed" : "absent";
  }

  const giPath = path.join(ctx.root, ".gitignore");
  let giRemoved = removeBlock(giPath, buildGitignoreSpec(ctx.relDir)).status === "removed";
  if (removeLegacySyncTextBlockIfMatches(giPath, parseLegacyGitignoreRelDir, ctx.relDir)) {
    giRemoved = true;
  }

  const gaPath = path.join(ctx.root, ".gitattributes");
  let gaRemoved = removeBlock(gaPath, buildGitattributesSpec(ctx.relDir)).status === "removed";
  if (removeLegacySyncTextBlockIfMatches(gaPath, parseLegacyGitattributesRelDir, ctx.relDir)) {
    gaRemoved = true;
  }

  return {
    repoRoot: ctx.root,
    relDir: ctx.relDir,
    hooks,
    gitignoreStatus: giRemoved ? "removed" : "absent",
    gitattributesStatus: gaRemoved ? "removed" : "absent",
  };
}

function makeEmptyGroupsInspection(): Record<SyncHookGroup, SyncHookGroupInspection> {
  return {
    save: {
      group: "save",
      configured: false,
      installed: false,
      partiallyInstalled: false,
      legacyBlock: false,
      mismatch: "none",
      hooks: {},
    },
    merge: {
      group: "merge",
      configured: false,
      installed: false,
      partiallyInstalled: false,
      legacyBlock: false,
      mismatch: "none",
      hooks: {},
    },
    push: {
      group: "push",
      configured: false,
      installed: false,
      partiallyInstalled: false,
      legacyBlock: false,
      mismatch: "none",
      hooks: {},
    },
  };
}

/**
 * Read-only inspection of per-project sync hooks (`save`, `merge`, `push`), `megamemory.config.json`,
 * baked paths, legacy v2.16.0 blocks, and `.gitignore`/`.gitattributes` blocks.
 * Never modifies files or creates `.megamemory/`.
 * @param options Repository and/or database path.
 * @returns Full read-only project hooks inspection.
 */
export function inspectProjectHooks(options: { repoPath?: string; dbPath?: string }): ProjectHooksInspection {
  let ctx: ResolvedProjectContext;
  try {
    ctx = resolveProjectContext(options, "megamemory hooks");
  } catch {
    return {
      inRepo: false,
      configExists: false,
      config: { save: false, merge: false, push: false, commitMsg: false },
      groups: makeEmptyGroupsInspection(),
      hooks: {},
      gitignoreBlock: false,
      gitattributesBlock: false,
    };
  }

  const cfgRes = readProjectHooksConfig(ctx.livePath, { strict: false });
  const hooksPath = runGit(ctx.root, ["config", "--get", "core.hooksPath"], true);
  const groups = makeEmptyGroupsInspection();
  const flatHooks: ProjectHooksInspection["hooks"] = {};

  for (const group of SYNC_HOOK_GROUPS) {
    const groupHookNames = GROUP_GIT_HOOKS[group];
    let installedCount = 0;
    let hasLegacy = false;

    for (const gitHookName of groupHookNames) {
      try {
        const hookPath = resolveValidatedHookPath(ctx.root, gitHookName, "megamemory hooks");
        const st = checkSafeFilePath(hookPath, "megamemory hooks");
        const bytes = st ? fs.readFileSync(hookPath) : Buffer.alloc(0);

        const groupSpec = makeGroupHookSpec(group, gitHookName, ctx.relDir);
        const currentBlock = readBlock(bytes, groupSpec);
        let parsed: ParsedHookBody | null = null;
        let isLegacyBlock = false;

        if (currentBlock) {
          parsed = parseManagedGroupHookBody(group, gitHookName, currentBlock.body);
        } else if (group === "merge") {
          const legacyBlock = readBlock(bytes, makeLegacyMergeHookSpec(gitHookName as SyncHookName));
          if (legacyBlock) {
            const parsedLegacy = parseLegacySyncHookBody(legacyBlock.body, gitHookName === "post-checkout");
            if (parsedLegacy && legacyHookMatchesRelDb(parsedLegacy, ctx.relDbPath)) {
              parsed = parsedLegacy;
              isLegacyBlock = true;
            }
          }
        }

        if (!parsed) {
          const health: SyncHookHealth = {
            path: hookPath,
            installed: false,
            executable: st ? (st.mode & 0o111) !== 0 : false,
          };
          groups[group].hooks[gitHookName] = health;
          flatHooks[gitHookName] = health;
          continue;
        }

        installedCount++;
        if (isLegacyBlock) hasLegacy = true;

        const health: SyncHookHealth = {
          path: hookPath,
          installed: true,
          executable: st ? (st.mode & 0o111) !== 0 : false,
          legacyBlock: isLegacyBlock,
          outdated: isLegacyBlock || parsed.format === "legacy",
          bakedNode: parsed.node,
          bakedEntry: parsed.entry,
          bakedDb: parsed.db,
          missingNode: parsed.node ? !fs.existsSync(parsed.node) : undefined,
          missingEntry: parsed.entry ? !fs.existsSync(parsed.entry) : undefined,
          missingDb: parsed.db ? !fs.existsSync(path.resolve(ctx.root, parsed.db)) : undefined,
        };
        groups[group].hooks[gitHookName] = health;
        flatHooks[gitHookName] = health;
      } catch {
        const health: SyncHookHealth = { path: gitHookName, installed: false, executable: false };
        groups[group].hooks[gitHookName] = health;
        flatHooks[gitHookName] = health;
      }
    }

    const configured = cfgRes.config[group];
    const allInstalled = installedCount === groupHookNames.length;
    const anyInstalled = installedCount > 0;
    const partiallyInstalled = anyInstalled && !allInstalled;

    let mismatch: SyncHookGroupInspection["mismatch"] = "none";
    if (anyInstalled && !configured) mismatch = "block_without_config";
    else if (configured && !allInstalled) mismatch = "config_without_block";

    groups[group] = {
      group,
      configured,
      installed: allInstalled,
      partiallyInstalled,
      legacyBlock: hasLegacy,
      mismatch,
      hooks: groups[group].hooks,
    };
  }

  let gitignoreBlock = false;
  try {
    const gi = path.join(ctx.root, ".gitignore");
    if (fs.existsSync(gi)) {
      const bytes = fs.readFileSync(gi);
      gitignoreBlock =
        readBlock(bytes, buildGitignoreSpec(ctx.relDir)) !== undefined
        || readLegacyBlockIfMatchesRelDir(gi, parseLegacyGitignoreRelDir, ctx.relDir);
    }
  } catch {
    gitignoreBlock = false;
  }

  let gitattributesBlock = false;
  try {
    const ga = path.join(ctx.root, ".gitattributes");
    if (fs.existsSync(ga)) {
      const bytes = fs.readFileSync(ga);
      gitattributesBlock =
        readBlock(bytes, buildGitattributesSpec(ctx.relDir)) !== undefined
        || readLegacyBlockIfMatchesRelDir(ga, parseLegacyGitattributesRelDir, ctx.relDir);
    }
  } catch {
    gitattributesBlock = false;
  }

  return {
    inRepo: true,
    repoRoot: ctx.root,
    relDir: ctx.relDir,
    relDbPath: ctx.relDbPath,
    dbPath: ctx.livePath,
    configPath: cfgRes.filePath,
    configExists: cfgRes.exists,
    ...(cfgRes.error ? { configError: cfgRes.error } : {}),
    config: cfgRes.config,
    hooksPath,
    groups,
    hooks: flatHooks,
    gitignoreBlock,
    gitattributesBlock,
  };
}

/**
 * Compatibility wrapper around `inspectProjectHooks` for callers passing a repo path (and optional dbPath).
 * @param repoPath Path inside the git repository.
 * @param dbPath Optional database path.
 * @returns Read-only inspection result.
 */
export function inspectSyncHooks(repoPath: string, dbPath?: string): SyncHooksInspection {
  return inspectProjectHooks({ repoPath, dbPath });
}
