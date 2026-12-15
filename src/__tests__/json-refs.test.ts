import { describe, expect, it } from "vitest";
import { parseJsonArrayOfStrings } from "../json-refs.js";

// План 43, Ф11 (U): единый разбор file_refs — массив строк или null,
// без полу-результатов. Строгая семантика принята по RV-02: один
// не-строчный элемент отбрасывает весь массив, а не фильтруется.

describe("parseJsonArrayOfStrings (план 43, Ф11)", () => {
  it("пустой массив → пустой массив", () => {
    expect(parseJsonArrayOfStrings("[]")).toEqual([]);
  });

  it("массив строк → массив строк", () => {
    expect(parseJsonArrayOfStrings('["src/a.ts:1-2","src/b.ts"]')).toEqual([
      "src/a.ts:1-2",
      "src/b.ts",
    ]);
  });

  it("не массив (строка, число, объект) → null", () => {
    expect(parseJsonArrayOfStrings('"x"')).toBeNull();
    expect(parseJsonArrayOfStrings("5")).toBeNull();
    expect(parseJsonArrayOfStrings("{}")).toBeNull();
  });

  it("один не-строчный элемент → null (строго, без фильтрации)", () => {
    expect(parseJsonArrayOfStrings('["a",5]')).toBeNull();
    expect(parseJsonArrayOfStrings('[null,"a"]')).toBeNull();
  });

  it("битый JSON → null", () => {
    expect(parseJsonArrayOfStrings("{,")).toBeNull();
    expect(parseJsonArrayOfStrings("not-json")).toBeNull();
  });

  it("null / undefined / пустая строка → null", () => {
    expect(parseJsonArrayOfStrings(null)).toBeNull();
    expect(parseJsonArrayOfStrings(undefined)).toBeNull();
    expect(parseJsonArrayOfStrings("")).toBeNull();
  });
});
