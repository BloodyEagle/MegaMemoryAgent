import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import {
  attachOrphanExit,
  wrapTransportOnMessage,
  type OrphanStreams,
} from "../server-lifecycle.js";

class FakeStream extends EventEmitter {
  readableEnded = false;
  destroyed = false;
}

function fakeStreams(): { streams: OrphanStreams; stdin: FakeStream; stdout: FakeStream } {
  const stdin = new FakeStream();
  const stdout = new FakeStream();
  return { streams: { stdin, stdout }, stdin, stdout };
}

describe("attachOrphanExit (plan 47 A)", () => {
  it("exits immediately when stdin closes and nothing is in flight", () => {
    const { streams, stdin } = fakeStreams();
    const logs: string[] = [];
    const exits: number[] = [];
    let shutdowns = 0;
    attachOrphanExit({
      streams,
      inFlight: () => 0,
      shutdown: () => {
        shutdowns += 1;
      },
      exit: (code) => {
        exits.push(code);
      },
      log: (line) => {
        logs.push(line);
      },
    });
    stdin.emit("end");
    expect(logs).toEqual(["megamemory: client disconnected, exiting"]);
    expect(shutdowns).toBe(1);
    expect(exits).toEqual([0]);
  });

  it("waits for in-flight requests to drain before exiting", () => {
    const { streams, stdin } = fakeStreams();
    let inFlight = 2;
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const exits: number[] = [];
    let shutdowns = 0;
    attachOrphanExit({
      streams,
      inFlight: () => inFlight,
      shutdown: () => {
        shutdowns += 1;
      },
      exit: (code) => {
        exits.push(code);
      },
      log: () => {},
      setTimer: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
    });
    stdin.emit("close");
    expect(shutdowns).toBe(0);
    expect(exits).toEqual([]);
    const nextPoll = () => {
      const index = timers.findIndex((t) => t.ms === 50);
      expect(index, "poll timer scheduled").toBeGreaterThanOrEqual(0);
      timers.splice(index, 1)[0].fn();
    };
    inFlight = 1;
    nextPoll();
    expect(shutdowns).toBe(0);
    inFlight = 0;
    nextPoll();
    expect(shutdowns).toBe(1);
    expect(exits).toEqual([0]);
  });

  it("does not wait past graceMs when requests never drain", () => {
    const { streams, stdin } = fakeStreams();
    let inFlight = 1;
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const exits: number[] = [];
    attachOrphanExit({
      streams,
      inFlight: () => inFlight,
      shutdown: () => {},
      exit: (code) => {
        exits.push(code);
      },
      log: () => {},
      graceMs: 2000,
      setTimer: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
    });
    stdin.emit("end");
    expect(timers.some((t) => t.ms === 2000)).toBe(true);
    const grace = timers.find((t) => t.ms === 2000)!;
    grace.fn();
    expect(exits).toEqual([0]);
  });

  it("is idempotent across repeated close events and errors", () => {
    const { streams, stdin, stdout } = fakeStreams();
    const logs: string[] = [];
    const exits: number[] = [];
    let shutdowns = 0;
    attachOrphanExit({
      streams,
      inFlight: () => 0,
      shutdown: () => {
        shutdowns += 1;
      },
      exit: (code) => {
        exits.push(code);
      },
      log: (line) => {
        logs.push(line);
      },
    });
    stdin.emit("end");
    stdin.emit("error", new Error("EPIPE"));
    stdin.emit("close");
    stdout.emit("error", new Error("EPIPE"));
    expect(logs).toEqual(["megamemory: client disconnected, exiting"]);
    expect(shutdowns).toBe(1);
    expect(exits).toEqual([0]);
  });

  it("exits immediately when stdin is already ended or destroyed at attach time", () => {
    for (const mark of ["readableEnded", "destroyed"] as const) {
      const { streams, stdin } = fakeStreams();
      stdin[mark] = true;
      const exits: number[] = [];
      attachOrphanExit({
        streams,
        inFlight: () => 0,
        shutdown: () => {},
        exit: (code) => {
          exits.push(code);
        },
        log: () => {},
      });
      expect(exits, mark).toEqual([0]);
    }
  });
});

describe("wrapTransportOnMessage (plan 47 A)", () => {
  it("counts requests until the handler promise settles and ignores notifications and responses", async () => {
    let release!: () => void;
    const transport: {
      onmessage?: (message: unknown, extra?: unknown) => unknown;
    } = {
      onmessage: (message) => {
        const id = (message as { id?: number }).id;
        if (id === 1) {
          return new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return undefined;
      },
    };
    const { inFlight } = wrapTransportOnMessage(transport);
    transport.onmessage!({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} });
    expect(inFlight()).toBe(1);
    release();
    await Promise.resolve();
    await Promise.resolve();
    expect(inFlight()).toBe(0);

    transport.onmessage!({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(inFlight()).toBe(0);
    transport.onmessage!({ jsonrpc: "2.0", id: 2, result: {} });
    expect(inFlight()).toBe(0);
    transport.onmessage!({ jsonrpc: "2.0", id: 3, error: { code: -1, message: "x" } });
    expect(inFlight()).toBe(0);
  });

  it("restores the counter and rethrows on a synchronous throw", () => {
    const transport: {
      onmessage?: (message: unknown, extra?: unknown) => unknown;
    } = {
      onmessage: () => {
        throw new Error("boom");
      },
    };
    const { inFlight } = wrapTransportOnMessage(transport);
    expect(() =>
      transport.onmessage!({ jsonrpc: "2.0", id: 7, method: "tools/call", params: {} })
    ).toThrow("boom");
    expect(inFlight()).toBe(0);
  });

  it("preserves arguments and this for the wrapped handler", async () => {
    const seen: Array<{ self: unknown; message: unknown; extra: unknown }> = [];
    const transport = {
      marker: "kept",
      onmessage(this: unknown, message: unknown, extra?: unknown) {
        seen.push({ self: this, message, extra });
        return Promise.resolve();
      },
    };
    const { inFlight } = wrapTransportOnMessage(transport);
    const extra = { sessionId: "s" };
    const message = { jsonrpc: "2.0", id: "req-1", method: "ping", params: {} };
    transport.onmessage(message, extra);
    expect(inFlight()).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0].self).toBe(transport);
    expect(seen[0].message).toBe(message);
    expect(seen[0].extra).toBe(extra);
    await Promise.resolve();
    await Promise.resolve();
    expect(inFlight()).toBe(0);
  });

  it("clears the counter on a response sent through transport.send (SDK async dispatch)", () => {
    const sent: unknown[] = [];
    const transport: {
      onmessage?: (message: unknown, extra?: unknown) => unknown;
      send?: (message: unknown) => unknown;
    } = {
      onmessage: () => undefined,
      send: (message) => {
        sent.push(message);
        return Promise.resolve();
      },
    };
    const { inFlight } = wrapTransportOnMessage(transport);
    transport.onmessage!({ jsonrpc: "2.0", id: 9, method: "tools/call", params: {} });
    expect(inFlight()).toBe(1);
    transport.send!({ jsonrpc: "2.0", id: 9, result: { content: [] } });
    expect(inFlight()).toBe(0);
    expect(sent).toHaveLength(1);
  });

  it("drops a cancelled request from the counter", () => {
    const transport: {
      onmessage?: (message: unknown, extra?: unknown) => unknown;
      send?: (message: unknown) => unknown;
    } = {
      onmessage: () => undefined,
      send: () => Promise.resolve(),
    };
    const { inFlight } = wrapTransportOnMessage(transport);
    transport.onmessage!({ jsonrpc: "2.0", id: 5, method: "tools/call", params: {} });
    expect(inFlight()).toBe(1);
    transport.onmessage!({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 5 },
    });
    expect(inFlight()).toBe(0);
  });
});
