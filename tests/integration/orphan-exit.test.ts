import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupDir } from "../../src/__tests__/helpers/cleanup.js";

// План 47, шаг A: сервер без супервизора (MEGAMEMORY_SUPERVISOR=0) обязан
// выйти сам, когда клиент закрыл stdin. На сборке до правки этот файл —
// доказательство дефекта: процесс остаётся жив, база не освобождается.

const repoRoot = path.resolve(import.meta.dirname, "../..");
const serverScript = path.join(repoRoot, "dist", "index.js");

let child: ChildProcess | null = null;
let tmpDir: string | null = null;

afterEach(async () => {
  if (child && child.exitCode === null) {
    child.stdin?.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child?.kill();
        resolve();
      }, 3000);
      child!.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  child = null;
  if (tmpDir) {
    await cleanupDir(tmpDir);
    tmpDir = null;
  }
});

describe("orphan exit (plan 47 A)", () => {
  it(
    "direct mode: closing stdin ends the server with code 0 within 5 s and releases the database file",
    async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-orphan-exit-"));
      const dbFile = path.join(tmpDir, "knowledge.db");
      const home = path.join(tmpDir, "profile");
      fs.mkdirSync(home, { recursive: true });
      child = spawn(process.execPath, [serverScript, "--db", dbFile], {
        cwd: tmpDir,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          APPDATA: path.join(home, "roaming"),
          LOCALAPPDATA: path.join(home, "local"),
          XDG_CONFIG_HOME: path.join(home, "config"),
          XDG_CACHE_HOME: path.join(home, "cache"),
          XDG_DATA_HOME: path.join(home, "data"),
          CODEX_HOME: path.join(home, "codex"),
          CLAUDE_CONFIG_DIR: path.join(home, "claude"),
          OPENCODE_CONFIG_DIR: path.join(home, "opencode"),
          MEGAMEMORY_SUPERVISOR: "0",
          MEGAMEMORY_SEARCH: "fts",
          MEGAMEMORY_AUTO_MIGRATE: "0",
          MEGAMEMORY_AUTO_DIGEST: "0",
          MEGAMEMORY_AUTO_REEMBED: "0",
          MEGAMEMORY_TELEMETRY_PATH: "",
          HF_HUB_OFFLINE: "1",
          TRANSFORMERS_OFFLINE: "1",
          NODE_OPTIONS: "",
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      let stdout = "";
      let stderr = "";
      let initialized = false;
      const ready = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`initialize timed out: ${stderr}`)),
          15000
        );
        child!.stdout!.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
          for (const line of stdout.split(/\r?\n/)) {
            if (!line.trim()) continue;
            try {
              const message = JSON.parse(line) as {
                id?: number;
                result?: { serverInfo?: { name?: string } };
              };
              if (message.id === 1 && message.result?.serverInfo && !initialized) {
                initialized = true;
                clearTimeout(timer);
                resolve();
              }
            } catch {
              // not a JSON-RPC line
            }
          }
        });
        child!.stderr!.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        child!.once("exit", (code) => {
          if (!initialized) {
            clearTimeout(timer);
            reject(new Error(`server exited before initialize (${code}): ${stderr}`));
          }
        });
      });

      child.stdin!.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "orphan-exit-regression", version: "1" },
          },
        }) + "\n"
      );
      await ready;
      child.stdin!.write(
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"
      );

      const startedAt = Date.now();
      const exited = new Promise<number | null>((resolve) => {
        child!.once("exit", (code) => resolve(code));
      });
      child.stdin!.end();
      const code = await Promise.race([
        exited,
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  `server did not exit within 5 s after stdin closed: ${stderr}`
                )
              ),
            5000
          )
        ),
      ]);
      const elapsed = Date.now() - startedAt;
      expect(code).toBe(0);
      expect(elapsed).toBeLessThanOrEqual(5000);
      expect(stderr).toContain("megamemory: client disconnected, exiting");

      // Файл базы удаляется сразу: shutdown() закрыл соединение до exit(0).
      expect(() => fs.rmSync(dbFile, { force: false })).not.toThrow();
      expect(fs.existsSync(dbFile)).toBe(false);
    },
    30000
  );
});
