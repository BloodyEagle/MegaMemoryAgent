import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { valueFlag } from "./cli-flags.js";
import {
  hooksConfigFileFor,
  parseHookTargets,
  readProjectHooksConfig,
  writeProjectHooksConfig,
  type ProjectHookGroup,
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
import {
  applyProjectSyncHooks,
  GROUP_GIT_HOOKS,
  inspectProjectHooks,
  type SyncHookGroupInspection,
} from "./sync-init.js";

const COMMIT_MSG_SPEC: ManagedBlockSpec = {
  startMarker: "# >>> megamemory:commit-msg",
  endMarker: "# <<< megamemory:commit-msg",
  body: [
    'msg_file="$1"',
    "if git diff --cached --name-only | grep -Eq '\\.(ts|tsx|js|jsx|py|php|java|kt|kts|go|rs|rb|cs|cpp|c|h)\"?$'; then",
    "  if ! grep -Eiq '^memory:' \"$msg_file\"; then",
    "    echo \"megamemory: в коммите есть код, но нет строки 'memory:'.\" >&2",
    "    echo \"  добавь 'memory: <id узлов>' или 'memory: нечего — <причина>'.\" >&2",
    "    exit 1",
    "  fi",
    "fi",
  ].join("\n"),
  header: "#!/bin/sh\n",
  executable: true,
  eolMode: "lf",
  errorPrefix: "megamemory hooks",
  foreignShError: "megamemory hooks: чужой commit-msg должен иметь POSIX sh shebang с LF, без BOM; файл не изменён.",
};

type HooksAction = "install" | "uninstall" | "status" | "enable" | "disable";

function git(repo: string, args: string[], optional = false): string | undefined {
  const result = spawnSync("git", args, {
    cwd: repo, encoding: "utf8", shell: false, timeout: 30_000, windowsHide: true,
  });
  if (result.error) throw new Error(`megamemory hooks: не удалось запустить Git: ${result.error.message}`, { cause: result.error });
  if (result.signal || result.status === null) throw new Error("megamemory hooks: Git не завершился.");
  if (optional && result.status === 1) return undefined;
  if (result.status !== 0) {
    throw new Error(`megamemory hooks: ошибка Git (нужен git-репозиторий): ${result.stderr.trim()}`);
  }
  return result.stdout.replace(/\r?\n$/, "");
}

function invocation(args: string[]): {
  action: HooksAction;
  repo: string;
  explicitRepo: boolean;
  explicitDb?: string;
  targets: ProjectHookGroup[];
} {
  const rawRepo = valueFlag(args, "--repo");
  const explicitDb = valueFlag(args, "--db");
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--repo" || token === "--db") { i++; continue; }
    if (token.startsWith("--repo=") || token.startsWith("--db=")) continue;
    if (token.startsWith("-")) throw new Error(`megamemory hooks: неизвестный флаг ${token}.`);
    positional.push(token);
  }
  const usage =
    "Использование: megamemory hooks install|uninstall|status|enable <цели>|disable <цели> "
    + "[--repo <path>] [--db <path>].";
  if (positional.length === 0) {
    throw new Error(usage);
  }
  const action = positional[0];
  if (!["install", "uninstall", "status", "enable", "disable"].includes(action)) {
    throw new Error(usage);
  }
  if (action === "install" || action === "uninstall" || action === "status") {
    if (positional.length !== 1) throw new Error(usage);
    return {
      action,
      repo: path.resolve(rawRepo ?? process.cwd()),
      explicitRepo: rawRepo !== undefined,
      explicitDb,
      targets: [],
    };
  }
  if (positional.length < 2) {
    throw new Error(
      `megamemory hooks ${action}: укажи цели (save, merge, push, commit-msg, sync, all).`,
    );
  }
  const targets = parseHookTargets(positional.slice(1));
  return {
    action: action as "enable" | "disable",
    repo: path.resolve(rawRepo ?? process.cwd()),
    explicitRepo: rawRepo !== undefined,
    explicitDb,
    targets,
  };
}

function resolveHooksDbPath(root: string, repo: string, explicitRepo: boolean, explicitDb?: string): string {
  if (explicitDb !== undefined) return path.resolve(explicitDb);
  if (explicitRepo) return path.join(path.resolve(repo), ".megamemory", "knowledge.db");
  const envDb = process.env.MEGAMEMORY_DB_PATH?.trim();
  if (envDb) return path.resolve(envDb);
  const cwdMeta = path.join(process.cwd(), ".megamemory");
  if (fs.existsSync(cwdMeta)) return path.join(cwdMeta, "knowledge.db");
  return path.join(root, ".megamemory", "knowledge.db");
}

function resolveCommitMsgHook(root: string): { hook: string; hooksPath: string | undefined; entry: fs.Stats | undefined } {
  // Resolve from the directory where Git runs commit-msg, not the caller's subdirectory.
  const hook = git(root, ["rev-parse", "--path-format=absolute", "--git-path", "hooks/commit-msg"])!;
  const lexicalHook = git(root, ["rev-parse", "--git-path", "hooks/commit-msg"])!;
  checkSafeFilePath(path.resolve(root, lexicalHook), "megamemory hooks");
  const hooksPath = git(root, ["config", "--get", "core.hooksPath"], true);
  // Absolute rev-parse resolves symlinks: also validate the uncanonicalized config path.
  const configuredPath = git(root, ["config", "--path", "--get", "core.hooksPath"], true);
  if (configuredPath !== undefined) checkSafeFilePath(path.resolve(root, configuredPath, "commit-msg"), "megamemory hooks");
  const entry = checkSafeFilePath(hook, "megamemory hooks");
  return { hook, hooksPath, entry };
}

function formatGroupStatusLine(info: SyncHookGroupInspection): string {
  const hookList = GROUP_GIT_HOOKS[info.group].join(", ");
  const cfgText = info.configured ? "включён" : "отключён (по умолчанию)";
  let blockText: string;
  if (info.legacyBlock && info.configured) {
    blockText = `legacy (требуется обновление — выполни megamemory hooks enable ${info.group})`;
  } else if (info.legacyBlock && !info.configured) {
    blockText = `рассинхрон: legacy-блок есть в .git/hooks, в конфиге отключён (выполни megamemory hooks enable ${info.group} или disable ${info.group})`;
  } else if (info.mismatch === "block_without_config") {
    blockText = "рассинхрон: блок есть, в конфиге отключён";
  } else if (info.mismatch === "config_without_block") {
    blockText = info.partiallyInstalled
      ? "рассинхрон: в конфиге включён, часть блоков отсутствует"
      : "рассинхрон: в конфиге включён, блок отсутствует";
  } else if (info.installed) {
    blockText = "блок установлен";
  } else {
    blockText = "блок не установлен";
  }
  return `  ${info.group} (${hookList}): конфиг=${cfgText}; ${blockText}`;
}

/**
 * Manage per-project megamemory git hooks (`save`, `merge`, `push`, `commit-msg`);
 * throw on invalid arguments, Git or I/O errors.
 * @param args Arguments after `hooks`: action, optional targets, and optional `--repo` / `--db`.
 * @returns Nothing; prints CLI status without opening a database or network.
 */
export function runHooks(args: string[]): void {
  const { action, repo, explicitRepo, explicitDb, targets } = invocation(args);
  const root = git(repo, ["rev-parse", "--show-toplevel"])!;
  const dbPath = resolveHooksDbPath(root, repo, explicitRepo, explicitDb);

  if (action === "status") {
    const { hook, hooksPath, entry } = resolveCommitMsgHook(root);
    const bytes = entry ? fs.readFileSync(hook) : Buffer.alloc(0);
    const block = readBlock(bytes, COMMIT_MSG_SPEC);
    console.log(`Путь commit-msg: ${hook}`);
    console.log(`core.hooksPath: ${hooksPath === undefined ? "не задан (Git default)" : JSON.stringify(hooksPath)}`);
    console.log(`megamemory: commit-msg ${block ? "установлен" : "не установлен"}.`);
    if (process.platform !== "win32" && block && entry && (entry.mode & 0o111) === 0) {
      console.log("Предупреждение: файл не исполняемый; повторите hooks install.");
    }
    console.log("Хук обходится git commit --no-verify; строка memory: не проверяется по базе.");

    const insp = inspectProjectHooks({ repoPath: root, dbPath });
    if (insp.inRepo) {
      console.log(`Проект (rel): ${insp.relDir} (${insp.relDbPath})`);
      console.log(
        `Конфиг хуков: ${insp.configPath} (${insp.configExists ? "есть" : "нет — все хуки отключены по умолчанию"})`,
      );
      if (insp.configError) {
        console.log(`Предупреждение конфига: ${insp.configError}`);
      }
      for (const group of ["save", "merge", "push"] as const) {
        console.log(formatGroupStatusLine(insp.groups[group]));
      }
      const commitMsgCfgText = insp.config.commitMsg ? "включён" : "отключён (по умолчанию)";
      const commitMsgBlockText = block && !insp.config.commitMsg
        ? "рассинхрон: блок есть, в конфиге отключён"
        : !block && insp.config.commitMsg
          ? "рассинхрон: в конфиге включён, блок отсутствует"
          : block
            ? "блок установлен"
            : "блок не установлен";
      console.log(`  commit-msg (commit-msg): конфиг=${commitMsgCfgText}; ${commitMsgBlockText}`);
      const pathWarnings: string[] = [];
      for (const [hookName, h] of Object.entries(insp.hooks)) {
        if (!h?.installed) continue;
        if (h.missingNode) pathWarnings.push(`${hookName}: не найден node (${h.bakedNode})`);
        if (h.missingEntry) pathWarnings.push(`${hookName}: не найден entry (${h.bakedEntry})`);
        if (h.missingDb) pathWarnings.push(`${hookName}: не найдена база (${h.bakedDb})`);
      }
      if (pathWarnings.length > 0) {
        console.log(`Предупреждение путей: ${pathWarnings.join("; ")}.`);
      }
    }
    return;
  }

  if (action === "install") {
    const { hook, hooksPath, entry } = resolveCommitMsgHook(root);
    const configPath = hooksConfigFileFor(dbPath);
    if (fs.existsSync(configPath)) {
      readProjectHooksConfig(dbPath, { strict: true });
    }
    const bytes = entry ? fs.readFileSync(hook) : Buffer.alloc(0);
    const block = readBlock(bytes, COMMIT_MSG_SPEC);
    console.log(`Путь commit-msg: ${hook}`);
    console.log(`core.hooksPath: ${hooksPath === undefined ? "не задан (Git default)" : JSON.stringify(hooksPath)}`);
    if (block) {
      fs.chmodSync(hook, entry!.mode | 0o111);
      writeProjectHooksConfig(dbPath, { commitMsg: true }, { createDir: false });
      console.log("megamemory: блок уже установлен, повторного добавления нет.");
      return;
    }
    const result = upsertBlock(hook, COMMIT_MSG_SPEC);
    writeProjectHooksConfig(dbPath, { commitMsg: true }, { createDir: false });
    if (result.hadForeignBytes) {
      console.log("Предупреждение: блок дописан после чужого хука; ранний exit/exec может обойти проверку memory:.");
    }
    console.log("megamemory: commit-msg установлен.");
    return;
  }

  if (action === "uninstall") {
    const { hook, hooksPath, entry } = resolveCommitMsgHook(root);
    const configPath = hooksConfigFileFor(dbPath);
    if (fs.existsSync(configPath)) {
      readProjectHooksConfig(dbPath, { strict: true });
    }
    const bytes = entry ? fs.readFileSync(hook) : Buffer.alloc(0);
    readBlock(bytes, COMMIT_MSG_SPEC);
    console.log(`Путь commit-msg: ${hook}`);
    console.log(`core.hooksPath: ${hooksPath === undefined ? "не задан (Git default)" : JSON.stringify(hooksPath)}`);
    const result = removeBlock(hook, COMMIT_MSG_SPEC);
    writeProjectHooksConfig(dbPath, { commitMsg: false }, { onlyIfExists: true });
    if (result.status === "absent") {
      console.log("megamemory: блок отсутствует, изменений нет.");
      return;
    }
    console.log("megamemory: managed block удалён; чужие байты сохранены.");
    return;
  }

  const syncTargets = targets.filter((t): t is SyncHookGroup => t !== "commit-msg");
  const wantCommitMsg = targets.includes("commit-msg");
  const commitMsgInfo = wantCommitMsg ? resolveCommitMsgHook(root) : undefined;

  if (action === "enable") {
    const configPath = hooksConfigFileFor(dbPath);
    if (fs.existsSync(configPath)) {
      readProjectHooksConfig(dbPath, { strict: true });
    }
    // Pre-validate commit-msg before touching sync hooks so enable is atomic on format errors.
    if (wantCommitMsg && commitMsgInfo) {
      validateBlockTarget(commitMsgInfo.hook, COMMIT_MSG_SPEC);
    }

    if (syncTargets.length > 0) {
      const applied = applyProjectSyncHooks({
        repoPath: root,
        dbPath,
        enable: syncTargets,
        requireSyncConfigured: true,
        createConfigDir: true,
      });
      console.log(`Репозиторий: ${applied.repoRoot}`);
      console.log(`Проект (rel): ${applied.relDir} (${applied.relDbPath})`);
      console.log(`core.hooksPath: ${applied.hooksDirNote}`);
      for (const [name, info] of Object.entries(applied.hooks)) {
        if (!info) continue;
        const label = info.status === "installed"
          ? "установлен"
          : info.status === "updated"
            ? "обновлён"
            : "уже установлен";
        console.log(`Хук ${name}: ${label} (${info.path})`);
      }
      for (const warn of applied.warnings) {
        console.log(`Предупреждение: ${warn}`);
      }
    }

    if (wantCommitMsg && commitMsgInfo) {
      const res = upsertBlock(commitMsgInfo.hook, COMMIT_MSG_SPEC);
      writeProjectHooksConfig(dbPath, { commitMsg: true }, { createDir: false });
      if (res.hadForeignBytes && res.status === "installed") {
        console.log("Предупреждение: блок дописан после чужого хука; ранний exit/exec может обойти проверку memory:.");
      }
      console.log(
        res.status === "already_present"
          ? `Хук commit-msg: уже установлен (${commitMsgInfo.hook})`
          : `Хук commit-msg: установлен (${commitMsgInfo.hook})`,
      );
    }
    return;
  }

  // action === "disable"
  const configPath = hooksConfigFileFor(dbPath);
  if (fs.existsSync(configPath)) {
    readProjectHooksConfig(dbPath, { strict: true });
  }
  if (wantCommitMsg && commitMsgInfo?.entry) {
    readBlock(fs.readFileSync(commitMsgInfo.hook), COMMIT_MSG_SPEC);
  }

  if (syncTargets.length > 0) {
    const applied = applyProjectSyncHooks({
      repoPath: root,
      dbPath,
      disable: syncTargets,
      createConfigDir: false,
    });
    console.log(`Репозиторий: ${applied.repoRoot}`);
    console.log(`Проект (rel): ${applied.relDir} (${applied.relDbPath})`);
    console.log(`core.hooksPath: ${applied.hooksDirNote}`);
    for (const [name, info] of Object.entries(applied.hooks)) {
      if (!info) continue;
      console.log(`Хук ${name}: ${info.status === "removed" ? "удалён" : "отсутствует"} (${info.path})`);
    }
  }

  if (wantCommitMsg && commitMsgInfo) {
    const res = removeBlock(commitMsgInfo.hook, COMMIT_MSG_SPEC);
    writeProjectHooksConfig(dbPath, { commitMsg: false }, { onlyIfExists: true });
    console.log(
      res.status === "removed"
        ? `Хук commit-msg: удалён (${commitMsgInfo.hook})`
        : `Хук commit-msg: отсутствует (${commitMsgInfo.hook})`,
    );
  }
}
