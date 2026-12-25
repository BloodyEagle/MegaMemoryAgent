import fs from "node:fs";
import { hooksConfigFileFor, writeConfigFileAtomic } from "./hooks-config.js";

/**
 * План 46 S1: ключ проекта и префиксация ID узлов.
 *
 * «Проект» в текущей архитектуре равен одной базе; когда несколько процессов
 * MCP работают с одной общей базой (MEGAMEMORY_DB_PATH смотрит в один файл),
 * ключ проекта даёт namespace в идентификаторах: новые узлы получают ID вида
 * `<key>:<slug>`, и два проекта с одинаковыми именами не перетирают друг
 * друга. Изоляции данных ключ не вводит (план 46 §3): поиск, merge, sync
 * видят всю базу, межпроектные рёбра — обычные рёбра между префиксованными
 * ID. `:` в ID узлов не встречается (makeId вырезает его), поэтому разбор
 * префикса однозначен.
 *
 * Источник ключа (приоритет): env MEGAMEMORY_PROJECT → секция `project.key`
 * в `<dbDir>/megamemory.config.json` → пустая строка «без проекта». Один
 * процесс MCP = один ключ, вычисленный при старте.
 */

const PROJECT_KEY_RE = /^[a-z0-9-]{1,32}$/;
const NODE_PREFIX_RE = /^([a-z0-9-]{1,32}):(.+)$/s;

/**
 * Нормализовать сырое значение ключа: trim + lowercase, пустое → undefined
 * («без проекта»), невалидное → явная ошибка вместо молчаливой обрезки.
 */
export function normalizeProjectKey(raw: string, origin: string): string | undefined {
  const text = raw.trim().toLowerCase();
  if (text === "") return undefined;
  if (!PROJECT_KEY_RE.test(text)) {
    throw new Error(
      `${origin}: "${raw}" — недопустимый ключ проекта. Нужен slug из латиницы, цифр и дефисов ` +
        `длиной 1–32, без ":" и "/" (напр. "kaeru"); пустое значение — режим «без проекта».`
    );
  }
  return text;
}

/** Ключ из env MEGAMEMORY_PROJECT; не задан или пуст → undefined. */
export function projectKeyFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.MEGAMEMORY_PROJECT;
  if (raw === undefined) return undefined;
  return normalizeProjectKey(raw, "MEGAMEMORY_PROJECT");
}

/**
 * Ключ из секции `project.key` в `<dbDir>/megamemory.config.json`.
 * Файла или секции нет → undefined; невалидный JSON или не-строчный key —
 * явная ошибка (та же дисциплина, что hooks-config/expiry).
 */
export function projectKeyFromConfig(dbPath: string): string | undefined {
  const file = hooksConfigFileFor(dbPath);
  let parsed: unknown;
  try {
    if (!fs.existsSync(file)) return undefined;
    parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (err) {
    throw new Error(
      `Конфиг "${file}" не читается как JSON: ${err instanceof Error ? err.message : String(err)}. ` +
        `Почини файл — ключ проекта не определяется молчаливым умолчанием.`
    );
  }
  const project = (parsed as { project?: unknown } | null)?.project;
  if (project === undefined) return undefined;
  if (typeof project !== "object" || project === null || Array.isArray(project)) {
    throw new Error(`Конфиг "${file}": секция "project" должна быть JSON-объектом.`);
  }
  const key = (project as { key?: unknown }).key;
  if (key === undefined) return undefined;
  if (typeof key !== "string") {
    throw new Error(
      `Конфиг "${file}": project.key должен быть строкой (slug [a-z0-9-]), получено ${JSON.stringify(key)}.`
    );
  }
  return normalizeProjectKey(key, `Конфиг "${file}" (project.key)`);
}

/**
 * Итоговый ключ процесса: env → конфиг → "" («без проекта», полная
 * обратная совместимость — ни один ID не меняется).
 */
export function resolveProjectKey(dbPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = projectKeyFromEnv(env);
  if (fromEnv !== undefined) return fromEnv;
  const fromConfig = projectKeyFromConfig(dbPath);
  if (fromConfig !== undefined) return fromConfig;
  return "";
}

/**
 * Атомарно записать `project.key` в `<dbDir>/megamemory.config.json`,
 * сохранив соседние секции (hooks, expiry — план 46 S6).
 */
export function writeProjectKeyConfig(dbPath: string, key: string): void {
  const valid = normalizeProjectKey(key, "project.key");
  if (valid === undefined) {
    throw new Error("project.key: пустое значение нельзя записать — убери секцию project вместо этого.");
  }
  const file = hooksConfigFileFor(dbPath);
  let root: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    // Чтение здесь НЕ strict: init обязан суметь починить файл конфига
    // своей секцией, а не падать навсегда. Невалидный соседний JSON
    // затирается — это единственный способ выйти из сломанного конфига.
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        root = parsed as Record<string, unknown>;
      }
    } catch {
      root = {};
    }
  }
  const project = typeof root.project === "object" && root.project !== null && !Array.isArray(root.project)
    ? { ...(root.project as Record<string, unknown>) }
    : {};
  project.key = valid;
  writeConfigFileAtomic(file, `${JSON.stringify({ ...root, project }, null, 2)}\n`);
}

/**
 * Namespace узла: ключ префикса, если ID вида `<key>:...`, иначе undefined.
 * Распознаётся любой валидный префикс — межпроектные рёбра связывают узлы
 * разных проектов, и `projectOfNodeId` должен видеть оба.
 */
export function projectOfNodeId(id: string): string | undefined {
  const m = NODE_PREFIX_RE.exec(id);
  return m ? m[1] : undefined;
}

/**
 * Добавить префикс проекта к ID. Идемпотентно: ID уже с каким-либо
 * префиксом (свой или чужой — наследуется от parent_id) остаётся как есть.
 * Пустой ключ — no-op (режим «без проекта»).
 */
export function prefixNodeId(id: string, projectKey: string): string {
  if (!projectKey) return id;
  return projectOfNodeId(id) !== undefined ? id : `${projectKey}:${id}`;
}

/** Снять префикс проекта, если он есть. */
export function stripProjectPrefix(id: string): string {
  const m = NODE_PREFIX_RE.exec(id);
  return m ? m[2] : id;
}

/** Ребро связывает разные проекты (для диагностики/статистики, не фильтрации). */
export function isCrossProjectEdge(fromId: string, toId: string): boolean {
  return projectOfNodeId(fromId) !== projectOfNodeId(toId);
}
