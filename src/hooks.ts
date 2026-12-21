import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { valueFlag } from "./cli-flags.js";
import {
  checkSafeFilePath,
  readBlock,
  removeBlock,
  upsertBlock,
  type ManagedBlockSpec,
} from "./managed-block.js";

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

function invocation(args: string[]): { action: string; repo: string } {
  const repo = valueFlag(args, "--repo") ?? process.cwd();
  const actions: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--repo") { i++; continue; }
    if (token.startsWith("--repo=")) continue;
    if (token.startsWith("-")) throw new Error(`megamemory hooks: неизвестный флаг ${token}.`);
    actions.push(token);
  }
  if (actions.length !== 1 || !["install", "uninstall", "status"].includes(actions[0])) {
    throw new Error("Использование: megamemory hooks install|uninstall|status [--repo <path>].");
  }
  return { action: actions[0], repo: path.resolve(repo) };
}

/**
 * Manage only the megamemory commit-msg block; throw on invalid arguments, Git or I/O errors.
 * @param args Arguments after `hooks`: one action and optional `--repo` (default cwd).
 * @returns Nothing; prints CLI status without accessing a database or network.
 */
export function runHooks(args: string[]): void {
  const { action, repo } = invocation(args);
  const root = git(repo, ["rev-parse", "--show-toplevel"])!;
  // Resolve from the directory where Git runs commit-msg, not the caller's subdirectory.
  const hook = git(root, ["rev-parse", "--path-format=absolute", "--git-path", "hooks/commit-msg"])!;
  const lexicalHook = git(root, ["rev-parse", "--git-path", "hooks/commit-msg"])!;
  checkSafeFilePath(path.resolve(root, lexicalHook), "megamemory hooks");
  const hooksPath = git(root, ["config", "--get", "core.hooksPath"], true);
  // Absolute rev-parse resolves symlinks: also validate the uncanonicalized config path.
  const configuredPath = git(root, ["config", "--path", "--get", "core.hooksPath"], true);
  if (configuredPath !== undefined) checkSafeFilePath(path.resolve(root, configuredPath, "commit-msg"), "megamemory hooks");
  const entry = checkSafeFilePath(hook, "megamemory hooks");
  const bytes = entry ? fs.readFileSync(hook) : Buffer.alloc(0);
  const block = readBlock(bytes, COMMIT_MSG_SPEC);
  console.log(`Путь commit-msg: ${hook}`);
  console.log(`core.hooksPath: ${hooksPath === undefined ? "не задан (Git default)" : JSON.stringify(hooksPath)}`);

  if (action === "status") {
    console.log(`megamemory: commit-msg ${block ? "установлен" : "не установлен"}.`);
    if (process.platform !== "win32" && block && entry && (entry.mode & 0o111) === 0) console.log("Предупреждение: файл не исполняемый; повторите hooks install.");
    console.log("Хук обходится git commit --no-verify; строка memory: не проверяется по базе.");
    return;
  }
  if (action === "uninstall") {
    const result = removeBlock(hook, COMMIT_MSG_SPEC);
    if (result.status === "absent") { console.log("megamemory: блок отсутствует, изменений нет."); return; }
    console.log("megamemory: managed block удалён; чужие байты сохранены.");
    return;
  }
  if (block) {
    fs.chmodSync(hook, entry!.mode | 0o111);
    console.log("megamemory: блок уже установлен, повторного добавления нет.");
    return;
  }
  const result = upsertBlock(hook, COMMIT_MSG_SPEC);
  if (result.hadForeignBytes) {
    console.log("Предупреждение: блок дописан после чужого хука; ранний exit/exec может обойти проверку memory:.");
  }
  console.log("megamemory: commit-msg установлен.");
}
