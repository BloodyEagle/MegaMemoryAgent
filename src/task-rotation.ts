/**
 * W4.3 (декомпозиция tools.ts): ротация задач доски — чистые функции без БД
 * и без связей с раскладкой/бюджетом. Вынесено из tools.ts как первый шаг
 * постепенной декомпозиции god-файла; tools.ts сохраняет re-export для
 * существующих импортёров (например, board.test.ts).
 */

const ROT_ISOLATION_PENALTY = 45;
const ROT_OVERDUE_PENALTY = 400;

function parseSqliteTimestamp(ts: string): number {
  return Date.parse(ts.includes("T") ? ts : ts.replace(" ", "T") + "Z");
}

/** Today as YYYY-MM-DD (UTC) for due_at comparisons. */
function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Plan 2 §3: rot = age_days + (isolated ? 45 : 0) + (overdue ? 400 : 0). */
export function taskRot(task: {
  created_at: string;
  due_at: string | null;
  live_edges: number;
}): { rot: number; overdue: boolean; age_days: number } {
  const ageDays = Math.max(
    0,
    Math.floor((Date.now() - parseSqliteTimestamp(task.created_at)) / 86_400_000)
  );
  const due = task.due_at ? task.due_at.slice(0, 10) : null;
  const overdue = due !== null && due < todayUtc();
  const rot =
    ageDays +
    (task.live_edges === 0 ? ROT_ISOLATION_PENALTY : 0) +
    (overdue ? ROT_OVERDUE_PENALTY : 0);
  return { rot, overdue, age_days: ageDays };
}
