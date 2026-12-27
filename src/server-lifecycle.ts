/**
 * План 47 (шаг A): жизненный цикл MCP-сервера без супервизора.
 *
 * Сервер обязан выйти, когда клиент закрыл stdin или умер (EOF/ошибка
 * пайпа): без этого осиротевший процесс держит базу и модель до
 * перезапуска хоста. Здесь же — учёт запросов в работе для короткого
 * ожидания перед выходом. Модуль намеренно не импортирует db.js и
 * embeddings.js: только внедряемые потоки, счётчик и shutdown.
 */

export interface OrphanStreams {
  stdin: {
    readableEnded: boolean;
    destroyed: boolean;
    on(event: string, listener: () => void): unknown;
  };
  stdout: { on(event: string, listener: () => void): unknown };
}

export interface OrphanExitOptions {
  streams: OrphanStreams;
  inFlight: () => number;
  shutdown: () => void;
  exit: (code: number) => void;
  log: (line: string) => void;
  graceMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

const POLL_MS = 50;
const DEFAULT_GRACE_MS = 2000;

/**
 * Выход при закрытии пайпа клиентом.
 *
 * Подписывается на end/error/close у stdin и error у stdout; первый же
 * признак ухода клиента запускает завершение ровно один раз. Если в этот
 * момент есть запросы в работе — ждём их до graceMs (опрос каждые 50 мс),
 * затем всё равно выходим: клиента больше нет, ответы слать некуда.
 */
export function attachOrphanExit(opts: OrphanExitOptions): void {
  const graceMs = opts.graceMs ?? DEFAULT_GRACE_MS;
  const setTimer =
    opts.setTimer ??
    ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  let leaving = false;
  let finished = false;
  let graceTimer: unknown = null;

  const countInFlight = (): number => {
    try {
      return opts.inFlight();
    } catch {
      return 0;
    }
  };

  const finish = (): void => {
    if (finished) return;
    finished = true;
    if (graceTimer !== null) {
      try {
        (opts.clearTimer ?? clearTimeout)(graceTimer as never);
      } catch {
        // таймер уже сработал
      }
      graceTimer = null;
    }
    try {
      opts.shutdown();
    } catch {
      // shutdown не должен мешать выходу
    }
    opts.exit(0);
  };

  const waitForInFlight = (): void => {
    if (finished) return;
    if (countInFlight() <= 0) {
      finish();
      return;
    }
    // Таймер без unref: обязан сработать, даже если других активных
    // дескрипторов не осталось.
    setTimer(() => {
      if (finished) return;
      waitForInFlight();
    }, POLL_MS);
  };

  const onClientGone = (): void => {
    if (leaving) return;
    leaving = true;
    opts.log("megamemory: client disconnected, exiting");
    if (countInFlight() <= 0) {
      finish();
      return;
    }
    graceTimer = setTimer(finish, graceMs);
    waitForInFlight();
  };

  opts.streams.stdin.on("end", onClientGone);
  opts.streams.stdin.on("error", onClientGone);
  opts.streams.stdin.on("close", onClientGone);
  opts.streams.stdout.on("error", onClientGone);
  if (opts.streams.stdin.readableEnded || opts.streams.stdin.destroyed) {
    onClientGone();
  }
}

type Message = Record<string, unknown>;

function isRecord(value: unknown): value is Message {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRequestId(value: unknown): value is number | string {
  return typeof value === "number" || typeof value === "string";
}

function requestIdOf(message: unknown): number | string | undefined {
  if (!isRecord(message)) return undefined;
  if (typeof message.method !== "string") return undefined;
  if ("result" in message || "error" in message) return undefined;
  return isRequestId(message.id) ? message.id : undefined;
}

function cancelledRequestIdOf(message: unknown): number | string | undefined {
  if (!isRecord(message)) return undefined;
  if (message.method !== "notifications/cancelled") return undefined;
  const params = message.params;
  if (!isRecord(params)) return undefined;
  return isRequestId(params.requestId) ? params.requestId : undefined;
}

function isResponseMessage(message: unknown): boolean {
  if (!isRecord(message)) return false;
  if (typeof message.method === "string") return false;
  if (!isRequestId(message.id)) return false;
  return "result" in message || "error" in message;
}

/**
 * Учёт запросов в работе поверх уже подключённого транспорта.
 *
 * Вызывается после server.connect(transport) и оборачивает назначенный
 * SDK transport.onmessage. Счётчик растёт до вызова обработчика и падает,
 * когда возвращённый им промис завершился (успех или ошибка) либо когда
 * ответ с тем же id ушёл через transport.send.
 *
 * Вторая ветка нужна SDK 1.26: его onmessage запускает обработчик
 * асинхронно и возвращает undefined, поэтому о завершении запроса
 * сообщает только отправка ответа (или notifications/cancelled).
 * Транспорт без send (фейки в тестах) считает синхронный возврат
 * завершением сразу.
 */
export function wrapTransportOnMessage(transport: {
  onmessage?: (message: unknown, extra?: unknown) => unknown;
  send?: (message: unknown, ...args: unknown[]) => unknown;
}): { inFlight: () => number } {
  const active = new Set<unknown>();
  const originalOnMessage = transport.onmessage;
  const originalSend = transport.send;
  const hasSend = typeof originalSend === "function";

  if (typeof originalOnMessage === "function") {
    transport.onmessage = function (
      this: unknown,
      message: unknown,
      extra?: unknown
    ): unknown {
      const requestId = requestIdOf(message);
      const cancelledId = cancelledRequestIdOf(message);
      if (requestId !== undefined) active.add(requestId);
      if (cancelledId !== undefined) active.delete(cancelledId);

      let result: unknown;
      try {
        result = originalOnMessage.call(this, message, extra);
      } catch (err) {
        if (requestId !== undefined) active.delete(requestId);
        throw err;
      }

      const thenable =
        result !== null &&
        (typeof result === "object" || typeof result === "function") &&
        typeof (result as { then?: unknown }).then === "function";
      if (thenable) {
        Promise.resolve(result).then(
          () => {
            if (requestId !== undefined) active.delete(requestId);
          },
          () => {
            if (requestId !== undefined) active.delete(requestId);
          }
        );
      } else if (!hasSend && requestId !== undefined) {
        active.delete(requestId);
      }
      return result;
    };
  }

  if (hasSend) {
    transport.send = function (
      this: unknown,
      message: unknown,
      ...args: unknown[]
    ): unknown {
      if (isResponseMessage(message)) {
        const id = (message as Message).id;
        if (isRequestId(id)) active.delete(id);
      }
      return originalSend!.apply(this, [message, ...args]);
    };
  }

  return { inFlight: () => active.size };
}
