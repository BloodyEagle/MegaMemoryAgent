import { describe, expect, it } from "vitest";
import { measureMcpPayload } from "../measure-payload.js";
import { formatError } from "../id-text.js";

// План 43, Ф11 (U): измерение MCP-конверта — неподвижная точка.
// meta.tokens_estimated входит в измерение и сходится за один-два прохода.

describe("measureMcpPayload (план 43, Ф11)", () => {
  it("результат — положительное целое и неподвижная точка", () => {
    const payload = { content: [{ type: "text", text: "x".repeat(400) }] };
    const first = measureMcpPayload(payload);
    expect(Number.isInteger(first)).toBe(true);
    expect(first).toBeGreaterThan(0);
    // Неподвижная точка внутри одного пейлоада: подстановка числа в
    // meta.tokens_estimated не меняет оценку на следующем проходе.
    const seeded = { ...payload, meta: { tokens_estimated: first } };
    const second = measureMcpPayload(seeded);
    expect(Number.isInteger(second)).toBe(true);
    expect(measureMcpPayload({ ...payload, meta: { tokens_estimated: second } })).toBe(second);
  });

  it("мета-блок входит в измерение: с meta больше, чем без", () => {
    const payload = { content: [{ type: "text", text: "abc" }] };
    const bare = measureMcpPayload(payload);
    const withMeta = measureMcpPayload({ ...payload, meta: { tokens_estimated: bare } });
    expect(withMeta).toBeGreaterThan(bare);
  });

  it("форма isError (formatError) измеряется без исключений", () => {
    const payload = formatError(new Error("boom"));
    expect(measureMcpPayload(payload)).toBeGreaterThan(0);
  });
});
