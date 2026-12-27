import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  createSupervisor,
  resolveIdleMs,
  type SupervisedChild,
  type SupervisorOptions,
} from "../mcp-supervisor.js";

// ---- Фейковый дочерний сервер и ручные часы ----

class FakeChild extends EventEmitter {
  pid: number;
  stdin = new PassThrough();
  stdout = new PassThrough();
  killed = false;
  constructor(pid: number) {
    super();
    this.pid = pid;
  }
  kill(): boolean {
    this.killed = true;
    this.emit("exit", null, "SIGKILL");
    return true;
  }
  respond(message: Record<string, unknown>): void {
    this.stdout.write(JSON.stringify(message) + "\n");
  }
}

class FakeClock {
  time = 0;
  private nextId = 1;
  private timers = new Map<
    number,
    { at: number; every?: number; fn: () => void; kind: "timeout" | "interval" }
  >();
  now = (): number => this.time;
  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + ms, fn, kind: "timeout" });
    return id;
  };
  clearTimeout = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };
  setInterval = (fn: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + ms, every: ms, fn, kind: "interval" });
    return id;
  };
  clearInterval = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };
  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      let best: [number, { at: number; every?: number; fn: () => void; kind: "timeout" | "interval" }] | null = null;
      for (const entry of this.timers.entries()) {
        if (entry[1].at > target) continue;
        if (best === null || entry[1].at < best[1].at) best = entry;
      }
      if (best === null) break;
      const [id, timer] = best;
      this.time = timer.at;
      if (timer.kind === "interval") {
        timer.at += timer.every ?? 1;
      } else {
        this.timers.delete(id);
      }
      timer.fn();
    }
    this.time = target;
  }
}

async function tick(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

interface Harness {
  clock: FakeClock;
  children: FakeChild[];
  input: PassThrough;
  output: PassThrough;
  outputLines: string[];
  logs: string[];
  exits: number[];
  send(line: string | Record<string, unknown>): void;
  nextChild(): FakeChild;
  create(opts?: Partial<SupervisorOptions>): void;
  finishHandshake(child?: FakeChild, version?: string): Promise<void>;
}

function makeHarness(opts?: Partial<SupervisorOptions>): Harness {
  const clock = new FakeClock();
  const children: FakeChild[] = [];
  const input = new PassThrough();
  const output = new PassThrough();
  const outputLines: string[] = [];
  const logs: string[] = [];
  const exits: number[] = [];
  let buffered = "";
  output.on("data", (chunk: Buffer) => {
    buffered += chunk.toString();
    for (;;) {
      const nl = buffered.indexOf("\n");
      if (nl === -1) break;
      outputLines.push(buffered.slice(0, nl));
      buffered = buffered.slice(nl + 1);
    }
  });
  let nextPid = 1000;
  const h: Harness = {
    clock,
    children,
    input,
    output,
    outputLines,
    logs,
    exits,
    send(line) {
      input.write(
        (typeof line === "string" ? line : JSON.stringify(line)) + "\n"
      );
    },
    nextChild() {
      return children[children.length - 1];
    },
    create(overrides = {}) {
      createSupervisor({
        spawnServer: () => {
          const child = new FakeChild(nextPid++);
          children.push(child);
          // Как настоящий child_process: событие spawn приходит после возврата.
          process.nextTick(() => child.emit("spawn"));
          return child as unknown as SupervisedChild;
        },
        input,
        output,
        idleMs: 1000,
        log: (line) => logs.push(line),
        exit: (code) => exits.push(code),
        now: clock.now,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        setInterval: clock.setInterval,
        clearInterval: clock.clearInterval,
        ...opts,
        ...overrides,
      });
    },
    async finishHandshake(child = h.nextChild(), version = "2.18.1") {
      h.send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      });
      h.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      await tick();
      child.respond({
        result: { serverInfo: { name: "megamemory", version }, capabilities: {} },
        jsonrpc: "2.0",
        id: 1,
      });
      await tick();
    },
  };
  return h;
}

function childStdinText(child: FakeChild): string {
  let text = "";
  child.stdin.on("data", (chunk: Buffer) => {
    text += chunk.toString();
  });
  return text;
}

describe("resolveIdleMs (plan 47 B)", () => {
  it("returns the number for a non-negative integer", () => {
    const logs: string[] = [];
    expect(resolveIdleMs("1500", (l) => logs.push(l))).toBe(1500);
    expect(logs).toEqual([]);
  });

  it("returns 0 for 0 (never stop)", () => {
    expect(resolveIdleMs("0", () => {})).toBe(0);
  });

  it("returns the 10 minute default for undefined", () => {
    expect(resolveIdleMs(undefined, () => {})).toBe(600000);
  });

  it("warns and falls back to the default for garbage", () => {
    for (const bad of ["abc", "-5", "1.5", "", "12x", "99999999999999999999"]) {
      const logs: string[] = [];
      expect(resolveIdleMs(bad, (l) => logs.push(l)), bad).toBe(600000);
      expect(logs, bad).toHaveLength(1);
      expect(logs[0]).toContain("MEGAMEMORY_SERVER_IDLE_MS");
    }
  });
});

describe("createSupervisor (plan 47 B)", () => {
  it("passes bytes through in both directions and records the handshake version", async () => {
    const h = makeHarness();
    h.create();
    const child = h.nextChild();
    let fromClient = "";
    child.stdin.on("data", (c: Buffer) => {
      fromClient += c.toString();
    });
    const init = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    };
    h.send(init);
    h.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await tick();
    expect(fromClient).toContain('"method":"initialize"');
    expect(fromClient).toContain('"method":"notifications/initialized"');

    child.respond({ result: { serverInfo: { name: "megamemory", version: "2.18.1" } }, jsonrpc: "2.0", id: 1 });
    await tick();
    expect(h.outputLines).toHaveLength(1);
    expect(JSON.parse(h.outputLines[0]).result.serverInfo.version).toBe("2.18.1");

    // После рукопожатия — обычный запрос и ответ, байты не меняются.
    h.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    await tick();
    expect(fromClient).toContain('"method":"tools/list"');
    child.respond({ result: { tools: [{ name: "understand" }] }, jsonrpc: "2.0", id: 2 });
    await tick();
    expect(JSON.parse(h.outputLines[1]).result.tools[0].name).toBe("understand");
  });

  it("stops the server after idle time and restarts it on the next request", async () => {
    const h = makeHarness();
    h.create();
    const first = h.nextChild();
    await h.finishHandshake(first);
    expect(h.logs.some((l) => l.includes("server started (pid 1000)"))).toBe(true);

    h.clock.advance(999);
    expect(first.stdin.writableEnded).toBe(false);
    h.clock.advance(1);
    expect(first.stdin.writableEnded).toBe(true);
    first.emit("exit", 0, null);
    expect(h.logs.some((l) => l.includes("server stopped after idle (pid 1000)"))).toBe(true);

    // Следующий запрос будит сервер.
    h.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    await tick();
    expect(h.children).toHaveLength(2);
    const second = h.nextChild();
    // initialize повторён побайтово
    let replayed = "";
    second.stdin.on("data", (c: Buffer) => {
      replayed += c.toString();
    });
    await tick();
    expect(replayed).toContain('"method":"initialize"');
    expect(replayed).not.toContain('"method":"notifications/initialized"');
    // ответ на initialize поглощается, клиенту не идёт
    const linesBeforeRestart = h.outputLines.length;
    second.respond({ result: { serverInfo: { name: "megamemory", version: "2.18.1" } }, jsonrpc: "2.0", id: 1 });
    await tick();
    expect(h.outputLines).toHaveLength(linesBeforeRestart);
    expect(replayed).toContain('"method":"notifications/initialized"');
    // затем идёт накопленная очередь
    expect(replayed).toContain('"method":"tools/list"');
    expect(h.logs.some((l) => l.includes("server restarted (pid 1001)"))).toBe(true);
  });

  it("does not let ping keep the server alive and answers ping itself while stopped", async () => {
    const h = makeHarness();
    h.create();
    const child = h.nextChild();
    await h.finishHandshake(child);
    h.clock.advance(900);
    h.send({ jsonrpc: "2.0", id: 50, method: "ping", params: {} });
    await tick();
    expect(h.outputLines.some((l) => l.includes('"id":50') && l.includes('"result":{}'))).toBe(true);
    // ping не сбросил простой: через 100 мс сервер останавливается.
    h.clock.advance(100);
    expect(child.stdin.writableEnded).toBe(true);
    child.emit("exit", 0, null);
    // ping в остановленном состоянии не будит сервер
    h.send({ jsonrpc: "2.0", id: 51, method: "ping", params: {} });
    await tick();
    expect(h.children).toHaveLength(1);
    expect(h.outputLines.some((l) => l.includes('"id":51') && l.includes('"result":{}'))).toBe(true);
  });

  it("keeps the server alive while a request is in flight", async () => {
    const h = makeHarness();
    h.create();
    const child = h.nextChild();
    await h.finishHandshake(child);
    h.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "understand" } });
    await tick();
    h.clock.advance(5000);
    expect(child.stdin.writableEnded).toBe(false);
    child.respond({ result: { content: [] }, jsonrpc: "2.0", id: 2 });
    await tick();
    h.clock.advance(1000);
    expect(child.stdin.writableEnded).toBe(true);
  });

  it("drops a cancelled request so it no longer blocks idle stop", async () => {
    const h = makeHarness();
    h.create();
    const child = h.nextChild();
    await h.finishHandshake(child);
    h.send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: {} });
    await tick();
    h.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } });
    await tick();
    h.clock.advance(1000);
    expect(child.stdin.writableEnded).toBe(true);
  });

  it("forwards a response longer than 64 KiB without JSON.parse", async () => {
    const h = makeHarness();
    h.create();
    const child = h.nextChild();
    await h.finishHandshake(child);
    h.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {} });
    await tick();
    const big = "x".repeat(70 * 1024);
    const spy = vi.spyOn(JSON, "parse");
    try {
      child.respond({ result: { content: [{ type: "text", text: big }] }, jsonrpc: "2.0", id: 3 });
      await tick();
      const parsedLines = spy.mock.calls.map((c) => String(c[0]));
      expect(parsedLines.some((arg) => arg.includes(big))).toBe(false);
    } finally {
      spy.mockRestore();
    }
    const line = h.outputLines[h.outputLines.length - 1];
    expect(line.length).toBeGreaterThan(64 * 1024);
    expect(line.endsWith('"id":3}')).toBe(true);
    // Ответ снял запрос: простой снова останавливает сервер.
    h.clock.advance(1000);
    expect(child.stdin.writableEnded).toBe(true);
  });

  it("exits 1 when the restarted server reports a different version", async () => {
    const h = makeHarness();
    h.create();
    const first = h.nextChild();
    await h.finishHandshake(first, "2.18.1");
    h.clock.advance(1000);
    first.emit("exit", 0, null);
    h.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    await tick();
    const second = h.nextChild();
    await tick();
    second.respond({ result: { serverInfo: { name: "megamemory", version: "2.19.0" } }, jsonrpc: "2.0", id: 1 });
    await tick();
    expect(h.logs.some((l) => l.includes("version changed 2.18.1 -> 2.19.0"))).toBe(true);
    expect(second.stdin.writableEnded).toBe(true);
    second.emit("exit", 0, null);
    expect(h.exits).toEqual([1]);
  });

  it("answers in-flight requests with -32603 when the server exits unexpectedly while running", async () => {
    const h = makeHarness();
    h.create();
    const child = h.nextChild();
    await h.finishHandshake(child);
    h.send({ jsonrpc: "2.0", id: 11, method: "tools/call", params: {} });
    h.send({ jsonrpc: "2.0", id: "req-12", method: "tools/call", params: {} });
    await tick();
    child.emit("exit", 3, null);
    await tick();
    const errors = h.outputLines.map((l) => JSON.parse(l) as { id: number | string; error?: { code: number; message: string } });
    const byId = new Map(errors.map((m) => [m.id, m]));
    for (const id of [11, "req-12"]) {
      const message = byId.get(id);
      expect(message?.error?.code).toBe(-32603);
      expect(message?.error?.message).toContain("server exited unexpectedly (code 3)");
    }
    expect(h.logs.some((l) => l.includes("server exited unexpectedly (code 3)"))).toBe(true);
    // Состояние stopped: следующий запрос поднимает сервер.
    h.send({ jsonrpc: "2.0", id: 13, method: "tools/list", params: {} });
    await tick();
    expect(h.children).toHaveLength(2);
  });

  it("retries a failed revive with the configured delays, then answers queued requests with -32603", async () => {
    const h = makeHarness({ restartDelaysMs: [100, 200] });
    h.create();
    const first = h.nextChild();
    await h.finishHandshake(first);
    h.clock.advance(1000);
    first.emit("exit", 0, null);

    h.send({ jsonrpc: "2.0", id: 20, method: "tools/list", params: {} });
    await tick();
    expect(h.children).toHaveLength(2);
    await tick();
    // Первая попытка провалилась до ответа на initialize
    h.nextChild().emit("exit", 1, null);
    expect(h.logs.some((l) => l.includes("retrying in 100ms"))).toBe(true);
    expect(h.children).toHaveLength(2);
    h.clock.advance(100);
    expect(h.children).toHaveLength(3);
    await tick();
    h.nextChild().emit("exit", 1, null);
    expect(h.logs.some((l) => l.includes("retrying in 200ms"))).toBe(true);
    h.clock.advance(200);
    expect(h.children).toHaveLength(4);
    await tick();
    h.nextChild().emit("exit", 1, null);
    await tick();
    const errorLines = h.outputLines
      .map((l) => JSON.parse(l) as { id?: number; error?: { code: number; message: string } })
      .filter((m) => m.id === 20);
    expect(errorLines).toHaveLength(1);
    const error = errorLines[0];
    expect(error?.error?.code).toBe(-32603);
    expect(error?.error?.message).toContain("server failed to start (code 1)");
    expect(h.exits).toEqual([]);
    // Состояние stopped: следующее обращение начинает новый цикл.
    h.send({ jsonrpc: "2.0", id: 21, method: "tools/list", params: {} });
    await tick();
    expect(h.children).toHaveLength(5);
  });

  it("exits with the server code when the server dies before initialization", async () => {
    const h = makeHarness();
    h.create();
    const child = h.nextChild();
    child.emit("exit", 7, null);
    await tick();
    expect(h.logs.some((l) => l.includes("server exited before initialization (code 7)"))).toBe(true);
    expect(h.exits).toEqual([7]);
  });

  it("closes the server stdin and exits 0 when the client closes input", async () => {
    const h = makeHarness();
    h.create();
    const child = h.nextChild();
    await h.finishHandshake(child);
    h.input.end();
    await tick();
    expect(child.stdin.writableEnded).toBe(true);
    expect(h.exits).toEqual([]);
    child.emit("exit", 0, null);
    expect(h.exits).toEqual([0]);
  });

  it("kills a server that ignores stdin close after stopTimeoutMs", async () => {
    const h = makeHarness({ stopTimeoutMs: 500 });
    h.create();
    const child = h.nextChild();
    await h.finishHandshake(child);
    h.input.end();
    await tick();
    expect(child.killed).toBe(false);
    h.clock.advance(500);
    expect(child.killed).toBe(true);
  });

  it("never stops the server when idleMs is 0", async () => {
    const h = makeHarness({ idleMs: 0 });
    h.create();
    const child = h.nextChild();
    await h.finishHandshake(child);
    h.clock.advance(10 * 60 * 60 * 1000);
    expect(child.stdin.writableEnded).toBe(false);
    expect(h.exits).toEqual([]);
  });

  it("exits 1 when the pending queue overflows maxPendingBytes", async () => {
    const h = makeHarness({ maxPendingBytes: 200, idleMs: 0 });
    h.create();
    const child = h.nextChild();
    await h.finishHandshake(child);
    // Остановим сервер, чтобы запросы копились в очереди.
    child.emit("exit", 0, null);
    await tick();
    h.send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "y".repeat(300) } });
    await tick();
    expect(h.exits).toEqual([1]);
    expect(h.logs.some((l) => l.includes("queue exceeded"))).toBe(true);
  });
});
