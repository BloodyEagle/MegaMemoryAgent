import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupDir } from "../../src/__tests__/helpers/cleanup.js";

// План 47 B: собранный dist под супервизором. Сервер после простоя
// останавливается, супервизор отвечает на ping сам, следующее обращение
// поднимает сервер заново с тем же рукопожатием; состав tools/list не
// отличается от прямого режима (MEGAMEMORY_SUPERVISOR=0).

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

function isolatedEnv(tmp: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  const home = path.join(tmp, "profile");
  fs.mkdirSync(home, { recursive: true });
  return {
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
    MEGAMEMORY_SEARCH: "fts",
    MEGAMEMORY_AUTO_MIGRATE: "0",
    MEGAMEMORY_AUTO_DIGEST: "0",
    MEGAMEMORY_AUTO_REEMBED: "0",
    MEGAMEMORY_TELEMETRY_PATH: "",
    HF_HUB_OFFLINE: "1",
    TRANSFORMERS_OFFLINE: "1",
    NODE_OPTIONS: "",
    ...extra,
  };
}

interface Client {
  request(method: string, params?: unknown): Promise<any>;
  notify(method: string): void;
  stderr: () => string;
  exitCode: () => number | null;
  exited: Promise<number | null>;
  close(): Promise<void>;
}

function start(env: NodeJS.ProcessEnv, cwd: string, dbFile: string): Client {
  child = spawn(process.execPath, [serverScript, "--db", dbFile], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const proc = child;
  let buffered = "";
  let stderr = "";
  let nextId = 0;
  const pending = new Map<
    number,
    { resolve: (v: any) => void; reject: (e: Error) => void }
  >();
  const exited = new Promise<number | null>((resolve) => {
    proc.once("exit", (code) => {
      for (const p of pending.values()) p.reject(new Error(`exited ${code}: ${stderr}`));
      pending.clear();
      resolve(code);
    });
  });
  proc.stderr!.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  proc.stdin!.on("error", () => {});
  proc.stdout!.on("data", (chunk: Buffer) => {
    buffered += chunk.toString();
    for (;;) {
      const nl = buffered.indexOf("\n");
      if (nl === -1) break;
      const line = buffered.slice(0, nl).trim();
      buffered = buffered.slice(nl + 1);
      if (!line) continue;
      let message: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof message.id === "number" && pending.has(message.id)) {
        const p = pending.get(message.id)!;
        pending.delete(message.id);
        if (message.error) p.reject(new Error(message.error.message ?? "rpc error"));
        else p.resolve(message.result);
      }
    }
  });
  return {
    request(method, params) {
      const id = ++nextId;
      const response = new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timeout on ${method}: ${stderr}`));
        }, 20000);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
      });
      proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return response;
    },
    notify(method) {
      proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
    },
    stderr: () => stderr,
    exitCode: () => proc.exitCode,
    exited,
    async close() {
      if (proc.exitCode === null) proc.stdin!.end();
      await Promise.race([
        exited,
        new Promise<void>((resolve) => setTimeout(resolve, 4000)),
      ]);
      if (proc.exitCode === null) proc.kill();
    },
  };
}

async function initialize(client: Client): Promise<void> {
  await client.request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "supervisor-integration", version: "1" },
  });
  client.notify("notifications/initialized");
}

function toolNames(result: { tools: Array<{ name: string }> }): string[] {
  return result.tools.map((t) => t.name).sort();
}

function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        resolve(false);
      }
    }, 50);
  });
}

function serverPidsFromStderr(text: string): number[] {
  const pids: number[] = [];
  for (const match of text.matchAll(/server started \(pid (\d+)\)/g)) {
    pids.push(Number(match[1]));
  }
  return pids;
}

function serverPidAfterIdle(text: string): number | null {
  const matches = [...text.matchAll(/server stopped after idle \(pid (\d+)\)/g)];
  if (matches.length === 0) return null;
  return Number(matches[matches.length - 1][1]);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("mcp supervisor (plan 47 B)", () => {
  it(
    "serves the same tools/list as direct mode, stops the server after idle and restarts it on demand",
    async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-supervisor-int-"));
      const dbFile = path.join(tmpDir, "knowledge.db");

      // Прямой режим — эталон состава инструментов.
      const direct = start(
        isolatedEnv(path.join(tmpDir, "direct"), { MEGAMEMORY_SUPERVISOR: "0" }),
        tmpDir,
        dbFile
      );
      await initialize(direct);
      const directTools = toolNames(
        (await direct.request("tools/list", {})) as { tools: Array<{ name: string }> }
      );
      await direct.close();
      child = null;

      const supervised = start(
        isolatedEnv(path.join(tmpDir, "supervised"), {
          MEGAMEMORY_SERVER_IDLE_MS: "1500",
        }),
        tmpDir,
        dbFile
      );
      await initialize(supervised);
      const tools = toolNames(
        (await supervised.request("tools/list", {})) as { tools: Array<{ name: string }> }
      );
      expect(tools).toEqual(directTools);
      expect(tools.length).toBeGreaterThan(0);

      const pidsAfterStart = serverPidsFromStderr(supervised.stderr());
      expect(pidsAfterStart.length).toBeGreaterThanOrEqual(1);
      const firstPid = pidsAfterStart[0];
      expect(isAlive(firstPid)).toBe(true);

      // После простоя сервер остановлен, супервизор жив.
      const stopped = await waitFor(
        () => serverPidAfterIdle(supervised.stderr()) === firstPid,
        15000
      );
      expect(stopped, supervised.stderr()).toBe(true);
      const gone = await waitFor(() => !isAlive(firstPid), 5000);
      expect(gone, `server pid ${firstPid} still alive`).toBe(true);
      expect(supervised.exitCode()).toBeNull();

      // Повторный tools/list отвечает: супервизор поднимает сервер заново.
      const again = toolNames(
        (await supervised.request("tools/list", {})) as { tools: Array<{ name: string }> }
      );
      expect(again).toEqual(directTools);
      const restartLine = await waitFor(
        () => /server restarted \(pid \d+\)/.test(supervised.stderr()),
        5000
      );
      expect(restartLine, supervised.stderr()).toBe(true);
      const restartedPid = Number(
        /server restarted \(pid (\d+)\)/.exec(supervised.stderr())![1]
      );
      expect(restartedPid).not.toBe(firstPid);
      expect(isAlive(restartedPid)).toBe(true);

      // Закрытие stdin убирает оба процесса.
      await supervised.close();
      child = null;
      expect(supervised.exitCode()).toBe(0);
      const restartedGone = await waitFor(() => !isAlive(restartedPid), 5000);
      expect(restartedGone, `restarted server pid ${restartedPid} still alive`).toBe(true);
    },
    30000
  );
});
