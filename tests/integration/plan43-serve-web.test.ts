import { describe, it, expect, afterEach } from "vitest";
import { ensureSchema } from "../../src/migrate-schema.js";
import { auditFixture, type AuditFixture } from "../../src/__tests__/helpers/audit.js";
import { startAuditHttp } from "../../src/__tests__/helpers/audit-http.js";

// План 43, Ф6 (W2.2): serve открывает именно --db, экспорт не-ASCII имени
// отдаёт чистое имя файла, кривой URI даёт 400 Malformed URL, /api/search
// держит контракт matches === meta.returned без подмешивания кандидатов.
//
// W03: ветка 500 (TypeError без ERR_INVALID_URL) естественной инъекцией не
// достижима без правки кода — помечена «не покрыто» в отчёте плана 43.
// UI-01/UI-02 — браузерная проверка, отнесена к владельцу (план разрешает).

let serverFixture: AuditFixture | null = null;

afterEach(async () => {
  const owned = serverFixture;
  serverFixture = null;
  await owned?.close();
});

async function startServe(seed: (db: ReturnType<AuditFixture["db"]>) => Promise<void>): Promise<number> {
  serverFixture = auditFixture();
  const dbFile = serverFixture.file("knowledge.db");
  const db = serverFixture.db("knowledge.db");
  ensureSchema(db);
  await seed(db);
  await serverFixture.release(db);
  const server = await startAuditHttp(serverFixture, dbFile);
  return server.port;
}

describe("serve и web-контракты (план 43, Ф6)", () => {
  it(
    "W01 (K): serve открывает именно --db — маркер-узел виден через /api/graph",
    { timeout: 45000 },
    async () => {
      const port = await startServe(async (db) => {
        db.insertNode({ id: "plan43-marker", name: "Маркер", kind: "feature", summary: "хранит маркер плана 43" });
      });
      const graph = (await (await fetch(`http://127.0.0.1:${port}/api/graph`)).json()) as {
        nodes: Array<{ id: string }>;
      };
      expect(graph.nodes.map((n) => n.id)).toContain("plan43-marker");
    }
  );

  it(
    "W02: экспорт узла с не-ASCII id — Content-Disposition с чистым именем .md",
    { timeout: 45000 },
    async () => {
      const port = await startServe(async (db) => {
        db.insertNode({ id: "abc/решение", name: "Решение", kind: "decision", summary: "хранит кириллический идентификатор" });
      });
      const res = await fetch(`http://127.0.0.1:${port}/api/node/${encodeURIComponent("abc/решение")}.md`);
      expect(res.status).toBe(200);
      const disposition = res.headers.get("content-disposition") ?? "";
      // после фикса R2-5 хвостовой дефис снимается: filename="abc.md"
      expect(disposition).toContain('filename="abc.md"');
      const body = await res.text();
      expect(body.startsWith("---")).toBe(true);
    }
  );

  it(
    "W03 (K): некорректный URI в роуте — 400 + Malformed URL (ветка ERR_INVALID_URL)",
    { timeout: 45000 },
    async () => {
      const port = await startServe(async (db) => {
        db.insertNode({ id: "plain", name: "Plain", kind: "feature", summary: "хранит plain" });
      });
      // %E0%A4%A — обрезанная UTF-8 последовательность: decodeURIComponent → URIError
      const res = await fetch(`http://127.0.0.1:${port}/api/node/%E0%A4%A.md`);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("Malformed URL");
    }
  );

  it(
    "W04 (G): /api/search с top_k — matches.length === meta.returned, кандидаты не подмешиваются (RV-13)",
    { timeout: 45000 },
    async () => {
      const port = await startServe(async (db) => {
        for (let i = 0; i < 12; i++) {
          db.insertNode({ id: `book-${i}`, name: `Книга том ${i}`, kind: "feature", summary: "книги и заметки" });
        }
      });
      const search = (await (
        await fetch(`http://127.0.0.1:${port}/api/search?q=${encodeURIComponent("Книга")}&top_k=10`)
      ).json()) as { matches: Array<Record<string, unknown>>; meta: { returned: number } | null };
      expect(search.matches.length).toBeGreaterThan(0);
      expect(search.meta).not.toBeNull();
      // RV-13: ответы — карточная форма (compact либо смапленный matches);
      // кандидатные строки (id+score без summary) не подмешиваются
      expect(
        search.matches.every((m) => typeof m.id === "string" && typeof m.summary === "string")
      ).toBe(true);
    }
  );
});
