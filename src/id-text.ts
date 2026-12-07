/**
 * W4.3 (декомпозиция tools.ts): чистые утилиты id/текста без БД и без связей
 * с раскладкой/бюджетом. Вынесены из tools.ts дословно; tools.ts сохраняет
 * re-export, поэтому существующие импортёры (index.ts, concept-profile.ts,
 * web.ts, passport.ts, digest.ts, export.ts, тесты) продолжают работать без
 * изменений.
 */
import { createHash } from "node:crypto";

export function formatError(err: unknown): { content: Array<{ type: "text"; text: string }>; isError: true } {
  const errorMsg = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text" as const, text: `MEGAMEMORY_ERROR: ${errorMsg}` }],
    isError: true,
  };
}

/**
 * Generate a slug ID from a name, optionally prefixed with parent ID.
 * Unicode-aware: keeps letters and digits from any script (Cyrillic, CJK,
 * Arabic, Hebrew...), strips diacritics only after Latin/Cyrillic/Greek/
 * Hebrew bases (katakana dakuten ジ = シ + U+3099 and Hangul jamo are NOT
 * diacritics — stripping them silently changes the syllable), turns '/' into
 * a dash (a/b and ab must not collide), collapses separators, and never
 * emits decomposed forms (final NFC). Falls back to a name hash when
 * nothing survives stripping (emoji-only, punctuation-only names).
 */
export function makeId(name: string, parentId?: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(
      /(?<=[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Hebrew}])\p{M}+/gu,
      ""
    )
    .toLowerCase()
    .replace(/[\s_/]+/gu, "-")          // spaces, underscores AND slashes
    .replace(/[^\p{L}\p{N}\p{M}-]+/gu, "")  // letters/digits/marks of ANY script (NFC recomposes)
    .replace(/-+/g, "-")                 // collapse multiple hyphens
    .replace(/^-|-$/g, "")               // trim leading/trailing hyphens
    .normalize("NFC");                   // never emit decomposed ids

  const safe =
    slug || "node-" + createHash("sha1").update(name).digest("hex").slice(0, 8);
  return parentId ? `${parentId}/${safe}` : safe;
}

/**
 * Collision disambiguator for createConcept: same slug, different name.
 * Appends a short name-hash suffix so both concepts coexist.
 */
export function disambiguateId(id: string, name: string): string {
  const suffix = createHash("sha1").update(name).digest("hex").slice(0, 8);
  return `${id}-${suffix}`;
}

/**
 * Parse file_refs from JSON string to array. Exported for the E1 profile
 * module — single source of the card's parsing rules.
 */
export function parseFileRefs(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Plan 1: status_scope is stored as a JSON string; unparseable = no scope.
 * Exported for the E1 profile module — single source of the card's parsing
 * rules.
 */
export function parseStatusScope(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}
