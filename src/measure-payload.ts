/**
 * W4.3 (декомпозиция tools.ts): измерение размера MCP-ответа в токенах —
 * чистая функция, зависит только от estimateTokens (src/tokens.ts, лист).
 * Вынесена дословно из tools.ts; tools.ts сохраняет re-export.
 */
import { estimateTokens } from "./tokens.js";

/** Размер сериализованного MCP-конверта в токенах (мета(tokens_estimated)
 *  входит в измерение — сходится за один-два прохода). */
export function measureMcpPayload(payload: unknown): number {
  const value = payload as { meta?: { tokens_estimated: number } };
  let tokens = 0;
  for (;;) {
    const measured = estimateTokens(JSON.stringify({
      content: [{ type: "text", text: JSON.stringify(value.meta ? { ...value, meta: { ...value.meta, tokens_estimated: tokens } } : value, null, 2) }],
    }));
    if (measured === tokens) return tokens;
    tokens = measured;
  }
}
