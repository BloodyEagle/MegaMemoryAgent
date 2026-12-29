/**
 * Публичный путь к авто-миграции при открытии.
 *
 * План 47 S3: реализация переехала в `src/storage/sqlite/auto-migrate.ts` —
 * модуль читает `sqlite_master`, `PRAGMA` и форк-колонки, то есть целиком
 * SQLite-слой.
 *
 * Здесь остаётся реэкспорт: `index.ts`, `sync.ts`, `web.ts` и тесты
 * импортируют `./auto-migrate.js`; `export *` отдаёт те же связывания.
 */
export * from "./storage/sqlite/auto-migrate.js";
