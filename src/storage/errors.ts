/**
 * План 47 S2: ошибки и страж фикстур, вынесенные из `db.ts`.
 *
 * Зачем отдельный модуль: новый SQLite-драйвер (`storage/sqlite/driver.ts`)
 * обязан соблюдать те же правила — фикстуры только readonly, та же семантика
 * «база не найдена / повреждена / схема чужая». Импортировать их из `db.ts`
 * нельзя: в волне W2 `db.ts` станет фасадом над ядром из `src/storage/`, и
 * обратная зависимость дала бы цикл.
 *
 * `db.ts` реэкспортирует оба символа, поэтому существующие импортёры
 * (`import { ReadonlyDbError } from "./db.js"`) продолжают работать без
 * правок — это переезд, а не смена контракта.
 */

import path from "node:path";

/**
 * План 11 (2.2.1): доступ к фикстурам. Фикстуры — эталонные файлы репозитория:
 * их байты защищает fixtures/sha256sums.txt, а RW-открытие мутирует их даже
 * без единого запроса (авто-миграция прячет запись в -wal, отложенный
 * GC-чекпоинт переносит её в main на выходе процесса). Ошибки делятся на три
 * кода: запрещённая RW-открытие фикстуры, устаревшая/слишком новая схема под
 * readonly — починить на месте нельзя, работай на копии.
 *
 * План 47 §3.4: для серверных БД появится отдельный код отказа записи
 * (`WRITE_FORBIDDEN_READONLY`), расширяющий это же объединение — параллельный
 * класс ошибок не заводится.
 */
export type ReadonlyDbErrorCode =
  | "FIXTURE_WRITE_FORBIDDEN"
  | "DB_MISSING_READONLY"
  | "DB_CORRUPT_READONLY"
  | "SCHEMA_TOO_OLD_READONLY"
  | "SCHEMA_TOO_NEW_READONLY";

export class ReadonlyDbError extends Error {
  readonly code: ReadonlyDbErrorCode;
  constructor(code: ReadonlyDbErrorCode, message: string) {
    super(message);
    this.name = "ReadonlyDbError";
    this.code = code;
  }
}

/**
 * Каталог фикстур задаёт окружение (vitest setupFile ставит его на fixtures/
 * репозитория; spawned dist-CLI наследует env). Не задан — стража нет:
 * продакшн и ручные команды (включая make-demo-db.cjs) работают как раньше.
 */
export function fixtureGuardDir(): string | null {
  const raw = process.env.MEGAMEMORY_FIXTURES_DIR;
  if (raw === undefined || raw.trim() === "") return null;
  return path.resolve(raw);
}

/** План 11: путь лежит под каталогом фикстур (строгий префикс с сепаратором). */
export function isUnderFixturesDir(dbPath: string): boolean {
  const guardDir = fixtureGuardDir();
  if (!guardDir) return false;
  const abs = path.resolve(dbPath);
  const rel = path.relative(guardDir, abs);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Сообщение о запрещённой RW-открытии фикстуры — один текст для всех
 * открывателей базы (legacy `KnowledgeDB` и новый драйвер).
 */
export function fixtureWriteForbiddenMessage(dbPath: string): string {
  return (
    `Фикстуры только для чтения: "${path.resolve(dbPath)}" лежит в каталоге фикстур, ` +
    `а это открытие дало бы соединению право записи (RW-открытие мутирует файл ` +
    `даже без запросов — авто-миграция и отложенный чекпоинт). ` +
    `Открой с { readonly: true } или работай на копии во временном каталоге.`
  );
}
