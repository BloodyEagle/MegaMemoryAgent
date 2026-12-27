/**
 * План 47 (шаг B): лёгкий stdio-супервизор для MCP-сервера.
 *
 * Хост (ZCode, WebStorm, …) держит один stdio-процесс на сессию и не
 * перезапускает его после выхода. Тяжёлый сервер (база, нативные
 * библиотеки, модель) живёт, пока к нему есть обращения; после простоя
 * супервизор закрывает ему stdin, а первое обращение той же сессии
 * поднимает сервер заново и повторяет рукопожатие. Для хоста соединение
 * не рвётся: байты идут как есть, а ping, пока сервер остановлен,
 * отвечает сам супервизор.
 *
 * Модуль не импортирует db.js и embeddings.js — ядро тестируется на
 * фейковом дочернем процессе и потоках PassThrough.
 */

import { spawn } from "node:child_process";
import path from "node:path";
import type { Readable, Writable } from "node:stream";

export interface SupervisedChild {
  pid?: number;
  stdin: Writable;
  stdout: Readable;
  on(
    event: "exit" | "spawn" | "error",
    listener: (...args: never[]) => void
  ): unknown;
  kill(): boolean;
}

export interface SupervisorOptions {
  spawnServer: () => SupervisedChild;
  input: Readable; // клиент → супервизор
  output: Writable; // супервизор → клиент
  idleMs: number; // 0 — не останавливать
  log: (line: string) => void;
  exit: (code: number) => void;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  stopTimeoutMs?: number; // 5000
  restartDelaysMs?: number[]; // [1000, 2000, 4000]
  maxPendingBytes?: number; // 64 МиБ
}

const DEFAULT_IDLE_MS = 600_000;
const DEFAULT_STOP_TIMEOUT_MS = 5000;
const DEFAULT_RESTART_DELAYS_MS = [1000, 2000, 4000];
const DEFAULT_MAX_PENDING_BYTES = 64 * 1024 * 1024;
const PARSE_LIMIT_BYTES = 64 * 1024;
const RESPONSE_EDGE_BYTES = 300;
const LF = 0x0a;
const INTERNAL_ERROR = -32603;

type SupervisorState = "starting" | "running" | "stopping" | "stopped" | "reviving";
type StopReason = "idle" | "version" | "client" | null;
type RequestId = number | string;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRequestId(value: unknown): value is RequestId {
  return typeof value === "number" || typeof value === "string";
}

function idKey(id: RequestId): string {
  return `${typeof id}:${String(id)}`;
}

function parseJsonObject(line: Buffer): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(line.toString("utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isResponseTo(message: Record<string, unknown>, id: RequestId | undefined): boolean {
  if (id === undefined) return false;
  if (typeof message.method === "string") return false;
  if (!("result" in message) && !("error" in message)) return false;
  return isRequestId(message.id) && idKey(message.id) === idKey(id);
}

function isRequestMessage(message: Record<string, unknown>): boolean {
  if (typeof message.method !== "string") return false;
  if ("result" in message || "error" in message) return false;
  return isRequestId(message.id);
}

function decodeJsonStringToken(token: string): string {
  const inner = token.slice(1, -1);
  return inner.replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt])/g, (_match, esc: string) => {
    switch (esc[0]) {
      case "u":
        return String.fromCharCode(parseInt(esc.slice(1), 16));
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      default:
        return esc;
    }
  });
}

/**
 * Достать id из длинной строки-ответа без JSON.parse: у успешного ответа
 * SDK id стоит в конце строки, у ответа с ошибкой — в начале. Смотрим
 * только первые и последние 300 байт.
 */
function extractLongResponseId(line: Buffer): RequestId | undefined {
  const head = line
    .subarray(0, Math.min(line.length, RESPONSE_EDGE_BYTES))
    .toString("utf8");
  const tail = line
    .subarray(Math.max(0, line.length - RESPONSE_EDGE_BYTES))
    .toString("utf8");
  const idToken = '("(?:[^"\\\\]|\\\\.)*"|-?\\d+)';
  // Успешный ответ SDK: { result, jsonrpc, id } — id в самом конце.
  const tailMatch = new RegExp(`"id"\\s*:\\s*${idToken}\\s*\\}\\s*$`).exec(tail);
  if (tailMatch) return parseIdToken(tailMatch[1]);
  // Ответ с ошибкой SDK: { jsonrpc, id, error } — id в начале.
  const headMatch = new RegExp(`"id"\\s*:\\s*${idToken}`).exec(head);
  if (headMatch) return parseIdToken(headMatch[1]);
  return undefined;
}

function parseIdToken(token: string): RequestId | undefined {
  if (token.startsWith('"')) return decodeJsonStringToken(token);
  const value = Number(token);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** Разбить поток на строки по байту LF; хвост без LF ждёт следующего куска. */
function createLineSplitter(): {
  push: (chunk: Buffer, onLine: (line: Buffer) => void) => void;
  reset: () => void;
} {
  let tail: Buffer = Buffer.alloc(0);
  return {
    push(chunk, onLine) {
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf(LF, start);
        if (nl === -1) break;
        const piece = chunk.subarray(start, nl + 1);
        const line = tail.length > 0 ? Buffer.concat([tail, piece]) : Buffer.from(piece);
        tail = Buffer.alloc(0);
        onLine(line);
        start = nl + 1;
      }
      if (start < chunk.length) {
        const rest = chunk.subarray(start);
        tail = tail.length > 0 ? Buffer.concat([tail, rest]) : Buffer.from(rest);
      }
    },
    reset() {
      tail = Buffer.alloc(0);
    },
  };
}

/**
 * Разобрать MEGAMEMORY_SERVER_IDLE_MS: целое неотрицательное число
 * миллисекунд; 0 — не останавливать сервер по простою. Всё остальное —
 * предупреждение и значение по умолчанию (10 минут).
 */
export function resolveIdleMs(
  value: string | undefined,
  log: (line: string) => void
): number {
  if (value === undefined) return DEFAULT_IDLE_MS;
  const text = value.trim();
  if (/^\d+$/.test(text)) {
    const parsed = Number(text);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  log(
    `megamemory: supervisor: invalid MEGAMEMORY_SERVER_IDLE_MS="${value}", using ${DEFAULT_IDLE_MS}`
  );
  return DEFAULT_IDLE_MS;
}

/**
 * Ядро супервизора. Возвращает управление сразу; вся жизнь — в обработчиках
 * потоков и дочернего процесса.
 */
export function createSupervisor(opts: SupervisorOptions): void {
  const now = opts.now ?? (() => Date.now());
  const setTimeoutFn =
    opts.setTimeout ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const clearTimeoutFn =
    opts.clearTimeout ?? ((handle: unknown): void => clearTimeout(handle as never));
  const setIntervalFn =
    opts.setInterval ??
    ((fn: () => void, ms: number): unknown => setInterval(fn, ms));
  const clearIntervalFn =
    opts.clearInterval ??
    ((handle: unknown): void => clearInterval(handle as never));
  const stopTimeoutMs = opts.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const restartDelaysMs = opts.restartDelaysMs ?? DEFAULT_RESTART_DELAYS_MS;
  const maxPendingBytes = opts.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES;
  const idleMs = opts.idleMs;

  let state: SupervisorState = "starting";
  let child: SupervisedChild | null = null;
  let stopReason: StopReason = null;
  let idleTimer: unknown = null;
  let stopTimer: unknown = null;
  let retryTimer: unknown = null;
  let reviveAttempt = 0;
  let leaving = false;
  let exited = false;

  const inFlight = new Map<string, RequestId>();
  const pending: Buffer[] = [];
  let pendingBytes = 0;

  let savedInitialize: Buffer | null = null;
  let savedInitialized: Buffer | null = null;
  let initId: RequestId | undefined;
  let serverVersion: string | null = null;

  let lastActivity = now();
  const clientLines = createLineSplitter();
  const serverLines = createLineSplitter();

  function exitOnce(code: number): void {
    if (exited) return;
    exited = true;
    if (idleTimer !== null) {
      clearIntervalFn(idleTimer);
      idleTimer = null;
    }
    if (retryTimer !== null) {
      clearTimeoutFn(retryTimer);
      retryTimer = null;
    }
    if (stopTimer !== null) {
      clearTimeoutFn(stopTimer);
      stopTimer = null;
    }
    opts.exit(code);
  }

  function writeOutput(data: Buffer | string): void {
    try {
      opts.output.write(data);
    } catch {
      // клиент уже ушёл — выход обработает onClientGone
    }
  }

  function writeChild(data: Buffer | string): void {
    if (!child) return;
    try {
      child.stdin.write(data);
    } catch {
      // сервер уже ушёл — разберёт обработчик exit
    }
  }

  function writeErrorResponse(id: RequestId, message: string): void {
    writeOutput(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: INTERNAL_ERROR, message },
      }) + "\n"
    );
  }

  function enqueue(line: Buffer): void {
    pendingBytes += line.length;
    if (pendingBytes > maxPendingBytes) {
      pending.length = 0;
      pendingBytes = 0;
      opts.log(
        `megamemory: supervisor: client queue exceeded ${maxPendingBytes} bytes, exiting`
      );
      exitOnce(1);
      return;
    }
    pending.push(Buffer.from(line));
  }

  function flushPending(): void {
    if (pending.length === 0) return;
    const chunks = pending.splice(0, pending.length);
    pendingBytes = 0;
    for (const chunk of chunks) writeChild(chunk);
  }

  function clearPending(): void {
    pending.length = 0;
    pendingBytes = 0;
  }

  function beginIdleStop(): void {
    if (state !== "running" || !child) return;
    state = "stopping";
    stopReason = "idle";
    stopChild(child);
  }

  function stopChild(target: SupervisedChild): void {
    try {
      target.stdin.end();
    } catch {
      // stdin уже закрыт
    }
    if (stopTimer === null) {
      stopTimer = setTimeoutFn(() => {
        stopTimer = null;
        try {
          target.kill();
        } catch {
          // процесс уже завершился
        }
      }, stopTimeoutMs);
    }
  }

  function spawnChild(): void {
    let spawned: SupervisedChild;
    try {
      spawned = opts.spawnServer();
    } catch {
      handleSpawnFailure();
      return;
    }
    child = spawned;
    let settled = false;
    // EPIPE при записи в уже завершившийся сервер не должен ронять супервизор.
    spawned.stdin.on("error", () => {});

    spawned.on("spawn", () => {
      if (child !== spawned) return;
      if (state === "starting") {
        opts.log(
          `megamemory: supervisor: server started (pid ${spawned.pid ?? "?"})`
        );
      } else if (state === "reviving") {
        if (savedInitialize) {
          writeChild(savedInitialize);
        } else {
          // Рукопожатия не было (нестандартный клиент) — повторять нечего.
          state = "running";
          reviveAttempt = 0;
          flushPending();
          opts.log(
            `megamemory: supervisor: server restarted (pid ${spawned.pid ?? "?"})`
          );
        }
      }
    });

    spawned.on("error", () => {
      if (settled) return;
      settled = true;
      onChildExit(spawned, 1);
    });

    spawned.on("exit", (...args: never[]) => {
      if (settled) return;
      settled = true;
      const code = args[0];
      onChildExit(spawned, typeof code === "number" ? code : null);
    });

    spawned.stdout.on("data", (chunk: Buffer | string) => {
      if (child !== spawned) return;
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      lastActivity = now();
      serverLines.push(buffer, (line) => handleServerLine(spawned, line));
    });
  }

  function handleSpawnFailure(): void {
    if (state === "starting") {
      opts.log(
        "megamemory: supervisor: server exited before initialization (code 1)"
      );
      exitOnce(1);
    } else if (state === "reviving") {
      handleReviveFailure(1);
    }
  }

  function handleReviveFailure(exitCode: number): void {
    const delay = restartDelaysMs[reviveAttempt];
    if (delay !== undefined) {
      reviveAttempt += 1;
      opts.log(
        `megamemory: supervisor: server failed to start (code ${exitCode}), retrying in ${delay}ms`
      );
      retryTimer = setTimeoutFn(() => {
        retryTimer = null;
        if (state === "reviving" && child === null) spawnChild();
      }, delay);
      return;
    }
    const message = `megamemory: server failed to start (code ${exitCode}); it retries on the next request`;
    const answered = new Set<string>();
    for (const [key, id] of inFlight) {
      writeErrorResponse(id, message);
      answered.add(key);
    }
    inFlight.clear();
    // Запросы, осевшие в очереди, тоже получают ответ — иначе клиент
    // повиснет до своего таймаута. Уже отвеченные из inFlight не дублируем.
    for (const line of pending) {
      const parsed = parseJsonObject(line);
      if (parsed && isRequestMessage(parsed)) {
        const id = parsed.id as RequestId;
        if (answered.has(idKey(id))) continue;
        writeErrorResponse(id, message);
      }
    }
    clearPending();
    state = "stopped";
    opts.log(
      `megamemory: supervisor: server failed to start (code ${exitCode}), giving up until the next request`
    );
  }

  function onChildExit(target: SupervisedChild, code: number | null): void {
    if (child !== target) return;
    child = null;
    if (stopTimer !== null) {
      clearTimeoutFn(stopTimer);
      stopTimer = null;
    }
    const exitCode = typeof code === "number" ? code : 1;

    if (state === "starting") {
      opts.log(
        `megamemory: supervisor: server exited before initialization (code ${exitCode})`
      );
      exitOnce(exitCode);
      return;
    }

    if (state === "reviving") {
      handleReviveFailure(exitCode);
      return;
    }

    if (state === "running") {
      const message = `megamemory: server exited unexpectedly (code ${exitCode}); it restarts on the next request`;
      for (const id of inFlight.values()) writeErrorResponse(id, message);
      inFlight.clear();
      state = "stopped";
      opts.log(
        `megamemory: supervisor: server exited unexpectedly (code ${exitCode})`
      );
      return;
    }

    if (state === "stopping") {
      const reason = stopReason;
      stopReason = null;
      state = "stopped";
      if (reason === "idle") {
        opts.log(
          `megamemory: supervisor: server stopped after idle (pid ${target.pid ?? "?"})`
        );
        if (pendingBytes > 0 && !leaving) beginRevive();
      } else if (reason === "version") {
        exitOnce(1);
      } else if (reason === "client") {
        exitOnce(0);
      }
    }
  }

  function beginRevive(): void {
    if (state !== "stopped" && state !== "reviving") return;
    if (child !== null) return;
    reviveAttempt = 0;
    state = "reviving";
    spawnChild();
  }

  function handleClientLine(line: Buffer): void {
    const parsed =
      line.length < PARSE_LIMIT_BYTES ? parseJsonObject(line) : undefined;

    // ping супервизор обслуживает сам: он не будит сервер и не мешает
    // остановке по простою.
    if (parsed && parsed.method === "ping" && isRequestId(parsed.id)) {
      writeOutput(
        JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }) + "\n"
      );
      return;
    }

    lastActivity = now();

    if (parsed) {
      if (parsed.method === "initialize") {
        savedInitialize = Buffer.from(line);
        if (isRequestId(parsed.id)) initId = parsed.id;
      } else if (parsed.method === "notifications/initialized") {
        savedInitialized = Buffer.from(line);
      }
      if (isRequestMessage(parsed)) {
        inFlight.set(idKey(parsed.id as RequestId), parsed.id as RequestId);
      } else if (parsed.method === "notifications/cancelled") {
        const params = isRecord(parsed.params) ? parsed.params : undefined;
        if (params && isRequestId(params.requestId)) {
          inFlight.delete(idKey(params.requestId));
        }
      }
    }

    if (state === "running" || state === "starting") {
      writeChild(line);
      return;
    }

    enqueue(line);
    if (state === "stopped" && !leaving && pendingBytes > 0) {
      beginRevive();
    }
  }

  function handleServerLine(target: SupervisedChild, line: Buffer): void {
    const short = line.length < PARSE_LIMIT_BYTES;
    const parsed = short ? parseJsonObject(line) : undefined;

    if (state === "reviving") {
      if (parsed && isResponseTo(parsed, initId)) {
        const result = isRecord(parsed.result) ? parsed.result : undefined;
        const info = result && isRecord(result.serverInfo) ? result.serverInfo : undefined;
        const version =
          info && typeof info.version === "string" ? info.version : "";
        if (version === serverVersion) {
          state = "running";
          reviveAttempt = 0;
          if (savedInitialized) writeChild(savedInitialized);
          flushPending();
          opts.log(
            `megamemory: supervisor: server restarted (pid ${target.pid ?? "?"})`
          );
        } else {
          opts.log(
            `megamemory: supervisor: server version changed ${serverVersion ?? "?"} -> ${version || "?"}, closing the session so the client reconnects`
          );
          state = "stopping";
          stopReason = "version";
          stopChild(target);
        }
        return;
      }
      // Всё до ответа на initialize поглощается.
      return;
    }

    if (state === "stopped") return;
    if (state === "stopping" && stopReason === "version") return;

    if (short) {
      if (parsed) {
        if (typeof parsed.method !== "string") {
          if (isRequestId(parsed.id)) inFlight.delete(idKey(parsed.id));
        }
        if (state === "starting" && isResponseTo(parsed, initId)) {
          const result = isRecord(parsed.result) ? parsed.result : undefined;
          const info =
            result && isRecord(result.serverInfo) ? result.serverInfo : undefined;
          serverVersion =
            info && typeof info.version === "string" ? info.version : "";
          state = "running";
        }
      }
      writeOutput(line);
      return;
    }

    const id = extractLongResponseId(line);
    if (id !== undefined) inFlight.delete(idKey(id));
    writeOutput(line);
  }

  function onClientGone(): void {
    if (leaving) return;
    leaving = true;
    if (idleTimer !== null) {
      clearIntervalFn(idleTimer);
      idleTimer = null;
    }
    if (retryTimer !== null) {
      clearTimeoutFn(retryTimer);
      retryTimer = null;
    }
    if (child) {
      if (state !== "stopping") {
        state = "stopping";
        stopReason = "client";
        stopChild(child);
      } else if (stopReason === "idle") {
        stopReason = "client";
      }
      return;
    }
    state = "stopped";
    exitOnce(0);
  }

  opts.input.on("data", (chunk: Buffer | string) => {
    if (leaving || exited) return;
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    clientLines.push(buffer, handleClientLine);
  });
  opts.input.on("end", onClientGone);
  opts.input.on("error", onClientGone);
  opts.input.on("close", onClientGone);
  opts.output.on("error", onClientGone);

  const inputState = opts.input as unknown as {
    readableEnded?: boolean;
    destroyed?: boolean;
  };
  if (inputState.readableEnded || inputState.destroyed) {
    onClientGone();
    return;
  }

  spawnChild();

  if (idleMs > 0) {
    const checkEveryMs = Math.min(5000, Math.max(250, idleMs / 4));
    idleTimer = setIntervalFn(() => {
      if (state !== "running" || child === null) return;
      if (inFlight.size > 0) return;
      if (now() - lastActivity < idleMs) return;
      beginIdleStop();
    }, checkEveryMs);
    (idleTimer as { unref?: () => void } | null)?.unref?.();
  }
}

/**
 * Точка входа для запуска без команды: поднять супервизор поверх
 * process.stdin/process.stdout и дочернего `node <entry> <args>`.
 */
export async function startSupervisor(): Promise<void> {
  const idleMs = resolveIdleMs(process.env.MEGAMEMORY_SERVER_IDLE_MS, (line) =>
    console.error(line)
  );
  const entry = path.resolve(process.argv[1] ?? "");
  createSupervisor({
    spawnServer: () =>
      spawn(
        process.execPath,
        [...process.execArgv, entry, ...process.argv.slice(2)],
        {
          env: { ...process.env, MEGAMEMORY_SUPERVISED_CHILD: "1" },
          stdio: ["pipe", "pipe", "inherit"],
          windowsHide: true,
        }
      ) as unknown as SupervisedChild,
    input: process.stdin,
    output: process.stdout,
    idleMs,
    log: (line) => console.error(line),
    exit: (code) => process.exit(code),
  });
}
