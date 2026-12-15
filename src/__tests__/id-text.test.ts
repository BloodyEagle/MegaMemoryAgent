import { describe, expect, it } from "vitest";
import {
  disambiguateId,
  formatError,
  makeId,
  parseFileRefs,
  parseStatusScope,
} from "../id-text.js";

// План 43, Ф11 (U): дословный перенос утилит из tools.ts — поведение
// сохранено, re-export обратно совместим.

describe("formatError (план 43, Ф11)", () => {
  it("Error → MEGAMEMORY_ERROR: <message>", () => {
    const out = formatError(new Error("boom"));
    expect(out.isError).toBe(true);
    expect(out.content).toEqual([{ type: "text", text: "MEGAMEMORY_ERROR: boom" }]);
  });

  it("не-Error → String(err)", () => {
    expect(formatError("сбой строки").content[0].text).toBe("MEGAMEMORY_ERROR: сбой строки");
    expect(formatError(42).content[0].text).toBe("MEGAMEMORY_ERROR: 42");
  });
});

describe("makeId (план 43, Ф11)", () => {
  it("латиница, пробелы и цифры → kebab-slug", () => {
    expect(makeId("Plan 43 Vector Integrity")).toBe("plan-43-vector-integrity");
  });

  it("кириллица с ё раскрывается через NFKD в е", () => {
    expect(makeId("Планировщик Ёлки")).toBe("планировщик-елки");
  });

  it("слэш и подчёркивание → дефис; a/b не коллидирует с ab", () => {
    expect(makeId("a/b")).toBe("a-b");
    expect(makeId("a_b")).toBe("a-b");
    expect(makeId("a/b")).not.toBe(makeId("ab"));
  });

  it("диакритика снимается у латинской базы", () => {
    expect(makeId("café")).toBe("cafe");
  });

  it("пустой слаг → node-<sha1-8>, детерминированно", () => {
    const id = makeId("🎉🎉");
    expect(id).toMatch(/^node-[0-9a-f]{8}$/);
    expect(makeId("🎉🎉")).toBe(id);
  });

  it("parentId → префикс через слэш", () => {
    expect(makeId("child", "parent")).toBe("parent/child");
  });
});

describe("disambiguateId (план 43, Ф11)", () => {
  it("суффикс — 8 hex-символов, детерминирован по имени", () => {
    const a = disambiguateId("x", "Alpha");
    expect(a).toMatch(/^x-[0-9a-f]{8}$/);
    expect(disambiguateId("x", "Alpha")).toBe(a);
    expect(disambiguateId("x", "Beta")).not.toBe(a);
  });
});

describe("parseFileRefs (план 43, Ф11)", () => {
  it("валидный JSON-массив → массив", () => {
    expect(parseFileRefs('["src/a.ts:1-2"]')).toEqual(["src/a.ts:1-2"]);
  });

  it("битый JSON → null", () => {
    expect(parseFileRefs("not-json")).toBeNull();
  });

  it("null / пустая строка → null", () => {
    expect(parseFileRefs(null)).toBeNull();
    expect(parseFileRefs("")).toBeNull();
  });
});

describe("parseStatusScope (план 43, Ф11)", () => {
  it("валидный объект → объект", () => {
    expect(parseStatusScope('{"env":"ci"}')).toEqual({ env: "ci" });
  });

  it("не объект → null", () => {
    expect(parseStatusScope("5")).toBeNull();
  });

  it("битый JSON → null", () => {
    expect(parseStatusScope("{")).toBeNull();
  });

  it("null / undefined / пустая строка → null", () => {
    expect(parseStatusScope(null)).toBeNull();
    expect(parseStatusScope(undefined)).toBeNull();
    expect(parseStatusScope("")).toBeNull();
  });
});
