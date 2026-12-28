#!/usr/bin/env node

/**
 * План 47 S1/S7: перф-стенд хранилища.
 *
 * Измеряет ключевые операции на фиксированной базе из
 * `scripts/gen-perf-db.mjs` и печатает p50/p95. Без assert'ов: это
 * измеритель, а не тест — гейт приёмки (инвариант I2) сравнивает результат с
 * `plans/47-baseline.md` и держит порог «не хуже +5% (p50/p95), +10% старт и
 * RSS».
 *
 * Требует собранный `dist`: `npm run build && node scripts/perf-storage.mjs`.
 *
 * Почему без модели: `understand` не принимает инъектируемый эмбеддер, а
 * загрузка ~120 МБ ONNX-модели вне бюджета прогона. Поэтому `understand`
 * измеряется в режиме FTS, а векторный канал — отдельной операцией
 * `search_vector` (нативный `vectorTopK`) и `search_hybrid` с детерминированным
 * эмбеддером.
 *
 * Использование:
 *   node scripts/perf-storage.mjs --db <path> [--runs 20] [--out <file.md>]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = (relative) => new URL(`../dist/${relative}`, import.meta.url).href;

function parseArgs(argv) {
  const args = { db: undefined, runs: 20, warmup: 3, out: undefined, seed: 0x5eed };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--db") args.db = argv[++i];
    else if (token === "--runs") args.runs = Number(argv[++i]);
    else if (token === "--warmup") args.warmup = Number(argv[++i]);
    else if (token === "--out") args.out = argv[++i];
    else throw new Error(`Неизвестный аргумент: ${token}`);
  }
  if (!args.db) throw new Error("--db <path> обязателен (см. scripts/gen-perf-db.mjs)");
  if (!Number.isSafeInteger(args.runs) || args.runs < 3) throw new Error("--runs >= 3");
  if (!Number.isSafeInteger(args.warmup) || args.warmup < 0) throw new Error("--warmup >= 0");
  return args;
}

function percentile(sorted, fraction) {  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index];
}

/** Короткий SHA HEAD — чтобы отчёт сам говорил, на каком коде снят. */
function gitHead() {
  const result = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return result.status === 0 ? result.stdout.trim() : "unknown";
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    runs: sorted.length,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    min: sorted[0],
    max: sorted[sorted.length - 1],
    mean: total / sorted.length,
  };
}

/** Детерминированный эмбеддер: тот же текст → тот же вектор, без модели. */
function fakeEmbedder(dim) {
  return async (text) => {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const values = new Float32Array(dim);
    let state = hash >>> 0;
    let norm = 0;
    for (let i = 0; i < dim; i += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const value = (state / 4294967296) * 2 - 1;
      values[i] = value;
      norm += value * value;
    }
    const scale = 1 / Math.sqrt(norm || 1);
    for (let i = 0; i < dim; i += 1) values[i] *= scale;
    return Buffer.from(values.buffer, values.byteOffset, values.byteLength);
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dbPath = path.resolve(args.db);
  if (!fs.existsSync(dbPath)) {
    throw new Error(`База не найдена: ${dbPath}. Сначала node scripts/gen-perf-db.mjs --out ${dbPath}`);
  }

  // Векторный канал и автопроцессы фиксируем: иначе прогон зависит от того,
  // чем запущен (CI принудительно ставит MEGAMEMORY_SEARCH=fts).
  process.env.MEGAMEMORY_AUTO_REEMBED = "0";
  process.env.MEGAMEMORY_AUTO_DIGEST = "0";
  process.env.MEGAMEMORY_PROVENANCE_AUTO_GROUND = "0";
  delete process.env.MEGAMEMORY_DB_PATH;

  const { KnowledgeDB } = await import(DIST("db.js"));
  const { understand, getConcept, createConcept, link } = await import(DIST("tools.js"));
  const { ftsSearch, hybridSearch } = await import(DIST("search.js"));
  const { provenanceTrace } = await import(DIST("provenance.js"));
  const { runDoctor } = await import(DIST("doctor.js"));
  const { MergeEngine } = await import(DIST("merge.js"));
  const { applyIntoLive } = await import(DIST("sync-apply.js"));

  const pristine = dbPath;
  const probe = new KnowledgeDB(pristine, { readonly: true });
  let nodeId;
  let supportId;
  let childParentId;
  let generation;
  let dim;
  try {
    nodeId = probe.execSqlFirst("SELECT id FROM nodes WHERE removed_at IS NULL ORDER BY id LIMIT 1").id;
    supportId = probe.execSqlFirst(
      "SELECT from_id AS id FROM edges WHERE relation = 'informed_by' AND removed_at IS NULL ORDER BY id LIMIT 1"
    )?.id ?? nodeId;
    childParentId = probe.execSqlFirst(
      "SELECT parent_id AS id FROM nodes WHERE parent_id IS NOT NULL AND removed_at IS NULL ORDER BY id LIMIT 1"
    )?.id ?? nodeId;
    generation = probe.getVectorGeneration();
    dim = generation?.dim ?? 384;
  } finally {
    probe.close();
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-perf-run-"));
  const query = "storage dialect transaction";

  /** Прогон операции: warmup + runs, возврат сводки в миллисекундах. */
  async function measure(name, operation) {
    for (let i = 0; i < args.warmup; i += 1) await operation(i, true);
    const samples = [];
    for (let i = 0; i < args.runs; i += 1) {
      const started = performance.now();
      await operation(i, false);
      samples.push(performance.now() - started);
    }
    return { name, ...summarize(samples) };
  }

  const results = [];

  // ---- Открытие базы ----
  results.push(
    await measure("open", () => {
      const db = new KnowledgeDB(pristine);
      db.close();
    })
  );

  // ---- Чтения на одном открытом соединении ----
  const db = new KnowledgeDB(pristine);
  /** RSS после чтений — точка сравнения для гейта I2 (см. ниже). */
  let rssAfterReads = 0;
  try {
    process.env.MEGAMEMORY_SEARCH = "fts";
    results.push(
      await measure("understand_compact", () => understand(db, { query, mode: "compact", max_tokens: 4000 })),
      await measure("understand_full", () => understand(db, { query, mode: "full", max_tokens: 4000 })),
      await measure("get_concept", () => getConcept(db, { id: childParentId })),
      await measure("search_fts", () => ftsSearch(db, query, 10)),
      await measure("doctor", () => runDoctor(db)),
      await measure("provenance_trace", () => provenanceTrace(db, { node_id: supportId, max_nodes: 200 }))
    );

    // Векторный канал: нативный topK (libsql F32_BLOB) и гибрид с эмбеддером.
    if (generation) {
      const queryVector = JSON.stringify(Array.from({ length: generation.dim }, (_, i) => Math.sin(i)));
      results.push(
        await measure("search_vector", () => {
          const hits = db.vectorTopK(queryVector, 10, generation);
          if (hits === null) throw new Error("vectorTopK вернул null: теневая таблица неполна");
          return hits;
        })
      );
      process.env.MEGAMEMORY_SEARCH = "hybrid";
      const embedFn = fakeEmbedder(dim);
      results.push(
        await measure("search_hybrid", () => hybridSearch(db, query, { topK: 10, embedFn }))
      );
      process.env.MEGAMEMORY_SEARCH = "fts";
    }

    // RSS снимаем здесь: до записей и до merge/sync, которые держат
    // временные буферы и раздувают кучу не тем, что сравнивает гейт.
    rssAfterReads = process.memoryUsage().rss;

    // ---- Записи: отдельная копия, чтобы эталонная база не мутировала ----
    // Иначе второй прогон стенда мерял бы уже другую базу (и упирался бы в
    // «Concept already exists»), а базлайн обязан быть воспроизводимым.
    const writePath = path.join(tempDir, "write.db");
    fs.copyFileSync(pristine, writePath);
    const wdb = new KnowledgeDB(writePath);
    const nonce = `${Date.now().toString(36)}-${process.pid}`;
    let writeSeq = 0;
    try {
      results.push(
        await measure("create_concept", (index, warm) => {
          writeSeq += 1;
          return createConcept(wdb, {
            name: `perf node ${nonce} ${index}-${writeSeq}${warm ? "w" : ""}`,
            kind: "feature",
            // Глагол-утверждение обязателен: короткое саммари без глагола
            // отвергается как заглушка (2.1.9 F2).
            summary: `Перф-узел ${writeSeq} содержит проверяемое утверждение для замера create_concept.`,
          });
        }),
        await measure("link", (index, warm) => {
          writeSeq += 1;
          const from = `n-${String(index % 50).padStart(5, "0")}`;
          return link(wdb, {
            from,
            to: nodeId,
            relation: "connects_to",
            description: `перф-связь ${nonce} ${writeSeq}${warm ? "w" : ""}`,
          });
        })
      );
    } finally {
      wdb.close();
    }
  } finally {
    db.close();
  }

  // ---- merge: свежий output на каждый прогон ----
  const leftPath = path.join(tempDir, "left.db");
  const rightPath = path.join(tempDir, "right.db");
  fs.copyFileSync(pristine, leftPath);
  fs.copyFileSync(pristine, rightPath);
  {
    const right = new KnowledgeDB(rightPath);
    try {
      for (let i = 0; i < 25; i += 1) {
        right.insertNode({
          id: `right-${i}`,
          name: `Right ${i}`,
          kind: "feature",
          summary: `Правое ответвление ${i}: проверяемая запись для замера merge.`,
        });
      }
      for (let i = 0; i < 10; i += 1) {
        right.insertEdge({
          from_id: `right-${i}`,
          to_id: "n-00000",
          relation: "connects_to",
          description: `ребро ${i}`,
          via: "agent",
        });
      }
    } finally {
      right.close();
    }
  }
  results.push(
    await measure("merge", (index) => {
      // Уникальный путь на прогон: на Windows libsql отпускает handle только
      // после GC, поэтому переиспользование одного файла даёт EPERM.
      const output = path.join(tempDir, `out-${index}-${Date.now()}.db`);
      new MergeEngine().merge(leftPath, rightPath, output, { leftLabel: "left", rightLabel: "right" });
    })
  );

  // ---- sync apply: live восстанавливается из эталона на каждый прогон ----
  const mergedPath = path.join(tempDir, "merged.db");
  fs.copyFileSync(pristine, mergedPath);
  {
    const merged = new KnowledgeDB(mergedPath);
    try {
      for (let i = 0; i < 25; i += 1) {
        merged.insertNode({
          id: `merged-${i}`,
          name: `Merged ${i}`,
          kind: "feature",
          summary: `Слитая запись ${i}: проверяемая запись для замера sync apply.`,
        });
      }
      merged.insertEdge({
        from_id: "merged-0",
        to_id: "n-00000",
        relation: "connects_to",
        description: "ребро слияния",
        via: "agent",
      });
    } finally {
      merged.close();
    }
  }
  results.push(
    await measure("sync_apply", (index) => {
      // Свежий live на прогон: файл не переиспользуется (см. merge выше).
      const livePath = path.join(tempDir, `live-${index}-${Date.now()}.db`);
      fs.copyFileSync(pristine, livePath);
      const live = new KnowledgeDB(livePath);
      const merged = new KnowledgeDB(mergedPath, { readonly: true });
      try {
        // `defer_foreign_keys` действует только внутри транзакции: applyOrder
        // ставит рёбра раньше узлов, и без общей транзакции FK-проверка
        // сработает до вставки родителей.
        live.runInTransaction(() => applyIntoLive(live, merged));
      } finally {
        merged.close();
        live.close();
      }
    })
  );

  // ---- Старт процесса ----
  results.push(
    await measure("startup", () => {
      const child = spawnSync(process.execPath, [path.join(ROOT, "dist", "index.js"), "--version"], {
        encoding: "utf8",
        windowsHide: true,
      });
      if (child.status !== 0) throw new Error(`--version завершился с кодом ${child.status}`);
    })
  );

  // RSS снимается после чтений, но до merge/sync: те держат временные
  // ArrayBuffer и раздувают кучу не тем, что измеряет гейт. Импорт
  // `@huggingface/transformers` (через tools → embeddings) входит в цифру
  // всегда — это постоянная часть продукта, а не артефакт стенда.
  const rssMb = rssAfterReads / 1048576;
  const dbBytes = fs.statSync(pristine).size;
  const contentStats = (() => {
    const probeDb = new KnowledgeDB(pristine, { readonly: true });
    try {
      return probeDb.execSqlFirst(
        "SELECT (SELECT COUNT(*) FROM nodes) AS nodes, (SELECT COUNT(*) FROM edges) AS edges, " +
          "(SELECT COUNT(*) FROM nodes_vec) AS vectors"
      );
    } finally {
      probeDb.close();
    }
  })();
  const stats = summarize(results.map((result) => result.p50));

  const report = {
    generated_at: new Date().toISOString(),
    git_head: gitHead(),
    node: process.version,
    platform: `${os.platform()} ${os.release()} ${os.arch()}`,
    cpu: os.cpus()[0]?.model ?? "unknown",
    db_path: pristine,
    db_bytes: dbBytes,
    db_content: contentStats,
    runs: args.runs,
    warmup: args.warmup,
    rss_mb: Number(rssMb.toFixed(1)),
    ops: results,
    p50_median_across_ops_ms: Number(stats.p50.toFixed(2)),
  };

  console.log(JSON.stringify(report, null, 2));

  const markdown = [
    `# Перф-базлайн хранилища (план 47 S1)`,
    ``,
    `Эталон для инварианта I2: SQLite-режим после рефакторинга (волна W2+) не`,
    `должен быть медленнее. Снят на точке слияния W1: доменная логика ещё в`,
    `\`db.ts\`, каркас \`src/storage/\` уже в дереве, но рантайм его не использует.`,
    ``,
    ``,
    `## Условия замера`,
    ``,
    `- Дата: ${report.generated_at}`,
    `- Коммит: \`${report.git_head}\``,
    `- Node: ${report.node}`,
    `- Платформа: ${report.platform}`,
    `- CPU: ${report.cpu}`,
    `- База: \`${path.basename(pristine)}\`, ${dbBytes} байт, узлов ${contentStats.nodes}, рёбер ${contentStats.edges}, векторов ${contentStats.vectors}`,
    `- Прогонов на операцию: ${args.runs} (warmup ${args.warmup})`,
    `- RSS после чтений: ${report.rss_mb} МБ`,
    `- Векторный канал: libsql F32_BLOB (нативный), эмбеддер — детерминированный псевдо-вектор 384 dim`,
    ``,
    `## Как воспроизвести`,
    ``,
    ` ` + "```sh",
    `npm run build`,
    `node scripts/gen-perf-db.mjs --out <path>/perf.db --nodes 2000`,
    `node scripts/perf-storage.mjs --db <path>/perf.db --runs 20 --warmup 3 --out plans/47-baseline.md`,
    "```",
    ``,
    `## Результаты`,
    ``,
    `| Операция | p50, мс | p95, мс | min | max | mean |`,
    `|---|---:|---:|---:|---:|---:|`,
    ...results.map(
      (result) =>
        `| ${result.name} | ${result.p50.toFixed(2)} | ${result.p95.toFixed(2)} | ${result.min.toFixed(2)} | ${result.max.toFixed(2)} | ${result.mean.toFixed(2)} |`
    ),
    ``,
    `## Как читать`,
    ``,
    `- \`understand\` измерен в режиме FTS: сам \`understand\` не принимает`,
    `  инъектируемый эмбеддер, а загрузка модели (~120 МБ) вне бюджета прогона.`,
    `  Векторный канал замерен отдельно: \`search_vector\` — нативный \`vectorTopK\`,`,
    `  \`search_hybrid\` — RRF с детерминированным эмбеддером.`,
    `- \`merge\` и \`sync_apply\` шумят сильно (p95 в 2–3 раза выше p50 на Windows:`,
    `  \`VACUUM INTO\` и работа с файлом). Для них гейт приёмки — по p50, а не по p95;`,
    `  иначе порог 5% ловит диск, а не код.`,
    `- RSS — точка после чтений: до неё идёт импорт \`@huggingface/transformers\``,
    `  (постоянная часть продукта), после — временные буферы merge/sync, которые`,
    `  до устройства хранилища отношения не имеют.`,
    `- \`startup\` — \`node dist/index.js --version\`, включая импорт модулей.`,
    ``,
    `## Порог приёмки`,
    ``,
    `Инвариант I2: p50 ключевых операций не хуже базлайна более чем на 5%,`,
    `старт — 10%, RSS — 10%. Для \`merge\`/\`sync_apply\` — по p50 (см. «Как читать»).`,
  ].join("\n");

  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(path.resolve(args.out), `${markdown}\n`, "utf8");
    console.log(`\nЗаписано: ${path.resolve(args.out)}`);
  } else {
    console.log(`\n${markdown}`);
  }

  // На Windows handle libsql отпускается после GC, поэтому удаление временного
  // каталога в том же процессе может не удаться вовсе. Это лучшая усилия:
  // каталог в OS temp, ошибка не должна валить прогон с годным отчётом.
  try {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    console.error(`предупреждение: не удалилось ${tempDir} (handle удержан libsql до GC)`);
  }
}

main().catch((error) => {
  console.error(error.stack || String(error));
  process.exit(1);
});
