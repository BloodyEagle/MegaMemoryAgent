import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "libsql";
import { cleanupDir } from "../../src/__tests__/helpers/cleanup.js";

// План 47 C: второй хост держит write-lock дольше busy_timeout (5 с) —
// сервер повторяет открытие базы и в итоге отвечает на рукопожатие;
// в stderr есть строка "retrying startup". На сборке до правки сервер
// падает с "startup migration failed: database is locked".

const repoRoot = path.resolve(import.meta.dirname, "../..");
const serverScript = path.join(repoRoot, "dist", "index.js");

let child: ChildProcess | null = null;
let tmpDir: string | null = null;
let locker: Database.Database | null = null;

afterEach(async () => {
  if (locker) {
    try {
      locker.exec("ROLLBACK");
    } catch {
      // транзакция уже закрыта
    }
    try {
      locker.close();
    } catch {
      // соединение уже закрыто
    }
    locker = null;
  }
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

describe("startup lock retry (plan 47 C)", () => {
  it(
    "retries opening the database while another process holds BEGIN IMMEDIATE, then initializes",
    async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-startup-lock-"));
      const dbFile = path.join(tmpDir, "knowledge.db");

      // Соседний процесс (здесь — соединение теста) держит write-lock на
      // пустой базе: открытие сервера упирается в BEGIN IMMEDIATE миграции.
      locker = new Database(dbFile);
      locker.exec("BEGIN IMMEDIATE");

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
          20000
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
              // не JSON-RPC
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
            clientInfo: { name: "startup-lock-retry", version: "1" },
          },
        }) + "\n"
      );

      // Держим лок дольше busy_timeout (5000 мс), затем отпускаем.
      await new Promise((resolve) => setTimeout(resolve, 6500));
      locker.exec("ROLLBACK");
      locker.close();
      locker = null;

      await ready;
      expect(stderr).toContain("megamemory: database is busy, retrying startup");
    },
    30000
  );
});
