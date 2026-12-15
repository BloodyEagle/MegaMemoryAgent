import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// План 43, C01 (W3.3): строгий разбор --port в CLI-точке входа. index.ts
// исполняет CLI при импорте — проверка спавном собранного dist; отказы
// завершаются до подъёма сервера, поэтому процесс короткий.

const distIndex = fileURLToPath(new URL("../../dist/index.js", import.meta.url));

function runServe(args: string[]): { status: number | null; stderr: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-plan43-serve-cli-"));
  const db = path.join(dir, "k.db");
  const res = spawnSync(process.execPath, [distIndex, "serve", "--db", db, ...args], {
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true,
  });
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: res.status, stderr: res.stderr ?? "" };
}

describe("serve --port: строгий разбор (план 43, C01)", () => {
  it("C01a (K): --port 4321abc → exit 1, Invalid port '4321abc'", () => {
    const r = runServe(["--port", "4321abc"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Invalid port '4321abc'");
  });

  it("C01b (K): --port=4321abc (eq-форма) → exit 1 с тем же текстом", () => {
    const r = runServe(["--port=4321abc"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Invalid port '4321abc'");
  });

  it("C01c (K): --port= (пустое значение) → exit 1, Invalid port ''", () => {
    const r = runServe(["--port="]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Invalid port ''");
  });
});
