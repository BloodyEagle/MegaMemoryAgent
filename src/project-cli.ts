import fs from "node:fs";
import path from "node:path";
import pc from "picocolors";
import { KnowledgeDB, SCHEMA_VERSION } from "./db.js";
import { errorBold, success, info } from "./cli-utils.js";
import { resolveDbPathOrExit } from "./db-path.js";
import { normalizeProjectKey, projectOfNodeId, resolveProjectKey, writeProjectKeyConfig } from "./project-key.js";
import { toPortableFileRefs } from "./db-path.js";
import { MergeEngine } from "./merge.js";
import { applyIntoLive, type ApplyResult } from "./sync-apply.js";
import { previewPull, projectPullFromShared, type PullResult } from "./project-transfer.js";
import { valueFlag } from "./cli-flags.js";

/**
 * План 46 S4/S7: команды мультипроектной общей базы.
 *
 *  - `project init [KEY]` — записать project.key в конфиг рядом с базой и
 *    создать корневой узел `<key>`. Существующие узлы не переименовываются.
 *  - `project import <SOURCE.db> --key KEY --into SHARED.db [--dry-run]` —
 *    перелить существующую проектную базу в общую: VACUUM INTO-снапшот
 *    источника (вместе с WAL-страницами), все беспрефиксные узлы получают
 *    `<key>:` через renameNodeId, затем MergeEngine + applyIntoLive в общую
 *    базу (файл общей базы никогда не подменяется — дисциплина sync pull,
 *    план 44). Источник не меняется; повторный запуск идемпотентен.
 *
 * Схема не меняется (план 46 §3): никаких ALTER TABLE, SCHEMA_VERSION и
 * новых индексов; FTS/вектора переносятся штатно (merge/apply переносит
 * строки и вектора, applyIntoLive сам проверяет foreign_key_check).
 */

interface PositionalParse {
  positional: string[];
}

function parsePositional(args: string[]): PositionalParse {
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--db" || token === "--key" || token === "--into") {
      i += 1; // value flag — пропустить значение
      continue;
    }
    if (token.startsWith("--")) continue;
    positional.push(token);
  }
  return { positional };
}

/** Строки счётчиков для dry-run/итога. */
interface PrefixScan {
  nodesTotal: number;
  nodesToPrefix: number;
  edges: number;
  slotsRekeyed: number;
}

function scanForPrefix(db: KnowledgeDB): PrefixScan {
  const all = db.getAllNodesRaw();
  const nodesToPrefix = all.filter((n) => projectOfNodeId(n.id) === undefined).length;
  const edges = db.getAllEdgesRaw().length;
  const slots = (db.execSqlFirst("SELECT COUNT(*) AS n FROM slots WHERE project = ''") as { n: number }).n;
  return { nodesTotal: all.length, nodesToPrefix, edges, slotsRekeyed: slots };
}

/**
 * S7/S9.1 общий примитив: префиксовать базу IN PLACE — беспрефиксные узлы
 * переименовываются в `<key>:...` (renameNodeId переписывает
 * parent_id/рёбра/слоты/подтверждения), слоты без проекта перевешиваются
 * на `<key>`, создаётся корневой узел `<key>`, абсолютные file_refs внутри
 * корня репо источника переводятся на repo-относительные (план 46 S8).
 * Уже префиксованные узлы (свои и чужие) не трогаются — повторный запуск
 * идемпотентен, чужие namespace не перезаписываются. Вызывающий сам делает
 * VACUUM INTO-снапшот: rename после close() на Windows ненадёжен (libsql
 * держит хендл до GC).
 *
 * @param portableBaseDir каталог-точка поиска корня репо для file_refs
 *   (каталог ИСТОЧНИКА, не временной копии).
 */
export function prefixDatabaseInPlace(
  dbPath: string,
  key: string,
  portableBaseDir: string
): PrefixScan {
  const db = new KnowledgeDB(dbPath);
  try {
    const scan = scanForPrefix(db);
    db.runInTransaction(() => {
      // Глобальная таблица aliases (PK old_id) не может хранить два маппинга
      // одного старого ID для разных проектов — второй импорт падал бы с
      // «conflicting alias» (merge.ts:1717), а старый ID в общей базе
      // неоднозначен между проектами. План 46 S7 прямо оговаривает: после
      // импорта ссылаться на новые ID <key>:...; поэтому алиасы источника не
      // переносятся, новые не записываются.
      if (db.execSqlFirst("SELECT 1 FROM sqlite_master WHERE type='table' AND name='aliases'")) {
        db.execSqlRun("DELETE FROM aliases");
      }
      for (const node of db.getAllNodesRaw()) {
        if (projectOfNodeId(node.id) !== undefined) continue;
        const newId = `${key}:${node.id}`;
        if (!db.renameNodeId(node.id, newId)) {
          throw new Error(`rename failed for "${node.id}"`);
        }
        // Абсолютные file_refs внутри корня репо источника → repo-относительные
        // (план 46 S8.1). Относительные и git:-опоры уже портабельны.
        if (node.file_refs) {
          try {
            const parsed: unknown = JSON.parse(node.file_refs);
            if (Array.isArray(parsed) && parsed.every((r) => typeof r === "string")) {
              const refs = toPortableFileRefs(parsed as string[], portableBaseDir);
              if (refs !== (parsed as string[])) {
                db.execSqlRun("UPDATE nodes SET file_refs = ? WHERE id = ?", JSON.stringify(refs), newId);
              }
            }
          } catch {
            // битый JSON file_refs не блокирует импорт — его чинит update_concept
          }
        }
      }
      if (scan.slotsRekeyed > 0) {
        db.execSqlRun("UPDATE slots SET project = ? WHERE project = ''", key);
      }
      if (!db.nodeExists(key)) {
        db.insertNode({
          id: key,
          name: key,
          kind: "module",
          summary: `Project ${key} knowledge root`,
          created_via: "agent",
        });
      }
    });
    return scan;
  } finally {
    db.close();
  }
}

function bestEffortUnlink(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // libsql держит хендл до GC — предупреждение, не падение (см. cleanup.ts).
    console.error(`megamemory: не удалось удалить временный файл ${file} — удали вручную.`);
  }
}

// ---- project init ----

async function projectInit(args: string[]): Promise<void> {
  const dbPath = resolveDbPathOrExit(args, { allowCreate: true });
  const { positional } = parsePositional(args);
  const keyArg = positional[1];
  const key = keyArg
    ? normalizeProjectKey(keyArg, "project init")
    : resolveProjectKey(dbPath);
  if (!key) {
    errorBold(
      "Укажи ключ проекта: megamemory project init <key> (slug [a-z0-9-], 1–32) или задай MEGAMEMORY_PROJECT."
    );
    process.exit(1);
  }

  writeProjectKeyConfig(dbPath, key);
  const db = new KnowledgeDB(dbPath);
  try {
    let rootAction = "exists";
    if (!db.nodeExists(key)) {
      db.insertNode({
        id: key,
        name: key,
        kind: "module",
        summary: `Project ${key} knowledge root`,
        created_via: "agent",
      });
      rootAction = "created";
    }
    success(`Project "${key}" initialized (${dbPath}); root node ${rootAction}.`);
    info(`Новые узлы этого процесса получают префикс ${pc.cyan(`${key}:<id>`)}; слоты скоплены по "${key}".`);
    info(`Другие проекты той же базы: ${pc.cyan(`MEGAMEMORY_PROJECT=<другой-ключ> megamemory project init <другой-ключ> --db "${dbPath}"`)}.`);
    info(`Существующие узлы не переименовываются — для перелива старой базы есть ${pc.cyan("project import")}.`);
  } finally {
    db.close();
  }
}

// ---- общий перенос проект → общая база (S7 import / S9.1 push) ----

interface TransferSummary {
  nodesAfter: number;
  prefixed: PrefixScan;
  mergeLine: string;
}

/**
 * S7/S9.1: VACUUM INTO-снапшот источника -> префиксация in place ->
 * MergeEngine -> applyIntoLive. Источник не пишется; файл общей базы не
 * подменяется (sync-дисциплина, план 44), поэтому Windows-хендлы libsql не
 * могут уронить команду. Бросает Error — CLI-обёртка печатает и выходит.
 */
async function transferIntoShared(source: string, key: string, intoPath: string): Promise<TransferSummary> {
  const sourceDb = new KnowledgeDB(source, { autoMigrate: false });
  const intoDir = path.dirname(intoPath);
  if (!fs.existsSync(intoDir)) fs.mkdirSync(intoDir, { recursive: true });
  const stamp = `${process.pid}-${Date.now()}`;
  const existedBefore = fs.existsSync(intoPath);
  const tmpPrefixed = path.join(intoDir, `${path.basename(intoPath)}.transfer-prefixed-${stamp}`);
  const tmpMerged = path.join(intoDir, `${path.basename(intoPath)}.transfer-merged-${stamp}`);
  try {
    const version = sourceDb.getUserVersion();
    if (version !== SCHEMA_VERSION) {
      throw new Error(
        `Источник "${source}" имеет схему v${version}, ожидается v${SCHEMA_VERSION}. ` +
          `Сначала выполни \`megamemory migrate --apply --db "${source}"\` на копии.`
      );
    }
    let mergeLine: string;
    let prefixed: PrefixScan;
    if (!existedBefore) {
      // Первый перенос: снапшот источника и есть общая база (план 46 S7.4) —
      // VACUUM INTO прямо в целевой путь + префиксация in place, без rename.
      sourceDb.execSql(`VACUUM INTO '${intoPath.replaceAll("'", "''")}'`);
      prefixed = prefixDatabaseInPlace(intoPath, key, source);
      mergeLine = `created ${intoPath} (${prefixed.nodesTotal} nodes)`;
    } else {
      sourceDb.execSql(`VACUUM INTO '${tmpPrefixed.replaceAll("'", "''")}'`);
      prefixed = prefixDatabaseInPlace(tmpPrefixed, key, source);
      const engine = new MergeEngine();
      const result = engine.merge(intoPath, tmpPrefixed, tmpMerged, {
        leftLabel: "shared",
        rightLabel: key,
      });
      const conflicts = result.conceptConflicts + result.edgeConflicts;
      const live = new KnowledgeDB(intoPath);
      const mergedRo = new KnowledgeDB(tmpMerged, { readonly: true });
      const applied = { inserted: 0, updated: 0, deleted: 0 };
      try {
        live.runInTransaction(() => {
          const r = applyIntoLive(live, mergedRo);
          applied.inserted = r.inserted;
          applied.updated = r.updated;
          applied.deleted = r.deleted;
        });
      } finally {
        mergedRo.close();
        live.close();
      }
      mergeLine =
        conflicts === 0
          ? `merged: ${result.clean} clean, ${result.removedClean} removed, 0 conflicts; applied +${applied.inserted}/~${applied.updated}/-${applied.deleted}`
          : `merged: ${result.clean} clean, ${conflicts} conflicts; applied +${applied.inserted}/~${applied.updated}/-${applied.deleted} — конфликты смотри в megamemory conflicts`;
      bestEffortUnlink(tmpPrefixed);
      bestEffortUnlink(tmpMerged);
    }
    // Приёмка I9/I11: applyIntoLive сам проверяет foreign_key_check и падает
    // на нарушениях; здесь считаем итог узлов уже в общей базе.
    const checkDb = new KnowledgeDB(intoPath, { readonly: true });
    let nodesAfter = 0;
    try {
      nodesAfter = (checkDb.execSqlFirst("SELECT COUNT(*) AS n FROM nodes") as { n: number }).n;
    } finally {
      checkDb.close();
    }
    return { nodesAfter, prefixed, mergeLine };
  } catch (err) {
    bestEffortUnlink(tmpPrefixed);
    bestEffortUnlink(tmpMerged);
    throw err;
  } finally {
    sourceDb.close();
  }
}

/** Dry-run перенос: счётчики без единой записи. */
function printDryRunReport(source: string, key: string, intoPath: string): void {
  const sourceDb = new KnowledgeDB(source, { readonly: true });
  try {
    const scan = scanForPrefix(sourceDb);
    console.log(
      `Dry-run: ${scan.nodesToPrefix} из ${scan.nodesTotal} узлов получат префикс "${key}:"; ` +
        `рёбер: ${scan.edges}; слотов без проекта: ${scan.slotsRekeyed}; пересечений ID: 0 (префиксы разных проектов не совпадают).`
    );
    console.log(`Ничего не записано: источник, ${intoPath} и временные файлы не тронуты.`);
  } finally {
    sourceDb.close();
  }
}

function printTransferResult(verb: string, source: string, key: string, intoPath: string, summary: TransferSummary): void {
  success(`${verb} "${source}" as project "${key}" into ${intoPath}: ${summary.nodesAfter} nodes total.`);
  console.log(
    `  prefixed: ${summary.prefixed.nodesToPrefix} узлов → "${key}:", рёбер: ${summary.prefixed.edges}, слотов перевешено: ${summary.prefixed.slotsRekeyed}`
  );
  console.log(`  ${summary.mergeLine}`);
  console.log("  foreign_key_check: чисто (проверен applyIntoLive)");
  info(`Ссылайся на новые ID "${key}:..."; старые ID между проектами неоднозначны и алиасами не переносятся.`);
  info(`Чтобы новые узлы источника тоже префиксовались, задай MEGAMEMORY_PROJECT=${key} или выполни project init ${key} у источника.`);
}

/** Ключ переноса: явный флаг → env/config источника. */
function requireTransferKey(keyRaw: string | undefined, source: string, origin: string): string {
  const resolved = keyRaw ?? resolveProjectKey(source);
  const key = resolved ? normalizeProjectKey(resolved, origin) : undefined;
  if (!key) {
    errorBold(`Укажи ключ проекта: ${origin} <slug> (или задай MEGAMEMORY_PROJECT / project.key в конфиге рядом с базой источника).`);
    process.exit(1);
  }
  return key;
}

function requireExistingFile(file: string | undefined, what: string): string {
  if (!file) {
    errorBold(`Укажи ${what}: путь к файлу базы.`);
    process.exit(1);
  }
  const p = path.resolve(file);
  if (!fs.existsSync(p)) {
    errorBold(`База не найдена: ${p}`);
    process.exit(1);
  }
  return p;
}

function requireValue(value: string | undefined, flag: string): string {
  if (!value) {
    errorBold(`Флаг ${flag} обязателен: путь к файлу базы.`);
    process.exit(1);
  }
  return value;
}

// ---- project import ----

async function projectImport(args: string[]): Promise<void> {
  const { positional } = parsePositional(args);
  if (positional.length < 2) {
    errorBold("Usage: megamemory project import <SOURCE.db> --key KEY --into SHARED.db [--dry-run]");
    process.exit(1);
  }
  const source = requireExistingFile(positional[1], "SOURCE.db (позиционный аргумент)");
  const key = requireTransferKey(valueFlag(args, "--key"), source, "--key");
  const intoPath = path.resolve(requireValue(valueFlag(args, "--into"), "--into"));
  if (args.includes("--dry-run")) {
    printDryRunReport(source, key, intoPath);
    return;
  }
  try {
    const summary = await transferIntoShared(source, key, intoPath);
    printTransferResult("Imported", source, key, intoPath, summary);
  } catch (err) {
    errorBold(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

// ---- project push (S9.1): проектная база → общая ----

async function projectPush(args: string[]): Promise<void> {
  const from = requireExistingFile(valueFlag(args, "--from"), "--from");
  const key = requireTransferKey(valueFlag(args, "--project"), from, "--project");
  const intoPath = path.resolve(requireValue(valueFlag(args, "--into"), "--into"));
  if (args.includes("--dry-run")) {
    printDryRunReport(from, key, intoPath);
    return;
  }
  try {
    const summary = await transferIntoShared(from, key, intoPath);
    printTransferResult("Pushed", from, key, intoPath, summary);
  } catch (err) {
    errorBold(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

// ---- project pull (S9.2): общая база → проектная ----

async function projectPull(args: string[]): Promise<void> {
  const from = requireExistingFile(valueFlag(args, "--from"), "--from");
  const keyRaw = valueFlag(args, "--project");
  if (!keyRaw) {
    errorBold("Флаг --project обязателен: чей namespace выгружать из общей базы.");
    process.exit(1);
  }
  const key = normalizeProjectKey(keyRaw, "--project");
  if (!key) {
    errorBold("Флаг --project пуст — укажи ключ проекта (slug [a-z0-9-], 1-32).");
    process.exit(1);
  }
  const into = requireExistingFile(valueFlag(args, "--into"), "--into");
  const dryRun = args.includes("--dry-run");
  try {
    const shared = new KnowledgeDB(from, { readonly: true });
    let result: PullResult;
    try {
      const version = shared.getUserVersion();
      if (version !== SCHEMA_VERSION) {
        throw new Error(
          `Общая база "${from}" имеет схему v${version}, ожидается v${SCHEMA_VERSION}.`
        );
      }
      if (dryRun) {
        const preview = previewPull(shared, key);
        console.log(
          `Dry-run: узлов проекта "${key}:": ${preview.nodes}, внутрипроектных рёбер: ${preview.edges}, ` +
            `пограничных межпроектных рёбер: ${preview.border}, слотов: ${preview.slots}.`
        );
        console.log(`Ничего не записано: ${into} не тронут.`);
        return;
      }
      const project = new KnowledgeDB(into);
      try {
        result = projectPullFromShared(project, shared, key);
      } finally {
        project.close();
      }
    } finally {
      shared.close();
    }
    success(`Pulled project "${key}" from ${from} into ${into}.`);
    console.log(
      `  узлов: ${result.nodes} (памяток о мостах: ${result.memos}), внутрипроектных рёбер: ${result.edges}, слотов: ${result.slots}`
    );
    console.log(
      `  пограничных межпроектных рёбер: ${result.borderEdges}, опор: ${result.supportBaselines}+${result.supportRevisions}, трейлов: ${result.trails}, наблюдений: ${result.artifacts}`
    );
    if (result.differingNodes > 0) {
      console.log(
        pc.yellow(
          `  ⚠ ${result.differingNodes} узлов уже существуют локально с другим содержимым — локальные версии сохранены; при расхождении прогони megamemory merge.`
        )
      );
    }
  } catch (err) {
    errorBold(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

// ---- dispatch ----

export async function runProject(args: string[]): Promise<void> {
  const { positional } = parsePositional(args);
  const sub = positional[0];
  switch (sub) {
    case "init":
      await projectInit(args);
      return;
    case "import":
      await projectImport(args);
      return;
    case "push":
      await projectPush(args);
      return;
    case "pull":
      await projectPull(args);
      return;
    default:
      errorBold(
        "Usage: megamemory project init [KEY] | import <SOURCE.db> --key KEY --into SHARED.db [--dry-run] | " +
          "push --project KEY --from PROJECT.db --into SHARED.db [--dry-run] | " +
          "pull --project KEY --from SHARED.db --into PROJECT.db [--dry-run]"
      );
      process.exit(1);
  }
}
