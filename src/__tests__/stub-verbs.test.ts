import { describe, expect, it } from "vitest";
import { CLAIM_VERB_PATTERN, isStubSummary, STUB_CHECK_KINDS } from "../stub.js";

// План 43, Ф11 (U) + RV-08: глаголы-утверждения в коротких саммари.
// «fast check» и «causes a retry» не содержат собственного глагола —
// заглушки; «stores previews on disk» и «uses the shared cache» — приняты.
// Кейс «causes a retry» — K на фикс RV-08 (границы слов): до исправления
// «causes» ложно матчится подстрокой «uses».

describe("isStubSummary — английские глаголы (план 43, Ф11; RV-08)", () => {
  it("короткое саммари без глагола → заглушка: «fast check»", () => {
    expect(isStubSummary("fast check", "decision")).toBe(true);
  });

  it("глагол присутствует → принято: «stores previews on disk»", () => {
    expect(isStubSummary("stores previews on disk", "feature")).toBe(false);
  });

  it("RV-08 (K): «causes a retry» → заглушка, а не «uses»-подстрока", () => {
    expect(CLAIM_VERB_PATTERN.test("causes")).toBe(false);
    expect(isStubSummary("causes a retry", "decision")).toBe(true);
  });

  it("границы слов не ломают самостоятельный глагол «uses»", () => {
    expect(CLAIM_VERB_PATTERN.test("uses")).toBe(true);
    expect(isStubSummary("uses the shared cache", "feature")).toBe(false);
  });

  it("русский путь без изменений", () => {
    expect(isStubSummary("содержит кэш путей", "feature")).toBe(false);
    expect(isStubSummary("быстрый кэш", "feature")).toBe(true);
  });

  it("модули, journal и якоря заглушками не считаются", () => {
    expect(isStubSummary("fast check", "module")).toBe(false);
    expect(isStubSummary("fast check", "journal")).toBe(false);
    expect(isStubSummary("fast check", "decision", "file_ref")).toBe(false);
  });

  it("проверяемые kinds согласованы: journal/module/digest вне списка", () => {
    expect(STUB_CHECK_KINDS.has("journal")).toBe(false);
    expect(STUB_CHECK_KINDS.has("module")).toBe(false);
    expect(STUB_CHECK_KINDS.has("digest")).toBe(false);
    expect(STUB_CHECK_KINDS.has("decision")).toBe(true);
    expect(STUB_CHECK_KINDS.has("feature")).toBe(true);
  });
});
