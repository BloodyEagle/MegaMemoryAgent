#!/usr/bin/env node

/**
 * План 47 S1: детерминированный генератор базы для перф-стенда.
 *
 * Зачем не `scripts/stress-test.js`: тот — конкурентный стресс-тест на
 * гонки/блокировки, а здесь нужна ОДНА и ТА ЖЕ база при каждом прогоне,
 * иначе p50/p95 «до/после» сравнивают разные данные.
 *
 * Детерминизм: содержимое, размерности и порядок идут из LCG с фиксированным
 * seed; эмбеддинги — псевдослучайные float32 (модель не качается); время
 * фиксировано (`--epoch`), чтобы базы разных прогонов совпадали побайтово.
 *
 * Использование:
 *   npm run build && node scripts/gen-perf-db.mjs --out /tmp/perf.db [--nodes 2000]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const args = { out: undefined, nodes: 2000, dim: 384, seed: 0x4d454741, epoch: "2026-01-01T00:00:00.000Z" };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--out") args.out = argv[++i];
    else if (token === "--nodes") args.nodes = Number(argv[++i]);
    else if (token === "--dim") args.dim = Number(argv[++i]);
    else if (token === "--seed") args.seed = Number(argv[++i]);
    else if (token === "--epoch") args.epoch = argv[++i];
    else throw new Error(`Неизвестный аргумент: ${token}`);
  }
  if (!Number.isSafeInteger(args.nodes) || args.nodes < 10) throw new Error("--nodes должно быть >= 10");
  if (!Number.isSafeInteger(args.dim) || args.dim <= 0) throw new Error("--dim должно быть > 0");
  return args;
}

/** mulberry32: маленький детерминированный генератор, того же результата на любой ОС. */
function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KINDS = ["decision", "feature", "module", "pattern", "config", "component"];
const WORDS = [
  "storage", "dialect", "transaction", "provenance", "support", "digest", "trail",
  "artifact", "expiry", "reembed", "migration", "schema", "search", "vector",
  "snapshot", "sync", "merge", "doctor", "budget", "context", "clamp", "anchor",
];

function makeVector(rand, dim) {
  const values = new Float32Array(dim);
  let norm = 0;
  for (let i = 0; i < dim; i += 1) {
    const value = rand() * 2 - 1;
    values[i] = value;
    norm += value * value;
  }
  const scale = 1 / Math.sqrt(norm || 1);
  for (let i = 0; i < dim; i += 1) values[i] *= scale;
  return Buffer.from(values.buffer, values.byteOffset, values.byteLength);
}

function pick(rand, list) {
  return list[Math.floor(rand() * list.length) % list.length];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const out = path.resolve(args.out ?? path.join(os.tmpdir(), "megamemory-perf", "perf.db"));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(out + suffix, { force: true });

  // Динамический импорт: генератор работает на собранном dist, а не на исходниках.
  const { KnowledgeDB } = await import(new URL("../dist/db.js", import.meta.url).href);
  const { ensureSchema } = await import(new URL("../dist/migrate-schema.js", import.meta.url).href);
  const { MODEL_NAME, embeddingProfile } = await import(new URL("../dist/embeddings.js", import.meta.url).href);

  const db = new KnowledgeDB(out);
  const rand = lcg(args.seed);
  try {
    ensureSchema(db);
    const epochMs = Date.parse(args.epoch);
    if (!Number.isFinite(epochMs)) throw new Error(`Некорректный --epoch: ${args.epoch}`);
    const iso = (offsetSeconds) => new Date(epochMs + offsetSeconds * 1000).toISOString();

    const nodes = [];
    for (let i = 0; i < args.nodes; i += 1) {
      const id = `n-${String(i).padStart(5, "0")}`;
      const kind = i % 11 === 0 ? "digest" : KINDS[i % KINDS.length];
      const name = `${pick(rand, WORDS)} ${pick(rand, WORDS)} ${i}`;
      const summary = `Узел ${i}: ${pick(rand, WORDS)} и ${pick(rand, WORDS)}; проверяемый факт с конкретикой.`;
      const parentId = i >= 10 && i % 7 !== 0 ? `n-${String(Math.floor(i / 10)).padStart(5, "0")}` : null;
      // Часть узлов просрочена, часть — с будущим сроком: обе ветки expiry
      // обязаны попадать в перф-профиль.
      const validUntil =
        i % 13 === 0 ? iso(-86_400 * 30) : i % 17 === 0 ? iso(86_400 * 30) : null;
      db.insertNode({
        id,
        name,
        kind,
        summary,
        parent_id: parentId,
        file_refs: i % 5 === 0 ? [`src/module-${i % 40}.ts:${i}-${i + 20}`] : null,
        valid_until: validUntil,
        created_via: i % 5 === 0 ? "file_ref" : "agent",
      });
      nodes.push({ id, name, kind, summary });
    }

    // Рёбра: DAG informed_by (i → i-1, без циклов), supersedes и connects_to.
    let edgeCount = 0;
    for (let i = 1; i < args.nodes; i += 1) {
      const from = nodes[i].id;
      if (i % 3 === 0) {
        db.insertEdge({
          from_id: from,
          to_id: nodes[i - 1].id,
          relation: "informed_by",
          description: `опора ${i - 1} подтверждает вывод ${i}`,
          via: "agent",
        });
        edgeCount += 1;
      }
      if (i % 7 === 0 && i >= 7) {
        db.insertEdge({
          from_id: from,
          to_id: nodes[i - 7].id,
          relation: "connects_to",
          description: `связь ${i} ↔ ${i - 7}`,
          via: "agent",
        });
        edgeCount += 1;
      }
      if (i % 23 === 0 && i >= 23) {
        db.insertEdge({
          from_id: from,
          to_id: nodes[i - 23].id,
          relation: "supersedes",
          description: `заменяет ${i - 23}`,
          via: "agent",
        });
        edgeCount += 1;
      }
    }

    // Слоты, трейлы, задачи — чтобы doctor/board/passport имели что читать.
    db.setSlot(db.projectKey, "handoff", nodes[Math.floor(nodes.length / 2)].id);
    db.setSlot(db.projectKey, "entrypoint", nodes[0].id);

    for (let t = 0; t < 5; t += 1) {
      const members = Array.from({ length: 4 }, (_, k) => nodes[(t * 37 + k * 11) % nodes.length].id);
      db.insertTrail({
        id: `trail-${t}`,
        name: `Трейл ${t}`,
        summary: `Проверяемая цепочка рассуждений номер ${t}.`,
        node_ids: members,
      });
    }

    for (let i = 0; i < args.nodes; i += 1) {
      if (i % 29 !== 0) continue;
      db.setTaskState(nodes[i].id, i % 58 === 0 ? "done" : "open", i % 58 === 0 ? null : iso(86_400 * 14));
    }

    // Векторное поколение: то же, что ставит reembed, но без модели.
    // Просроченные узлы вектор не получают — ровно как в продукте
    // (`isVectorEligibleNode`), иначе `vectorTopK` счёл бы теневую таблицу
    // неполной и молча ушёл бы в JS-фолбэк.
    const nowMs = Date.now();
    const eligible = nodes.filter((node, i) => {
      const until = i % 13 === 0 ? -86_400 * 30 : i % 17 === 0 ? 86_400 * 30 : null;
      return until === null || epochMs + until * 1000 >= nowMs;
    });
    const profile = embeddingProfile(MODEL_NAME);
    let generation = db.beginVectorGeneration({ model: MODEL_NAME, profile, dim: 0 });
    db.runInTransaction(() => {
      for (const node of eligible) {
        const buffer = makeVector(rand, args.dim);
        const published = db.publishNodeEmbedding(
          { ...generation, id: node.id, name: node.name, kind: node.kind, summary: node.summary },
          buffer
        );
        if (!published) throw new Error(`publishNodeEmbedding отказал для ${node.id}`);
      }
    });
    generation = db.getVectorGeneration();
    if (!generation) throw new Error("векторное поколение не прочиталось");

    // Фиксированные метки времени: база воспроизводима между прогонами.
    db.execSql(`UPDATE nodes SET created_at = '${iso(0)}', updated_at = '${iso(0)}'`);
    db.execSql(`UPDATE edges SET created_at = '${iso(0)}'`);
    db.execSql("INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')");

    const stats = db.execSqlFirst(
      "SELECT (SELECT COUNT(*) FROM nodes) AS nodes, (SELECT COUNT(*) FROM edges) AS edges, " +
        "(SELECT COUNT(*) FROM nodes_vec) AS vectors, (SELECT COUNT(*) FROM trails) AS trails"
    );
    console.log(JSON.stringify({ out, ...stats, dim: generation.dim, generation: generation.generation, edges: edgeCount }));
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error(error.stack || String(error));
  process.exit(1);
});
