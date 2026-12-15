import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { runGit } from "../artifacts.js";

// План 43, A03 (RV-09; W3.3): после отказа runGit поздние события не
// резолвят и не реджектят промис повторно и не роняют процесс.

interface FakeChild extends EventEmitter {
  stdout: Readable;
  stderr: Readable;
  kill: (signal?: string) => void;
}

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: spawnMock };
});

afterEach(() => {
  vi.restoreAllMocks();
  spawnMock.mockReset();
});

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new Readable({ read: () => {} });
  child.stderr = new Readable({ read: () => {} });
  child.kill = vi.fn();
  return child;
}

describe("runGit: поздние события после отказа (план 43, A03)", () => {
  it("A03: reject по переполнению буфера — поздние data/close/error не меняют исход", async () => {
    const child = fakeChild();
    spawnMock.mockReturnValue(child);

    const pending = runGit(["status"], "C:/tmp/repo", 1024);
    child.stdout.emit("data", Buffer.alloc(2048));
    await expect(pending).rejects.toThrow("git output exceeded the buffer");

    // поздние события: раньше могли мутировать chunks и звать resolve/reject
    expect(() => {
      child.stdout.emit("data", Buffer.alloc(32));
      child.emit("close", 0);
      child.emit("error", new Error("late error"));
    }).not.toThrow();
    await expect(pending.catch((err: Error) => err.message)).resolves.toBe(
      "git output exceeded the buffer"
    );
  });

  it("A03: reject по ошибке процесса — поздний close(0) не резолвит промис", async () => {
    const child = fakeChild();
    spawnMock.mockReturnValue(child);

    const pending = runGit(["log"], "C:/tmp/repo", 1024);
    child.emit("error", Object.assign(new Error("spawn failed"), { code: "ENOENT" }));
    await expect(pending).rejects.toThrow("spawn failed");

    expect(() => child.emit("close", 0)).not.toThrow();
    await expect(pending.catch((err: Error) => err.message)).resolves.toBe("spawn failed");
  });
});
