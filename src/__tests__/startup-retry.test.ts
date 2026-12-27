import { describe, expect, it } from "vitest";
import { isLockError, withLockRetry } from "../startup-retry.js";

describe("isLockError (plan 47 C)", () => {
  it.each([
    "database is locked",
    "SQLITE_BUSY: database is locked",
    "database table is locked",
    "sqlite_busy",
    "Database Is Locked (busy)",
  ])("recognizes %s", (message) => {
    expect(isLockError(new Error(message))).toBe(true);
  });

  it.each([
    "no such table: nodes",
    "disk I/O error",
    "MEGAMEMORY_ERROR: startup migration failed: database is corrupt",
    "UNIQUE constraint failed",
  ])("does not treat %s as a lock", (message) => {
    expect(isLockError(new Error(message))).toBe(false);
  });

  it("handles non-Error values", () => {
    expect(isLockError("database is locked")).toBe(true);
    expect(isLockError({ message: "SQLITE_BUSY" })).toBe(true);
    expect(isLockError(null)).toBe(false);
    expect(isLockError(undefined)).toBe(false);
  });
});

describe("withLockRetry (plan 47 C)", () => {
  it("returns the result on the first successful attempt", async () => {
    let calls = 0;
    const logs: string[] = [];
    const result = await withLockRetry(
      () => {
        calls += 1;
        return "ok";
      },
      { log: (l) => logs.push(l) }
    );
    expect(result).toBe("ok");
    expect(calls).toBe(1);
    expect(logs).toEqual([]);
  });

  it("succeeds on the second attempt after a lock error", async () => {
    let calls = 0;
    const logs: string[] = [];
    const sleeps: number[] = [];
    let time = 0;
    const result = await withLockRetry(
      async () => {
        calls += 1;
        if (calls === 1) throw new Error("database is locked");
        return 42;
      },
      {
        now: () => time,
        sleep: async (ms) => {
          sleeps.push(ms);
          time += ms;
        },
        log: (l) => logs.push(l),
      }
    );
    expect(result).toBe(42);
    expect(calls).toBe(2);
    expect(sleeps).toEqual([1000]);
    expect(logs).toEqual([
      "megamemory: database is busy, retrying startup in 1s (attempt 1)",
    ]);
  });

  it("rethrows a non-lock error immediately without retrying", async () => {
    let calls = 0;
    const logs: string[] = [];
    await expect(
      withLockRetry(
        () => {
          calls += 1;
          throw new Error("no such table: nodes");
        },
        { log: (l) => logs.push(l) }
      )
    ).rejects.toThrow("no such table: nodes");
    expect(calls).toBe(1);
    expect(logs).toEqual([]);
  });

  it("doubles the delay and caps it at maxDelayMs", async () => {
    const sleeps: number[] = [];
    const logs: string[] = [];
    let time = 0;
    let calls = 0;
    await expect(
      withLockRetry(
        () => {
          calls += 1;
          throw new Error("SQLITE_BUSY");
        },
        {
          deadlineMs: 100_000,
          baseDelayMs: 1000,
          maxDelayMs: 4000,
          now: () => time,
          sleep: async (ms) => {
            sleeps.push(ms);
            time += ms;
          },
          log: (l) => logs.push(l),
        }
      )
    ).rejects.toThrow("SQLITE_BUSY");
    // 1000 + 2000 + 4000 + 4000 + ... до дедлайна
    expect(sleeps.slice(0, 5)).toEqual([1000, 2000, 4000, 4000, 4000]);
    expect(sleeps.every((ms) => ms <= 4000)).toBe(true);
    expect(logs[0]).toContain("in 1s (attempt 1)");
    expect(logs[1]).toContain("in 2s (attempt 2)");
    expect(logs[2]).toContain("in 4s (attempt 3)");
  });

  it("throws the last error when the next delay would cross the deadline", async () => {
    let calls = 0;
    let time = 0;
    const sleeps: number[] = [];
    const logs: string[] = [];
    await expect(
      withLockRetry(
        () => {
          calls += 1;
          throw new Error(`database is locked #${calls}`);
        },
        {
          deadlineMs: 2500,
          baseDelayMs: 1000,
          maxDelayMs: 8000,
          now: () => time,
          sleep: async (ms) => {
            sleeps.push(ms);
            time += ms;
          },
          log: (l) => logs.push(l),
        }
      )
    ).rejects.toThrow("database is locked #2");
    // первая пауза 1000 укладывается в дедлайн (0+1000 <= 2500),
    // вторая (1000+2000 > 2500) — уже нет.
    expect(calls).toBe(2);
    expect(sleeps).toEqual([1000]);
    expect(logs).toHaveLength(1);
  });

  it("does not retry when the deadline is already zero", async () => {
    let calls = 0;
    await expect(
      withLockRetry(
        () => {
          calls += 1;
          throw new Error("database is locked");
        },
        { deadlineMs: 0, baseDelayMs: 1000, sleep: async () => {} }
      )
    ).rejects.toThrow("database is locked");
    expect(calls).toBe(1);
  });
});
