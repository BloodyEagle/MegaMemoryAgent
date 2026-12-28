import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Корень `src/` — ESM не даёт `__dirname`. */
const SRC_ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * План 47 S3 / инвариант I3: SQLite-утечки живут только в `src/storage/`.
 *
 * Запрещённые шаблоны — ровно те, что делают backend несменным: импорт
 * драйвера, сырые `execSql*`, `pragma(`, `sqlite_master`, диалектные
 * конструкции (`datetime('now')`, `julianday`, `INSERT OR …`, `ON CONFLICT`,
 * `rowid`).
 *
 * Почему со allowlist: волна W2 делается по модулям, и страж появляется ДО
 * того, как последний модуль переедет. Список ниже — явный долг: новый файс
 * с утечкой падает (тест 1), а починенный файл обязан выйти из списка (тест 2).
 * Количество совпадений внутри разрешённого файла не пинуется намеренно —
 * иначе любая правка `merge.ts` роняла бы страж, и его стали бы отключать.
 *
 * Комментарии снимаются: страж ищет утечки в коде, а не в тексте рядом
 * (`types.ts` упоминает rowid в описании поля — это не утечка).
 */

const FORBIDDEN: Array<{ name: string; pattern: RegExp }> = [
  { name: "импорт libsql", pattern: /from\s+["']libsql["']/ },
  { name: "execSql*", pattern: /\bexecSql(?:First|All|Run)?\s*\(/ },
  { name: "pragma(", pattern: /\.pragma\s*\(/ },
  { name: "sqlite_master", pattern: /sqlite_master/ },
  { name: "datetime('now')", pattern: /datetime\(['"]now['"]\)/ },
  { name: "julianday", pattern: /julianday\s*\(/ },
  { name: "INSERT OR REPLACE/IGNORE", pattern: /INSERT\s+OR\s+(?:REPLACE|IGNORE)/i },
  { name: "ON CONFLICT", pattern: /ON\s+CONFLICT/i },
  { name: "rowid", pattern: /\browid\b/i },
];

/**
 * Прод-модули с ещё не вынесенным сырым SQL. Убирать по мере миграции в
 * `src/storage/`; появление нового имени — падение стража.
 */
const KNOWN_LEAKS = new Set<string>([
  "src/auto-migrate.ts",
  "src/consolidate.ts",
  "src/digest-priority.ts",
  "src/digest-sources.ts",
  "src/digest.ts",
  "src/doctor.ts",
  "src/embeddings.ts",
  "src/freshness.ts",
  "src/funnel.ts",
  "src/health.ts",
  "src/merge-conflicts.ts",
  "src/merge.ts",
  "src/migrate-schema.ts",
  "src/migrate.ts",
  "src/next-hints.ts",
  "src/passport.ts",
  "src/project-cli.ts",
  "src/project-transfer.ts",
  "src/provenance.ts",
  "src/scan-expiry.ts",
  "src/search.ts",
  "src/sessions.ts",
  "src/stub.ts",
  "src/support-baselines.ts",
  "src/sync-apply.ts",
  "src/sync.ts",
  "src/task-context.ts",
  "src/tools.ts",
]);

/** Снять комментарии, чтобы не ловить упоминания в тексте. */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .split("\n")
    .map((line) => (/^\s*(\/\/|\*)/.test(line) ? "" : line.replace(/\s\/\/.*$/, "")))
    .join("\n");
}

function listSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "storage") continue; // сюда утечки и относятся
      out.push(...listSources(full));
      continue;
    }
    if (!/\.ts$/.test(entry.name) || entry.name.endsWith(".d.ts")) continue;
    out.push(full);
  }
  return out;
}

function scanLeaks(): Array<{ file: string; hits: string[] }> {
  const offenders: Array<{ file: string; hits: string[] }> = [];
  for (const full of listSources(SRC_ROOT)) {
    // Тесты — легаси-потребители `execSql*`: их переводит волна W3 вместе с
    // async-портом, страж на них не действует (план §6).
    const relative = path.relative(SRC_ROOT, full).replaceAll("\\", "/");
    if (relative.includes("__tests__/")) continue;
    const text = stripComments(fs.readFileSync(full, "utf8"));
    const hits = FORBIDDEN.filter((entry) => entry.pattern.test(text)).map((entry) => entry.name);
    if (hits.length > 0) offenders.push({ file: `src/${relative}`, hits });
  }
  return offenders.sort((a, b) => a.file.localeCompare(b.file));
}

describe("storage boundary", () => {
  it("no new SQLite leaks outside src/storage", () => {
    const unexpected = scanLeaks()
      .filter((offender) => !KNOWN_LEAKS.has(offender.file))
      .map((offender) => `${offender.file}: ${offender.hits.join(", ")}`);
    expect(
      unexpected,
      "Сырой SQLite-SQL вне src/storage/. Добавь типизированный метод в ядро " +
        "и вызывай его; новые имена в KNOWN_LEAKS не добавляются."
    ).toEqual([]);
  });

  it("known-leak allowlist has no stale entries", () => {
    const stillLeaking = new Set(scanLeaks().map((offender) => offender.file));
    const stale = [...KNOWN_LEAKS].filter((file) => !stillLeaking.has(file));
    expect(
      stale,
      "Эти модули больше не текут — убери их из KNOWN_LEAKS, чтобы список оставался правдой."
    ).toEqual([]);
  });

  it("storage never imports the public db facade (no cycle)", () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.ts$/.test(entry.name)) continue;
        const text = fs.readFileSync(full, "utf8");
        if (/from\s+["'](?:\.\.\/)+db\.js["']/.test(text)) {
          offenders.push(path.relative(path.resolve(__dirname, ".."), full).replaceAll("\\", "/"));
        }
      }
    };
    walk(path.resolve(SRC_ROOT, "storage"));
    expect(offenders, "storage → db даст цикл: импортируй из ./core.js или ../../types.js").toEqual([]);
  });
});
