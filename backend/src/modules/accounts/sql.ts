/**
 * Minimal helper for composing parameterized SQL predicates.
 *
 * Only fixed, developer-written SQL fragments are ever appended; every caller-supplied value
 * goes through {@link SqlParams.add}, which returns a positional placeholder (`$n`). This keeps
 * dynamic filtering readable without ever concatenating user input into SQL text.
 *
 * @module accounts/sql
 */

/** Accumulates bound parameters and hands out `$n` placeholders. */
export class SqlParams {
  private readonly values: unknown[] = [];

  /** @param initial parameters already referenced by the base query as `$1..$k` */
  constructor(initial: unknown[] = []) {
    this.values.push(...initial);
  }

  /** Bind a value and return its placeholder. */
  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }

  /** The bound values, in placeholder order. */
  get list(): unknown[] {
    return [...this.values];
  }
}

/**
 * Escape LIKE/ILIKE wildcards so user search text is matched literally. Must be used together
 * with `ESCAPE '\'` in the SQL. Backslash is escaped first so it cannot neutralize later escapes.
 *
 * @example escapeLike('50%_off\\') === '50\\%\\_off\\\\'
 */
export function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** Build a `%term%` ILIKE pattern with wildcards in `term` escaped. */
export function containsPattern(term: string): string {
  return `%${escapeLike(term)}%`;
}

/** SQL expression rendering a timestamptz column as a canonical UTC string with microseconds. */
export function utcMicrosExpr(column: string): string {
  // `column` is always a hard-coded identifier from this module, never user input.
  return `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}
