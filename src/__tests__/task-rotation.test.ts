import { afterEach, describe, expect, it, vi } from "vitest";
import { taskRot } from "../task-rotation.js";

// План 43, Ф11 (U): rot = age_days + (isolated ? 45 : 0) + (overdue ? 400 : 0)
// (план 2 §3). parseSqliteTimestamp/todayUtc не экспортированы — проверяем
// их поведение через taskRot: sqlite-штамп с пробелом и ISO, границы дня.

describe("taskRot (план 43, Ф11)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("возраст: sqlite-штамп с пробелом и ISO дают одинаковый age_days", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
    const iso = taskRot({ created_at: "2026-12-14T12:00:00Z", due_at: null, live_edges: 2 });
    const sqlite = taskRot({ created_at: "2026-12-14 12:00:00", due_at: null, live_edges: 2 });
    expect(iso).toEqual({ rot: 1, overdue: false, age_days: 1 });
    expect(sqlite).toEqual({ rot: 1, overdue: false, age_days: 1 });
  });

  it("изоляция: live_edges=0 добавляет штраф 45", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
    expect(taskRot({ created_at: "2026-12-14T12:00:00Z", due_at: null, live_edges: 0 }).rot).toBe(46);
  });

  it("просрочка: вчерашний due_at → +400, сегодняшний и null → нет", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T01:00:00Z"));
    const overdue = taskRot({ created_at: "2026-12-14T00:00:00Z", due_at: "2026-12-14", live_edges: 1 });
    expect(overdue.overdue).toBe(true);
    expect(overdue.rot).toBe(401);
    expect(taskRot({ created_at: "2026-12-14T00:00:00Z", due_at: "2026-12-15", live_edges: 1 }).overdue).toBe(false);
    expect(taskRot({ created_at: "2026-12-14T00:00:00Z", due_at: null, live_edges: 1 }).overdue).toBe(false);
  });

  it("граница: возраст из будущего зажимается в 0, rot не отрицательный", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
    expect(taskRot({ created_at: "2026-12-20T00:00:00Z", due_at: null, live_edges: 1 })).toEqual({
      rot: 0,
      overdue: false,
      age_days: 0,
    });
  });
});
