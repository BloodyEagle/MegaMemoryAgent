/**
 * План 47 §3.1 / S2: общие фрагменты SQL, не зависящие от диалекта.
 *
 * Диалектные генераторы (upsert/ignore/replace) живут в `SqlDialect`, потому
 * что различаются семантикой; здесь — то, что одинаково: скобки-плейсхолдеры,
 * перевод именованных параметров в позиционные и keyset-пагинация.
 */

/** `?, ?, ?` на `count` позиций. */
export function placeholders(count: number): string {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error(`placeholders: некорректное число ${count}`);
  }
  return new Array(count).fill("?").join(", ");
}

/**
 * Перевод `@name`-параметров в позиционные `?`.
 *
 * Нужен потому, что порт `SqlExecutor` принимает только позиционный массив
 * (план §3.2), а `db.ts` в ~12 местах использует именованные параметры.
 *
 * Каждое вхождение становится отдельным `?` и отдельным значением: позиционный
 * драйвер не знает имён, поэтому повтор `@id` в SQL требует повторить и
 * значение. Дешевле — и единственно верно.
 *
 * Строковые литералы, идентификаторы в кавычках и комментарии не разбираются:
 * внутри них `@` не является параметром.
 *
 * @param sql SQL с `@name`-параметрами.
 * @param params Именованные значения.
 * @returns SQL с `?` и позиционный массив значений.
 */
export function namedToPositional(
  sql: string,
  params: Readonly<Record<string, unknown>>
): { sql: string; params: unknown[] } {
  const values: unknown[] = [];
  let out = "";
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];
    // Строковый литерал: '...' с удвоенной кавычкой как escape.
    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += sql.slice(start, i);
      continue;
    }
    // Идентификатор в двойных кавычках.
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += sql.slice(start, i);
      continue;
    }
    // Строчный комментарий до конца строки.
    if (ch === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      if (end === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    // Блочный комментарий: внутри него `@` тоже не параметр.
    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end + 2);
      i = end + 2;
      continue;
    }
    // Именованный параметр: @ за идентификатором.
    if (ch === "@" && /[A-Za-z_]/.test(sql[i + 1] ?? "")) {
      let end = i + 1;
      while (end < sql.length && /[A-Za-z0-9_]/.test(sql[end])) end += 1;
      const name = sql.slice(i + 1, end);
      if (!(name in params)) {
        throw new Error(`namedToPositional: параметр @${name} не передан`);
      }
      values.push(params[name]);
      out += "?";
      i = end;
      continue;
    }
    out += ch;
    i += 1;
  }

  return { sql: out, params: values };
}

/**
 * Keyset-пагинация: предложение `WHERE` и значения для «после последней
 * строки» по кортежу колонок. Составной ключ сравнивается построчно
 * (`(a, b) > (?, ?)`) — так индекс читается в порядке, а не сортируется вся
 * выборка; синтаксис поддержан SQLite, PostgreSQL и MySQL 8+.
 *
 * @param columns Колонки ключа по возрастанию.
 * @param after Последние значения ключа; пусто — предложение не добавляется.
 * @returns `where` и `params` для подстановки.
 */
export function keysetAfter(
  columns: readonly string[],
  after: readonly unknown[] | undefined
): { where: string | null; params: unknown[] } {
  if (!after || after.length === 0) return { where: null, params: [] };
  if (after.length !== columns.length) {
    throw new Error(
      `keysetAfter: ${columns.length} колонок ключа, а значений ${after.length}`
    );
  }
  const key = columns.join(", ");
  const values = new Array(columns.length).fill("?").join(", ");
  return { where: `(${key}) > (${values})`, params: [...after] };
}
