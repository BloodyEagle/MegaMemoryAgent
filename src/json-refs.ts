/**
 * W4.3: единый безопасный разбор `file_refs` (JSON-массив строк).
 *
 * Разбросанные `JSON.parse(node.file_refs)` в 15+ местах различались только
 * обработкой ошибки: где-то глоталась, где-то роняла вызов. Хелпер возвращает
 * массив строк или null (не массив / не строки / мусор) — вызывающий решает,
 * что делать с null, но никогда не получает полу-результат.
 */

/** Распарсить JSON-массив строк; null — если это не массив из строк. */
export function parseJsonArrayOfStrings(raw: string | null | undefined): string[] | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const out: string[] = [];
  for (const item of parsed) {
    if (typeof item !== "string") return null;
    out.push(item);
  }
  return out;
}
