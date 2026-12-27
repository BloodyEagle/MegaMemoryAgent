/**
 * План 47 (шаг C): повтор открытия базы, пока её держит другой процесс.
 *
 * Два хоста на одном проекте (ZCode и WebStorm) открывают одну базу:
 * миграция на старте берёт write-lock и после busy_timeout падает с
 * «database is locked». Вместо немедленного отказа открытие повторяется
 * с нарастающей паузой до deadlineMs. Ошибки другого класса летят сразу.
 *
 * Только встроенные модули — модуль тестируется на фейковых часах.
 */

export interface LockRetryOptions {
  deadlineMs?: number; // 30000
  baseDelayMs?: number; // 1000
  maxDelayMs?: number; // 8000
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

const DEFAULT_DEADLINE_MS = 30_000;
const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_MAX_DELAY_MS = 8000;

const LOCK_PATTERNS = [
  "database is locked",
  "database table is locked",
  "sqlite_busy",
];

/** Ошибка занятости базы: текст содержит один из известных маркеров. */
export function isLockError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : error && typeof error === "object" && "message" in error
          ? String((error as { message: unknown }).message)
          : String(error);
  const lower = message.toLowerCase();
  return LOCK_PATTERNS.some((pattern) => lower.includes(pattern));
}

/**
 * Вызвать open; при ошибке занятости повторить с удвоением паузы от
 * baseDelayMs до maxDelayMs, пока не истечёт deadlineMs. Ошибка не того
 * класса и последняя ошибка по дедлайну уходят вызывающему как есть.
 */
export async function withLockRetry<T>(
  open: () => T | Promise<T>,
  opts: LockRetryOptions = {}
): Promise<T> {
  const deadlineMs = opts.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const baseDelayMs = opts.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = opts.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const now = opts.now ?? (() => Date.now());
  const sleep =
    opts.sleep ??
    ((ms: number): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, ms)));
  const log = opts.log ?? (() => {});
  const deadline = now() + deadlineMs;

  let delayMs = baseDelayMs;
  let attempt = 0;
  for (;;) {
    try {
      return await open();
    } catch (err) {
      if (!isLockError(err)) throw err;
      if (now() + delayMs > deadline) throw err;
      attempt += 1;
      log(
        `megamemory: database is busy, retrying startup in ${
          delayMs / 1000
        }s (attempt ${attempt})`
      );
      await sleep(delayMs);
      delayMs = Math.min(delayMs * 2, maxDelayMs);
    }
  }
}
