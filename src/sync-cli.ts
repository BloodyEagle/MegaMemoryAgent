import { spawnSync } from "node:child_process";
import path from "node:path";
import { valueFlag } from "./cli-flags.js";
import { resolveDbPath } from "./db-path.js";
import { syncPull, syncPush, syncStatus } from "./sync.js";
import { inspectSyncHooks, syncInit, syncUninstall } from "./sync-init.js";

const KNOWN_SUBCOMMANDS = new Set(["init", "pull", "push", "status", "uninstall"]);

function parseSyncArgs(args: string[]): {
  subcommand: string;
  repo?: string;
  dryRun: boolean;
  quiet: boolean;
  resolveConflict: boolean;
  adoptBase: boolean;
} {
  const repo = valueFlag(args, "--repo");
  valueFlag(args, "--db");

  let dryRun = false;
  let quiet = false;
  let resolveConflict = false;
  let adoptBase = false;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--repo" || token === "--db") {
      i++;
      continue;
    }
    if (token.startsWith("--repo=") || token.startsWith("--db=")) continue;
    if (token === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (token === "--quiet") {
      quiet = true;
      continue;
    }
    if (token === "--resolve-conflict") {
      resolveConflict = true;
      continue;
    }
    if (token === "--adopt-base") {
      adoptBase = true;
      continue;
    }
    if (token.startsWith("-")) {
      throw new Error(`megamemory sync: неизвестный флаг ${token}.`);
    }
    positional.push(token);
  }

  if (positional.length !== 1 || !KNOWN_SUBCOMMANDS.has(positional[0])) {
    throw new Error(
      "Использование: megamemory sync init|pull|push|status|uninstall "
      + "[--repo PATH] [--db PATH] [--dry-run] [--quiet] [--resolve-conflict] [--adopt-base].",
    );
  }

  const subcommand = positional[0];
  if ((resolveConflict || adoptBase || quiet) && subcommand !== "pull") {
    throw new Error(`megamemory sync ${subcommand}: флаги --quiet/--resolve-conflict/--adopt-base допустимы только для sync pull.`);
  }
  if (dryRun && subcommand !== "pull" && subcommand !== "push") {
    throw new Error(`megamemory sync ${subcommand}: флаг --dry-run допустим только для sync pull и sync push.`);
  }

  return { subcommand, repo, dryRun, quiet, resolveConflict, adoptBase };
}

/**
 * CLI entrypoint for `megamemory sync <subcommand>`.
 * @param args Arguments after `sync`.
 */
export async function runSync(args: string[]): Promise<void> {
  const parsed = parseSyncArgs(args);

  if (parsed.subcommand === "init") {
    // S4e #2: resolve live DB through the standard resolver (--db -> MEGAMEMORY_DB_PATH -> cwd),
    // unless --repo was passed without --db/env (in which case default to <repo>/.megamemory/knowledge.db).
    const explicitDb = valueFlag(args, "--db");
    const envDb = process.env.MEGAMEMORY_DB_PATH?.trim();
    const dbPath = !explicitDb && !envDb && parsed.repo
      ? path.join(path.resolve(parsed.repo), ".megamemory", "knowledge.db")
      : resolveDbPath(args, { allowCreate: true });
    const repoPath = parsed.repo ? path.resolve(parsed.repo) : undefined;
    const res = syncInit({ repoPath, dbPath });
    const statusLabel = (s: "installed" | "updated" | "already_present"): string =>
      s === "installed" ? "блок добавлен" : s === "updated" ? "блок обновлён" : "уже настроен";
    const hookStatusLabel = (s: "installed" | "updated" | "already_present"): string =>
      s === "installed" ? "установлен" : s === "updated" ? "обновлён" : "уже установлен";
    console.log(`Репозиторий: ${res.repoRoot}`);
    console.log(`База (rel):  ${res.relDbPath}`);
    console.log(`core.hooksPath: ${res.hooksDirNote}`);
    console.log(`.gitignore: ${statusLabel(res.gitignoreStatus)}`);
    console.log(`.gitattributes: ${statusLabel(res.gitattributesStatus)}`);
    for (const [name, info] of Object.entries(res.hooks)) {
      console.log(`Хук ${name}: ${hookStatusLabel(info.status)} (${info.path})`);
    }
    if (res.snapshotAction === "created") {
      console.log(`Создан первый снимок: ${res.sharedPath}`);
      console.log(`Закоммить .gitignore, .gitattributes и ${res.relDir}/shared.db.`);
    } else if (res.snapshotAction === "existing_shared") {
      console.log(`Снимок ${res.sharedPath} уже существует (не перезаписан) — выполни megamemory sync pull.`);
    } else {
      console.log("Живая база ещё не создана — выполни megamemory sync push после первого запуска MCP.");
    }
    return;
  }

  if (parsed.subcommand === "uninstall") {
    const repoPath = parsed.repo ? path.resolve(parsed.repo) : process.cwd();
    const res = syncUninstall(repoPath);
    console.log(`Репозиторий: ${res.repoRoot}`);
    for (const [name, st] of Object.entries(res.hooks)) {
      console.log(`Хук ${name}: ${st === "removed" ? "удалён" : "отсутствует"}`);
    }
    console.log(`.gitignore: ${res.gitignoreStatus === "removed" ? "блок удалён" : "блок отсутствует"}`);
    console.log(`.gitattributes: ${res.gitattributesStatus === "removed" ? "блок удалён" : "блок отсутствует"}`);
    console.log("Файлы баз данных не изменены.");
    return;
  }

  const explicitDb = valueFlag(args, "--db");
  const envDb = process.env.MEGAMEMORY_DB_PATH?.trim();
  let dbPath: string;
  if (!explicitDb && !envDb && parsed.repo) {
    // Plan 44 (P2-3): honor --repo when --db and MEGAMEMORY_DB_PATH are not explicitly set.
    const probe = spawnSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: path.resolve(parsed.repo),
      encoding: "utf8",
      shell: false,
      timeout: 30_000,
      windowsHide: true,
    });
    const baseDir = probe.status === 0 && probe.stdout.trim()
      ? probe.stdout.trim()
      : path.resolve(parsed.repo);
    dbPath = path.join(baseDir, ".megamemory", "knowledge.db");
  } else {
    dbPath = resolveDbPath(args, { allowCreate: true });
  }

  if (parsed.subcommand === "pull") {
    const res = await syncPull({
      dbPath,
      repoPath: parsed.repo,
      dryRun: parsed.dryRun,
      quiet: parsed.quiet,
      resolveConflict: parsed.resolveConflict,
      adoptBase: parsed.adoptBase,
    });

    if (res.action === "not_configured") {
      if (!parsed.quiet) console.log("megamemory sync pull: shared.db не найден (sync не настроен).");
      return;
    }
    if (res.action === "up_to_date") {
      if (!parsed.quiet) console.log("megamemory sync pull: база актуальна, изменений нет.");
      return;
    }
    if (res.action === "adopted") {
      console.log(`megamemory sync pull --adopt-base: base.db обновлён из shared.db (живая база не изменена).`);
      console.log(`Разошедшихся узлов (будут опубликованы при следующем sync push): ${res.divergedNodes ?? 0}`);
      return;
    }
    if (res.action === "dry_run" && res.plan) {
      console.log("megamemory sync pull --dry-run (ничего не записано):");
      console.log(`  узлы:  +${res.plan.nodesInserted} ~${res.plan.nodesUpdated} -${res.plan.nodesDeleted}`);
      console.log(`  рёбра: +${res.plan.edgesInserted} ~${res.plan.edgesUpdated} -${res.plan.edgesDeleted}`);
      console.log(`  всего строк к вставке: ${res.plan.inserted}, обновлению: ${res.plan.updated}, удалению: ${res.plan.deleted}`);
      console.log(`  разрешено по base: ${res.plan.resolvedByBase}, защищённых tombstone: ${res.plan.protectedTombstones}`);
      console.log(`  конфликтов узлов: ${res.plan.conceptConflicts}, конфликтов рёбер: ${res.plan.edgeConflicts}`);
      return;
    }
    if (res.action === "conflict_resolved") {
      const a = res.apply;
      console.log("megamemory sync pull --resolve-conflict: конфликт shared.db объединён и опубликован.");
      if (a) {
        console.log(`  применено в живую базу: +${a.inserted} ~${a.updated} -${a.deleted}`);
      }
      if (res.merge && (res.merge.conceptConflicts > 0 || res.merge.edgeConflicts > 0)) {
        console.log(
          `  конфликтов в графе: узлов=${res.merge.conceptConflicts}, рёбер=${res.merge.edgeConflicts} — выполни megamemory conflicts.`,
        );
      }
      const rel = res.gitRelativeSharedPath ?? ".megamemory/shared.db";
      console.log(`Следующий шаг: git add ${rel} && git commit (или git rebase --continue при rebase).`);
      return;
    }

    // action === "applied"
    const a = res.apply;
    const m = res.merge;
    if (!parsed.quiet || (m && (m.conceptConflicts > 0 || m.edgeConflicts > 0))) {
      console.log(
        `megamemory sync pull: применено +${a?.inserted ?? 0} ~${a?.updated ?? 0} -${a?.deleted ?? 0}`
        + (m?.resolvedByBase ? ` (разрешено по base: ${m.resolvedByBase})` : ""),
      );
      if (m && (m.conceptConflicts > 0 || m.edgeConflicts > 0)) {
        console.log(
          `Обнаружены конфликты (узлов: ${m.conceptConflicts}, рёбер: ${m.edgeConflicts}) — выполни megamemory conflicts.`,
        );
      }
    }
    return;
  }

  if (parsed.subcommand === "push") {
    const res = syncPush({ dbPath, dryRun: parsed.dryRun });
    if (res.action === "dry_run") {
      console.log(`megamemory sync push --dry-run (ничего не записано): будет опубликовано узлов=${res.nodeCount}, рёбер=${res.edgeCount} -> ${res.sharedPath}`);
      return;
    }
    console.log(`megamemory sync push: снимок опубликован в ${res.sharedPath} (узлов: ${res.nodeCount}, рёбер: ${res.edgeCount}).`);
    console.log(`Закоммить ${path.relative(process.cwd(), res.sharedPath).split(path.sep).join("/") || res.sharedPath} сразу после sync push.`);
    return;
  }

  // subcommand === "status"
  const report = syncStatus(dbPath, parsed.repo);
  const hooks = inspectSyncHooks(parsed.repo ?? report.git.repoRoot ?? process.cwd());
  console.log(`Живая база:  ${report.paths.livePath} (${report.exists.live ? "есть" : "нет"})`);
  console.log(`Снимок:      ${report.paths.sharedPath} (${report.exists.shared ? "есть" : "нет"})`);
  console.log(`Предок base: ${report.paths.basePath} (${report.exists.base ? "есть" : "нет"})`);
  if (report.git.inRepo) {
    console.log(`Git shared:  ${report.git.sharedStatus ?? "unknown"} (${report.git.sharedRelPath})`);
  } else {
    console.log("Git:         не git-репозиторий");
  }
  if (hooks.inRepo) {
    const hookNames = ["post-merge", "post-rewrite", "post-checkout"] as const;
    const hookSummary = hookNames
      .map((name) => `${name}=${hooks.hooks[name]?.installed ? "ok" : "нет"}`)
      .join(", ");
    console.log(`Хуки:        ${hookSummary}`);
    console.log(`Блоки:       .gitignore=${hooks.gitignoreBlock ? "ok" : "нет"}, .gitattributes=${hooks.gitattributesBlock ? "ok" : "нет"}`);

    // S4d / S4e #5: warn when baked hook paths are missing or the hook block is outdated.
    const hookWarnings: string[] = [];
    for (const name of hookNames) {
      const h = hooks.hooks[name];
      if (!h?.installed) continue;
      if (h.outdated) hookWarnings.push(`${name}: устаревший блок хука`);
      if (h.missingNode) hookWarnings.push(`${name}: не найден node (${h.bakedNode})`);
      if (h.missingEntry) hookWarnings.push(`${name}: не найден entry (${h.bakedEntry})`);
      if (h.missingDb) hookWarnings.push(`${name}: не найдена база (${h.bakedDb})`);
    }
    if (hookWarnings.length > 0) {
      console.log(`Предупреждение хуков: ${hookWarnings.join("; ")} — повтори megamemory sync init.`);
    }
  }
  if (report.localVsBase) {
    const d = report.localVsBase;
    console.log(`Локально vs base:  +${d.added} ~${d.modified} -${d.hardDeleted}`);
  }
  if (report.sharedVsBase) {
    const d = report.sharedVsBase;
    console.log(`shared vs base:    +${d.added} ~${d.modified} -${d.hardDeleted}`);
  }
  if (report.hardDeletedInShared && report.hardDeletedInShared.length > 0) {
    console.log(`Жёстко удалены в shared (не применяются автоматически): ${report.hardDeletedInShared.length}`);
  }
  console.log(`Неразрешённых конфликтов: ${report.unresolvedConflicts}`);
}
