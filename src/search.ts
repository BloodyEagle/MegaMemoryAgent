import type { KnowledgeDB } from "./db.js";
import {
  MODEL_NAME,
  embed,
  embeddingValues,
  findTopK,
  queryText,
  validEmbedding,
  vectorGenerationMatches,
  vectorSearchEnabled,
} from "./embeddings.js";
import { normalizeName } from "./norm.js";

/** Digest nodes weigh less in search so they never displace concrete nodes. */
export const DIGEST_SEARCH_WEIGHT = 0.8;

/**
 * Hybrid search (plan T2 + patches А4/А5/М1/М3/М7/В17): FTS + optional
 * vector channel merged with Reciprocal Rank Fusion. Works for any language:
 * - unicode61 FTS handles space-separated scripts; every token is quoted and
 *   prefix-enabled ('"ток"*') — safe against raw input and compensates the
 *   missing russian stemmer;
 * - a trigram FTS table (MEGAMEMORY_FTS_TOKENIZER=trigram) handles CJK runs
 *   of >=3 chars; SHORT CJK queries (<3 chars) match through the unicode61
 *   prefix query and the name_norm LIKE path (trigram cannot index them);
 * - name_norm (JS-normalized) makes the LIKE fallback case-insensitive for
 *   cyrillic — SQL lower() is ASCII-only;
 * - vector channel uses libsql's native F32_BLOB + vector_distance_cos when
 *   the shadow table is fully populated, JS cosine otherwise.
 *
 * `via` in every hit records WHY the node was found — surfaced in the
 * explorer as a badge and in MCP output as `via`.
 */

export type SearchVia = "vector" | "fts" | "both";

export interface SearchHit {
  id: string;
  score: number;
  via: SearchVia;
}

export interface HybridSearchOptions {
  topK?: number;
  poolSize?: number;
  /** Keyword tokens use AND by default; "any" explicitly selects OR. */
  match?: "all" | "any";
  /** RRF smoothing constant. */
  k?: number;
  /** Injectable query embedder for tests. */
  embedFn?: (text: string) => Promise<Buffer>;
  /** Alternate model identity requires an injected embedder. */
  model?: string;
}

// CJK Unicode ranges (hiragana/katakana, CJK ext A, CJK unified, compat).
// Built from code points — no escape sequences (they do not survive tooling).
const CJK_RANGES: Array<[number, number]> = [
  [0x3040, 0x30ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xf900, 0xfaff],
];

export function hasCjk(text: string): boolean {
  return [...text].some((ch) => {
    const cp = ch.codePointAt(0);
    if (cp === undefined) return false;
    return CJK_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
  });
}

function trigramTableAvailable(db: KnowledgeDB): boolean {
  return (
    db.execSqlFirst(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes_fts_tri'"
    ) !== undefined
  );
}

/**
 * Sanitized FTS MATCH expression (М1): every token individually quoted with
 * inner quotes doubled, prefix-enabled (М3: '"ток"*' compensates the missing
 * russian stemmer and lets short CJK match longer runs, А4).
 */
export function buildFtsMatch(query: string, options: { any?: boolean } = {}): string {
  return query
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => `"${token.replace(/"/g, '""')}"*`)
    .join(options.any ? " OR " : " ");
}

/** Escape LIKE wildcards so user text stays literal (paired with ESCAPE '\\'). */
function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, "\\$&");
}

/**
 * FTS channel. Trigram is consulted only for CJK tokens of >=3 chars
 * (trigram cannot index shorter strings — patch А4); short CJK queries are
 * covered by the unicode61 prefix query and the LIKE fallback.
 */
export function ftsSearch(
  db: KnowledgeDB,
  query: string,
  limit: number,
  options: { any?: boolean } = {}
): Array<{ id: string; via: SearchVia }> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const ftsAvailable =
    db.execSqlFirst(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes_fts'"
    ) !== undefined;

  if (ftsAvailable) {
    const match = buildFtsMatch(trimmed, options);
    const rows = db.execSqlAll(
      `SELECT n.id FROM nodes_fts f
       JOIN nodes n ON n.rowid = f.rowid
       WHERE nodes_fts MATCH ?
         AND n.removed_at IS NULL
       ORDER BY rank
       LIMIT ?`,
      match,
      limit
    ) as Array<{ id: string }>;

    const tokens = trimmed.split(/\s+/).filter(Boolean);
    const useTri =
      tokens.some((t) => hasCjk(t) && [...t].length >= 3) &&
      trigramTableAvailable(db);
    const triRows: Array<{ id: string }> = useTri
      ? (db.execSqlAll(
          `SELECT n.id FROM nodes_fts_tri f
           JOIN nodes n ON n.rowid = f.rowid
           WHERE nodes_fts_tri MATCH ?
             AND n.removed_at IS NULL
           ORDER BY rank
           LIMIT ?`,
          match,
          limit
        ) as Array<{ id: string }>)
      : [];

    if (rows.length > 0 || triRows.length > 0) {
      const seen = new Set<string>();
      const merged: Array<{ id: string; via: SearchVia }> = [];
      for (const row of [...rows, ...triRows]) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        merged.push({ id: row.id, via: "fts" });
      }
      return merged.slice(0, limit);
    }
  }

  // А5: LIKE fallback. name_norm is JS-normalized (case-insensitive for
  // cyrillic); summary/why keep the raw case-sensitive scan as a bonus.
  // Degrade gracefully on dbs without the fork column.
  const hasNorm = db.hasNameNormColumn;
  if (options.any) {
    // Explicit OR also applies without FTS; LIKE wildcards remain literal tokens.
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    const conditions = tokens.map(() =>
      `(${hasNorm ? "name_norm" : "name"} LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR why LIKE ? ESCAPE '\\')`
    ).join(" OR ");
    const parameters = tokens.flatMap((token) => {
      const raw = escapeLike(token);
      const name = escapeLike(hasNorm ? normalizeName(token) : token);
      return [`%${name}%`, `%${raw}%`, `%${raw}%`];
    });
    const rows = db.execSqlAll(
      `SELECT id FROM nodes
       WHERE removed_at IS NULL AND (${conditions})
       ORDER BY id
       LIMIT ?`,
      ...parameters,
      limit
    ) as Array<{ id: string }>;
    return rows.map((row) => ({ id: row.id, via: "fts" }));
  }

  const rawPattern = `%${escapeLike(trimmed)}%`;
  const rows = hasNorm
    ? (db.execSqlAll(
        `SELECT id FROM nodes
         WHERE removed_at IS NULL AND (
           name_norm LIKE ? ESCAPE '\\'
           OR summary LIKE ? ESCAPE '\\'
           OR why LIKE ? ESCAPE '\\'
         )
         ORDER BY id
         LIMIT ?`,
        `%${escapeLike(normalizeName(trimmed))}%`,
        rawPattern,
        rawPattern,
        limit,
      ) as Array<{ id: string }>)
    : (db.execSqlAll(
        `SELECT id FROM nodes
         WHERE removed_at IS NULL AND (
           name LIKE ? ESCAPE '\\'
           OR summary LIKE ? ESCAPE '\\'
           OR why LIKE ? ESCAPE '\\'
         )
         ORDER BY id
         LIMIT ?`,
        rawPattern,
        rawPattern,
        rawPattern,
        limit,
      ) as Array<{ id: string }>);
  return rows.map((r) => ({ id: r.id, via: "fts" }));
}

/**
 * Merge ranked pools with weighted Reciprocal Rank Fusion:
 * score = Σ weight / (k + rank), rank starting at 1 (М7: weights per hit,
 * not post-hoc score multiplication).
 */
export function rrfMerge(
  pools: Array<{ hits: Array<{ id: string }>; via: SearchVia }>,
  k: number,
  topK: number,
  weightFor?: (id: string) => number
): SearchHit[] {
  const scores = new Map<string, { score: number; vias: Set<SearchVia> }>();
  for (const pool of pools) {
    pool.hits.forEach((hit, index) => {
      const weight = weightFor ? weightFor(hit.id) : 1;
      const entry =
        scores.get(hit.id) ?? { score: 0, vias: new Set<SearchVia>() };
      entry.score += weight / (k + index + 1);
      entry.vias.add(pool.via);
      scores.set(hit.id, entry);
    });
  }

  return [...scores.entries()]
    .map(([id, { score, vias }]) => ({
      id,
      score,
      via: (vias.size > 1 ? "both" : [...vias][0]) as SearchVia,
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}

/**
 * Hybrid search entry point. Honors MEGAMEMORY_SEARCH:
 * - "hybrid" (default): RRF over FTS + vector (vector skipped when disabled);
 * - "fts": text only;
 * - "vector": vector only, falling back to FTS when vectors are disabled.
 */
export async function hybridSearch(
  db: KnowledgeDB,
  query: string,
  opts: HybridSearchOptions = {}
): Promise<SearchHit[]> {
  const topK = opts.topK ?? 10;
  const poolSize = opts.poolSize ?? 50;
  const k = opts.k ?? 60;
  const ftsOptions = { any: opts.match === "any" };
  const mode = process.env.MEGAMEMORY_SEARCH ?? "hybrid";

  const pools: Array<{ hits: Array<{ id: string }>; via: SearchVia }> = [];

  if (mode !== "vector") {
    pools.push({ hits: ftsSearch(db, query, poolSize, ftsOptions), via: "fts" });
  }

  const model = opts.model ?? MODEL_NAME;
  if (model !== MODEL_NAME && !opts.embedFn) throw new Error("Alternate model requires embedFn");
  if (mode !== "fts" && vectorSearchEnabled(db, model)) {
    const generation = db.getVectorGeneration()!;
    let vectorHits: Array<{ id: string }> | null = null;
    try {
      // Both real and injected embedders see exactly one model query prefix.
      const queryEmbedding = await (opts.embedFn ?? embed)(queryText(query, model));
      if (vectorGenerationMatches(db, generation) && validEmbedding(queryEmbedding, generation.dim)) {
        const candidates = db.getAllActiveNodesWithEmbeddings(generation);
        const eligibleIds = new Set(candidates.map((candidate) => candidate.id));
        try {
          vectorHits = db.vectorTopK(JSON.stringify([...embeddingValues(queryEmbedding)]), poolSize, generation);
        } catch {
          vectorHits = null;
        }
        if (vectorHits === null) vectorHits = findTopK(queryEmbedding, candidates, poolSize);
        else vectorHits = vectorHits.filter((hit) => eligibleIds.has(hit.id));
      }
    } catch {
      // Inference/capability failures never turn an old query into a new-space hit.
      vectorHits = null;
    }
    if (vectorHits !== null) pools.push({ hits: vectorHits, via: "vector" });
    else if (mode === "vector") pools.push({ hits: ftsSearch(db, query, poolSize, ftsOptions), via: "fts" });
  } else if (mode === "vector") {
    pools.push({ hits: ftsSearch(db, query, poolSize, ftsOptions), via: "fts" });
  }

  if (pools.length === 0) return [];

  // М7: weighted RRF — digest nodes contribute 0.8 per rank.
  const digestIds = new Set(
    (
      db.execSqlAll("SELECT id FROM nodes WHERE kind = 'digest'") as Array<{
        id: string;
      }>
    ).map((r) => r.id)
  );
  const weightFor = (id: string): number =>
    digestIds.has(id) ? DIGEST_SEARCH_WEIGHT : 1;

  const merged = rrfMerge(pools, k, Infinity, weightFor);

  // М7: when a digest made the cut, drop its children — the digest already
  // compresses them (direct token savings).
  const childIds = new Set<string>();
  for (const hit of merged) {
    if (digestIds.has(hit.id)) {
      for (const child of db.getChildren(hit.id)) childIds.add(child.id);
    }
  }
  const filtered = merged.filter((h) => !childIds.has(h.id));

  return filtered.slice(0, topK);
}

/**
 * Text-only search kept for the vector-disabled path (T1).
 */
export function basicSearch(
  db: KnowledgeDB,
  query: string,
  topK: number,
  options: { any?: boolean } = {}
): Array<{ id: string; similarity: number }> {
  const hits = ftsSearch(db, query, topK, options);
  return hits.map((h, i) => ({ id: h.id, similarity: 1 - i / (topK + 1) }));
}
