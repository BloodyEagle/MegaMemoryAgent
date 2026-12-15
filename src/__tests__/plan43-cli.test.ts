import { describe, expect, it } from "vitest";
import { validatePort } from "../cli-utils.js";

// План 43, Ф5 (C02; W3.3): строгая валидация порта. Строковый ввод обязан
// быть целым числом без мусора: parseInt раньше молча отбрасывал хвост.
// Спавн-проверки parseFlags (--port=4321abc и --port=) — в
// tests/integration/plan43-serve-cli.test.ts: index.ts исполняет CLI при
// импорте, юнит-тестом его не загрузить.

describe("validatePort — строгий разбор (план 43, C02)", () => {
  it("строковый ввод: нечисловой суффикс, пробел и пустое — отказ", () => {
    expect(validatePort(4321, "4321abc")).toMatch(/Invalid port '4321abc'/);
    expect(validatePort(4321, " 4321")).toMatch(/Invalid port ' 4321'/);
    expect(validatePort(4321, "")).toMatch(/Invalid port ''/);
  });

  it("числовая строка с ведущим нулём — как прежде, валидна", () => {
    expect(validatePort(4321, "04321")).toBeNull();
  });

  it("валидный порт и границы диапазона 1–65535", () => {
    expect(validatePort(4321, "4321")).toBeNull();
    expect(validatePort(1)).toBeNull();
    expect(validatePort(65535)).toBeNull();
    expect(validatePort(0)).toMatch(/Invalid port '0'/);
    expect(validatePort(65536)).toMatch(/Invalid port '65536'/);
  });

  it("не-число без rawInput — отказ с String(value)", () => {
    expect(validatePort("abc")).toMatch(/Invalid port 'abc'/);
    expect(validatePort(Number.NaN)).toMatch(/Invalid port 'NaN'/);
  });
});
