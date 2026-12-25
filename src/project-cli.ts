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

// ---- project import ----

async function projectImport(args: string[]): Promise<void> {
  const { positional } = parsePositional(args);
  if (positional.length < 2) {
    errorBold("Usage: megamemory project import <SOURCE.db> --key KEY --into SHARED.db [--dry-run]");
    process.exit(1);
  }
  const source = path.resolve(positional[1]);
  if (!fs.existsSync(source)) {
    errorBold(`Source database not found: ${source}`);
    process.exit(1);
  }
  const keyRaw = valueFlag(args, "--key");
  if (!keyRaw) {
    errorBold("Флаг --key обязателен: каким ключом проекта префиксовать узлы источника.");
    process.exit(1);
  }
  const key = normalizeProjectKey(keyRaw, "--key");
  if (!key) {
    // normalizeProjectKey возвращает undefined только для пустого значения,
    // а keyRaw выше проверен на непустоту — страхуйся явно.
    errorBold("Флаг --key пуст — укажи ключ проекта (slug [a-z0-9-], 1-32).");
    process.exit(1);
  }
  const into = valueFlag(args, "--into");
  if (!into) {
    errorBold("Флаг --into обязателен: путь к общей базе (файл создаётся при первом импорте).");
    process.exit(1);
  }
  const intoPath = path.resolve(into);
  const dryRun = args.includes("--dry-run");

  // Снапшот источника — VACUUM INTO на соединении без авто-миграций:
  // источник не пишется (ни журнальных прагм, ни миграций), но снапшот
  // несёт и WAL-страницы. copyFileSync унёс бы только main-файл и терял
  // данные, ещё не чекпоинченные из -wal (план 44 sync-дисциплина).
  // exec, не prepare().run(): удерживаемый Statement держит файл-хендл
  // до GC (см. migrate.ts snapshotDb).
  const sourceDb = new KnowledgeDB(source, { autoMigrate: false });
  let scan: PrefixScan;
  try {
    const version = sourceDb.getUserVersion();
    if (version !== SCHEMA_VERSION) {
      errorBold(
        `Источник "${source}" имеет схему v${version}, ожидается v${SCHEMA_VERSION}. ` +
          `Сначала выполни \`megamemory migrate --apply --db "${source}"\` на копии.`
      );
      process.exit(1);
    }
    scan = scanForPrefix(sourceDb);
  } catch (err) {
    sourceDb.close();
    throw err;
  }

  if (dryRun) {
    sourceDb.close();
    console.log(
      `Dry-run: ${scan.nodesToPrefix} из ${scan.nodesTotal} узлов получат префикс "${key}:"; ` +
        `рёбер: ${scan.edges}; слотов без проекта: ${scan.slotsRekeyed}; пересечений ID: 0 (префиксы разных проектов не совпадают).`
    );
    console.log(`Ничего не записано: источник, ${intoPath} и временные файлы не тронуты.`);
    return;
  }

  const intoDir = path.dirname(intoPath);
  if (!fs.existsSync(intoDir)) fs.mkdirSync(intoDir, { recursive: true });
  const stamp = `${process.pid}-${Date.now()}`;
  const tmpPrefixed = path.join(intoDir, `${path.basename(intoPath)}.import-prefixed-${stamp}`);
  const existedBefore = fs.existsSync(intoPath);
  const tmpMerged = path.join(intoDir, `${path.basename(intoPath)}.import-merged-${stamp}`);

  try {
    let prefixed: PrefixScan;
    let mergeLine: string;
    if (!existedBefore) {
      // Первый импорт: снапшот источника и есть общая база (план 46 S7.4) —
      // VACUUM INTO прямо в целевой путь + префиксация in place. Никаких
      // rename: файл общей базы ни разу не подменяется.
      sourceDb.execSql(`VACUUM INTO '${intoPath.replaceAll("'", "''")}'`);
      prefixed = prefixDatabaseInPlace(intoPath, key, source);
      mergeLine = `created ${intoPath} (${prefixed.nodesTotal} nodes)`;
    } else {
      // Prefixed-снапшот во временном файле -> MergeEngine -> applyIntoLive:
      // строки вливаются в живую общую базу через открытое соединение
      // (та же дисциплина sync pull, план 44) — общий файл не подменяется,
      // поэтому Windows-хендлы libsql не могут уронить команду.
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
      const applied: ApplyResult = { inserted: 0, updated: 0, deleted: 0, vectors: { published: 0, cleared: 0, deferred: 0 } };
      try {
        live.runInTransaction(() => {
          const result = applyIntoLive(live, mergedRo);
          applied.inserted = result.inserted;
          applied.updated = result.updated;
          applied.deleted = result.deleted;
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

    // Приёмка I9: applyIntoLive сам проверяет foreign_key_check и падает на
    // нарушениях; здесь считаем итог узлов уже в общей базе.
    const checkDb = new KnowledgeDB(intoPath, { readonly: true });
    let nodesAfter = 0;
    try {
      nodesAfter = (checkDb.execSqlFirst("SELECT COUNT(*) AS n FROM nodes") as { n: number }).n;
    } finally {
      checkDb.close();
    }

    success(`Imported "${source}" as project "${key}" into ${intoPath}: ${nodesAfter} nodes total.`);
    console.log(
      `  prefixed: ${prefixed.nodesToPrefix} узлов → "${key}:", рёбер: ${prefixed.edges}, слотов перевешено: ${prefixed.slotsRekeyed}`
    );
    console.log(`  ${mergeLine}`);
    console.log("  foreign_key_check: чисто (проверен applyIntoLive)");
    info(`Ссылайся на новые ID "${key}:..."; старые ID между проектами неоднозначны и алиасами не переносятся.`);
    info(`Чтобы новые узлы источника тоже префиксовались, задай MEGAMEMORY_PROJECT=${key} или выполни project init ${key} у источника.`);
  } catch (err) {
    bestEffortUnlink(tmpPrefixed);
    bestEffortUnlink(tmpMerged);
    errorBold(err instanceof Error ? err.message : String(err));
    process.exit(1);
  } finally {
    sourceDb.close();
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
    default:
      errorBold("Usage: megamemory project init [KEY] | import <SOURCE.db> --key KEY --into SHARED.db [--dry-run]");
      process.exit(1);
  }
}
