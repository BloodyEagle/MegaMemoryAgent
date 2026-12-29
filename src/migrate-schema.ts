/**
 * Публичный путь к миграциям схемы.
 *
 * План 47 S3: реализация переехала в
 * `src/storage/sqlite/schema-migrations.ts` — `ensureSchema` это SQLite-DDL
 * (форк-колонки, индексы, FTS, бэкрап `name_norm`), то есть слой хранилища.
 *
 * Здесь остаётся реэкспорт: ~15 тестовых файлов и CLI импортируют
 * `./migrate-schema.js`, и менять их ради переезда пути — шум в диффе без
 * выгоды. `export *` отдаёт те же связывания, а не копии.
 */
export * from "./storage/sqlite/schema-migrations.js";
