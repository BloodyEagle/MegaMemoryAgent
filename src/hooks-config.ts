import fs from "node:fs";
import path from "node:path";

/**
 * Попроектная конфигурация git-хуков MegaMemory в `<dbDir>/megamemory.config.json`.
 *
 * По умолчанию все группы хуков отключены (`false`). Отсутствие файла конфига,
 * секции `hooks` или отдельного ключа трактуется как `false`.
 */

export type SyncHookGroup = "save" | "merge" | "push";
export type ProjectHookGroup = SyncHookGroup | "commit-msg";

export const SYNC_HOOK_GROUPS: readonly SyncHookGroup[] = ["save", "merge", "push"] as const;
export const ALL_PROJECT_HOOK_GROUPS: readonly ProjectHookGroup[] = [
  "save",
  "merge",
  "push",
  "commit-msg",
] as const;

export interface ProjectHooksConfig {
  save: boolean;
  merge: boolean;
  push: boolean;
  commitMsg: boolean;
}

export interface ProjectHooksConfigReadResult {
  config: ProjectHooksConfig;
  filePath: string;
  exists: boolean;
  error?: string;
}

export const DEFAULT_PROJECT_HOOKS_CONFIG: Readonly<ProjectHooksConfig> = Object.freeze({
  save: false,
  merge: false,
  push: false,
  commitMsg: false,
});

const HOOK_KEY_MAP = [
  { jsonKey: "save", prop: "save" },
  { jsonKey: "merge", prop: "merge" },
  { jsonKey: "push", prop: "push" },
  { jsonKey: "commit_msg", prop: "commitMsg" },
] as const;

/**
 * Вернуть путь к `megamemory.config.json` рядом с указанной БД.
 * @param dbPath Путь к файлу `knowledge.db` проекта.
 * @returns Абсолютный путь к файлу конфигурации проекта.
 */
export function hooksConfigFileFor(dbPath: string): string {
  return path.join(path.dirname(path.resolve(dbPath)), "megamemory.config.json");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Разобрать список целей хуков из CLI-аргументов (через запятую и/или отдельными токенами).
 * @param tokens Позиционные аргументы или значения флага `--hooks`.
 * @param opts Ограничения допустимых целей (`syncOnly`, `allowNone`).
 * @returns Упорядоченный список уникальных групп хуков.
 */
export function parseHookTargets(
  tokens: string[],
  opts?: { syncOnly?: boolean; allowNone?: boolean }
): ProjectHookGroup[] {
  const syncOnly = opts?.syncOnly ?? false;
  const allowNone = opts?.allowNone ?? false;
  const allowedList = syncOnly
    ? allowNone
      ? "save, merge, push, sync, all, none"
      : "save, merge, push, sync, all"
    : allowNone
      ? "save, merge, push, commit-msg, sync, all, none"
      : "save, merge, push, commit-msg, sync, all";

  if (tokens.length === 0) {
    throw new Error(`Укажи хотя бы одну цель хуков: ${allowedList}.`);
  }

  const rawParts: string[] = [];
  for (const token of tokens) {
    const pieces = token.split(",");
    for (const piece of pieces) {
      const trimmed = piece.trim();
      if (trimmed.length === 0) {
        throw new Error(
          `Пустая цель хука в списке "${token}". Допустимые значения: ${allowedList}.`
        );
      }
      rawParts.push(trimmed);
    }
  }

  if (rawParts.length === 0) {
    throw new Error(`Укажи хотя бы одну цель хуков: ${allowedList}.`);
  }

  if (rawParts.includes("none")) {
    if (!allowNone) {
      throw new Error(`Цель "none" здесь не поддерживается. Допустимые значения: ${allowedList}.`);
    }
    if (rawParts.length > 1) {
      throw new Error(`Цель "none" нельзя совмещать с другими целями хуков.`);
    }
    return [];
  }

  const result: ProjectHookGroup[] = [];
  const seen = new Set<ProjectHookGroup>();

  const pushGroup = (group: ProjectHookGroup, raw: string): void => {
    if (seen.has(group)) {
      throw new Error(`Дублирующая цель хука "${group}" (в токене "${raw}").`);
    }
    seen.add(group);
    result.push(group);
  };

  for (const part of rawParts) {
    switch (part) {
      case "save":
      case "merge":
      case "push":
        pushGroup(part, part);
        break;
      case "commit-msg":
        if (syncOnly) {
          throw new Error(
            `Цель "commit-msg" не относится к sync-хукам. Допустимые значения: ${allowedList}.`
          );
        }
        pushGroup("commit-msg", part);
        break;
      case "sync":
        for (const group of SYNC_HOOK_GROUPS) {
          pushGroup(group, part);
        }
        break;
      case "all": {
        const groups: readonly ProjectHookGroup[] = syncOnly
          ? SYNC_HOOK_GROUPS
          : ALL_PROJECT_HOOK_GROUPS;
        for (const group of groups) {
          pushGroup(group, part);
        }
        break;
      }
      default:
        throw new Error(`Неизвестная цель хука "${part}". Допустимые значения: ${allowedList}.`);
    }
  }

  return result;
}

function parseHooksConfigObject(
  filePath: string,
  rawText: string,
  strict: boolean
): { root: Record<string, unknown>; config: ProjectHooksConfig; error?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const msg =
      `Конфиг "${filePath}" не читается как JSON: ${err instanceof Error ? err.message : String(err)}. ` +
      `Почини JSON в megamemory.config.json.`;
    if (strict) throw new Error(msg);
    return { root: {}, config: { ...DEFAULT_PROJECT_HOOKS_CONFIG }, error: msg };
  }

  if (!isPlainObject(parsed)) {
    const msg = `Конфиг "${filePath}" должен содержать JSON-объект на верхнем уровне. Почини JSON в megamemory.config.json.`;
    if (strict) throw new Error(msg);
    return { root: {}, config: { ...DEFAULT_PROJECT_HOOKS_CONFIG }, error: msg };
  }

  const hooksSection = parsed.hooks;
  if (hooksSection === undefined) {
    return { root: parsed, config: { ...DEFAULT_PROJECT_HOOKS_CONFIG } };
  }

  if (!isPlainObject(hooksSection)) {
    const msg = `Конфиг "${filePath}": секция "hooks" должна быть JSON-объектом. Почини megamemory.config.json.`;
    if (strict) throw new Error(msg);
    return { root: parsed, config: { ...DEFAULT_PROJECT_HOOKS_CONFIG }, error: msg };
  }

  const config: ProjectHooksConfig = { ...DEFAULT_PROJECT_HOOKS_CONFIG };
  const errors: string[] = [];

  for (const { jsonKey, prop } of HOOK_KEY_MAP) {
    const value = hooksSection[jsonKey];
    if (value === undefined) continue;
    if (typeof value !== "boolean") {
      const msg =
        `Конфиг "${filePath}": hooks.${jsonKey} должен быть boolean (true/false), ` +
        `получено ${JSON.stringify(value)}.`;
      if (strict) throw new Error(msg);
      errors.push(msg);
      continue;
    }
    config[prop] = value;
  }

  return {
    root: parsed,
    config,
    ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
  };
}

/**
 * Прочитать попроектный конфиг git-хуков рядом с БД.
 * @param dbPath Путь к файлу БД проекта.
 * @param opts `strict: true` бросает ошибку при битом JSON или не-булевых ключах `hooks.*`.
 * @returns Прочитанный конфиг, путь файла, флаг существования и опциональная ошибка.
 */
export function readProjectHooksConfig(
  dbPath: string,
  opts?: { strict?: boolean }
): ProjectHooksConfigReadResult {
  const filePath = hooksConfigFileFor(dbPath);
  const strict = opts?.strict ?? false;

  if (!fs.existsSync(filePath)) {
    return {
      config: { ...DEFAULT_PROJECT_HOOKS_CONFIG },
      filePath,
      exists: false,
    };
  }

  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    const msg = `Не удалось прочитать конфиг "${filePath}": ${err instanceof Error ? err.message : String(err)}.`;
    if (strict) throw new Error(msg);
    return {
      config: { ...DEFAULT_PROJECT_HOOKS_CONFIG },
      filePath,
      exists: true,
      error: msg,
    };
  }

  const parsed = parseHooksConfigObject(filePath, rawText, strict);
  return {
    config: parsed.config,
    filePath,
    exists: true,
    ...(parsed.error ? { error: parsed.error } : {}),
  };
}

export function writeConfigFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  const tmpName = `.megamemory.config.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  fs.writeFileSync(tmpPath, content, "utf-8");
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EBUSY" || code === "EPERM") {
      try {
        fs.copyFileSync(tmpPath, filePath);
      } finally {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
      return;
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

/**
 * Атомарно обновить секцию `hooks` в `megamemory.config.json`, сохранив все соседние секции.
 * @param dbPath Путь к файлу БД проекта.
 * @param patch Частичное обновление флагов `save`, `merge`, `push`, `commitMsg`.
 * @param opts `createDir: false` не создаёт каталог БД, если его и файла конфига нет;
 *             `onlyIfExists: true` обновляет файл только если он уже существует.
 * @returns Итоговый конфиг хуков после применения патча.
 */
export function writeProjectHooksConfig(
  dbPath: string,
  patch: Partial<ProjectHooksConfig>,
  opts?: { createDir?: boolean; onlyIfExists?: boolean }
): ProjectHooksConfig {
  const filePath = hooksConfigFileFor(dbPath);
  const dir = path.dirname(filePath);
  const fileExists = fs.existsSync(filePath);
  const createDir = opts?.createDir ?? true;
  const onlyIfExists = opts?.onlyIfExists ?? false;

  let root: Record<string, unknown> = {};
  let current: ProjectHooksConfig = { ...DEFAULT_PROJECT_HOOKS_CONFIG };

  if (fileExists) {
    const rawText = fs.readFileSync(filePath, "utf-8");
    const parsed = parseHooksConfigObject(filePath, rawText, true);
    root = parsed.root;
    current = parsed.config;
  }

  const next: ProjectHooksConfig = {
    save: patch.save ?? current.save,
    merge: patch.merge ?? current.merge,
    push: patch.push ?? current.push,
    commitMsg: patch.commitMsg ?? current.commitMsg,
  };

  if (!fileExists) {
    if (onlyIfExists) {
      return next;
    }
    if (!createDir && !fs.existsSync(dir)) {
      return next;
    }
    fs.mkdirSync(dir, { recursive: true });
  }

  const existingHooks = isPlainObject(root.hooks) ? { ...root.hooks } : {};
  existingHooks.save = next.save;
  existingHooks.merge = next.merge;
  existingHooks.push = next.push;
  existingHooks.commit_msg = next.commitMsg;

  const nextRoot: Record<string, unknown> = {
    ...root,
    hooks: existingHooks,
  };

  writeConfigFileAtomic(filePath, `${JSON.stringify(nextRoot, null, 2)}\n`);
  return next;
}
