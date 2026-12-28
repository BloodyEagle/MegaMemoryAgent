/**
 * Публичная точка входа к ядру знания.
 *
 * План 47 S3: реализация переехала в `src/storage/sqlite/core.ts`, а здесь
 * остался прежний контракт — чтобы не править 163 тестовых файла, ~30
 * прод-модулей и все CLI-команды.
 *
 * `KnowledgeDB` — псевдоним `SqliteKnowledgeCore`, то есть ТОТ ЖЕ объект
 * класса, а не наследник и не обёртка. Поэтому сохраняются `instanceof
 * KnowledgeDB`, `KnowledgeDB.prototype.*` и патчи тестов вроде
 * `vi.spyOn(KnowledgeDB.prototype, "execSqlFirst")`, которые наследование не
 * пережило бы (у наследника нет собственных методов на prototype).
 *
 * Остальное (`SCHEMA_VERSION`, `SCHEMA14_LAZY_DDL`, `isNodeExpired`,
 * `UpstreamSchemaError`, `ReadonlyDbError`, `VectorGeneration` и константы
 * retention) реэкспортируется из ядра как есть.
 *
 * В волне W3 появится асинхронный `SqliteKnowledgeStore` — отдельный адаптер
 * над тем же ядром; этот файл останется синхронным фасадом до конца перехода.
 */

export * from "./storage/sqlite/core.js";
export { SqliteKnowledgeCore as KnowledgeDB } from "./storage/sqlite/core.js";
