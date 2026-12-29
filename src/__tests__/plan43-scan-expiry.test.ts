import { describe, expect, it, vi, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  JOURNAL_MARKERS,
  renderScanText,
  scanExpiryCandidates,
  ScanError,
  type ScanCandidate,
  type ScanReport,
} from "../scan-expiry.js";
import type { KnowledgeDB } from "../db.js";

// execFileSync мокается фабрикой: scan-expiry импортирует тот же модуль,
// поэтому и тест, и продакшн-код видят один vi.fn.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn() };
});

// План 43, Ф4 (W2.1): устойчивость скана истекающих узлов — рендер без
// spread-стеков, маркеры PR после пунктуации, жёсткие опции git, CRLF-вывод.

function candidate(id: string, overrides: Partial<ScanCandidate> = {}): ScanCandidate {
  return {
    id,
    kind: "journal",
    claim_digest: "d",
    status: "active",
    removed_at: null,
    valid_until: null,
    created_at: "2026-12-01T00:00:00Z",
    markers: ["дата"],
    outgoing_live_supports: 1,
    contradictions: [],
    verdict: "журнальные признаки (дата)",
    expire: false,
    ...overrides,
  };
}

function report(candidates: ScanCandidate[]): ScanReport {
  return {
    format_version: 2,
    generated_at: "2026-12-15T00:00:00.000Z",
    source_db: "test.db",
    proposed_until: "2026-12-14T00:00:00.000Z",
    complete: true,
    candidates,
  };
}

/**
 * Минимальная утка под KnowledgeDB: два метода скана.
 *
 * План 47 S3: SQL ушёл из `scan-expiry.ts` в ядро, поэтому утка отдаёт не
 * строки по SQL-тексту, а результат двух типизированных методов. Прежняя
 * форма (`execSqlAll` с подменой по подстроке `FROM edges`) перестала бы
 * соответствовать контракту модуля.
 */
function stubDb(rows: Array<Record<string, unknown>>): KnowledgeDB {
  return {
    dbPath: "test.db",
    getExpiryScanRows: () =>
      rows as Array<{
        id: string;
        kind: string;
        summary: string | null;
        valid_until: string | null;
        status: string | null;
        removed_at: string | null;
        created_at: string | null;
      }>,
    getInformedBySupportPairs: () => [],
  } as unknown as KnowledgeDB;
}

describe("renderScanText — масштаб и стабильность колонок (план 43, E01)", () => {
  it("2000+ строк: без падения, длина всех строк данных одинакова", () => {
    const candidates = Array.from({ length: 2000 }, (_, i) =>
      candidate(`node-${i}`, { markers: ["дата", "релиз"] })
    );
    const text = renderScanText(report(candidates));
    const lines = text.split("\n");
    expect(lines.length).toBeGreaterThan(2000);
    // шапка + подчёркивания + 2000 строк данных + хвост
    const dataLines = lines.slice(2, 2 + 2000);
    const widths = new Set(dataLines.map((l) => l.length));
    expect(widths.size).toBe(1);
    expect(lines[0]).toContain("id");
    expect(lines.find((l) => l.includes("Итого:"))).toContain("Итого: 2000");
  });

  it("пустой отчёт — успешный пустой результат", () => {
    expect(renderScanText(report([]))).toContain("Журнальных узлов не найдено");
  });
});

describe("маркеры журнала (план 43, E02; W2.1)", () => {
  it("«see #123» — PR-маркер; «abc#123» — маркера нет", () => {
    const prRe = JOURNAL_MARKERS.find(([name]) => name === "PR")![1];
    expect(prRe.test("see #123 for details")).toBe(true);
    expect(prRe.test("abc#123")).toBe(false);
    expect(prRe.test("PR 42")).toBe(true);
    expect(prRe.test("see #123")).toBe(true);
  });

  it("скан: узел с «see #123» — кандидат, «abc#123» — нет", () => {
    const rows = [
      { id: "with-pr", kind: "journal", summary: "see #123 for the follow-up", valid_until: null, status: "active", removed_at: null, created_at: "2026-12-01T00:00:00Z" },
      { id: "word-pr", kind: "journal", summary: "abc#123 glued reference", valid_until: null, status: "active", removed_at: null, created_at: "2026-12-01T00:00:00Z" },
    ];
    const result = scanExpiryCandidates(stubDb(rows), { now: new Date("2026-12-15T00:00:00Z") });
    expect(result.candidates.map((c) => c.id)).toEqual(["with-pr"]);
    expect(result.candidates[0].markers).toContain("PR");
  });
});

describe("repoTags — опции git и CRLF (план 43, E03, E04)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function stubRows(): Array<Record<string, unknown>> {
    return [
      {
        id: "claim-node",
        kind: "journal",
        summary: "не влито: версия 1.2.3 ждёт релиза",
        valid_until: null,
        status: "active",
        removed_at: null,
        created_at: "2026-12-01T00:00:00Z",
      },
    ];
  }

  it("E03: git вызывается с timeout 10s, maxBuffer 16 MiB, windowsHide", () => {
    const spy = vi.mocked(execFileSync).mockReturnValue("v1.2.3\n");
    const result = scanExpiryCandidates(stubDb(stubRows()), {
      repoPath: "C:/tmp/repo",
      now: new Date("2026-12-15T00:00:00Z"),
    });
    expect(spy).toHaveBeenCalledWith(
      "git",
      ["tag", "--list"],
      expect.objectContaining({
        cwd: "C:/tmp/repo",
        encoding: "utf-8",
        timeout: 10_000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      })
    );
    expect(result.complete).toBe(true);
  });

  it("E04: CRLF-вывод git — теги без \\r, пустые отброшены", () => {
    vi.mocked(execFileSync).mockReturnValue("v1.2.3\r\n\r\n");
    const result = scanExpiryCandidates(stubDb(stubRows()), {
      repoPath: "C:/tmp/repo",
      now: new Date("2026-12-15T00:00:00Z"),
    });
    // тег распознан → противоречие «не влито при существующем теге»
    expect(
      result.candidates[0].contradictions.some((c) => c.includes("тег v1.2.3"))
    ).toBe(true);
  });

  it("ошибка git — ScanError, а не пустой результат (§7 B4.8)", () => {
    vi.mocked(execFileSync).mockImplementation(() => {
      throw new Error("git not found");
    });
    expect(() =>
      scanExpiryCandidates(stubDb(stubRows()), {
        repoPath: "C:/tmp/repo",
        now: new Date("2026-12-15T00:00:00Z"),
      })
    ).toThrow(ScanError);
  });
});
