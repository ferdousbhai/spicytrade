/**
 * tastytrade equity symbology, the one rule every symbol in spicytrade is bound by.
 *
 * "Equity symbols contain only alphanumeric characters (A-Z, 0-9) with an occasional `/`.
 * A few examples: `AAPL` `BRK/A`" - https://developer.tastytrade.com/api-overview/
 * (#tastytrade-symbology).
 *
 * tastytrade publishes no regex and no length: its OpenAPI spec declares `symbol` as a bare
 * string with no `pattern` or `maxLength`. The bounds below are therefore the documented
 * character set plus the shape every published example honors: a root of at most six
 * alphanumerics, which is also the width of the OCC root field, so any optionable equity
 * fits, followed by an optional share class after a single slash that never leads. A
 * leading `/` is a futures symbol and a `:` suffix marks a streamer symbol; neither is an
 * equity, so neither is accepted here.
 *
 * Kept free of Zod so server-rendered route modules can validate addresses without pulling
 * schema code into the base client bundle.
 */

/** The OCC root field's width, which every optionable equity's root fits. */
const MAX_SYMBOL_ROOT = 6
/** The share-class width of the shape described above, after the single slash. */
const MAX_SHARE_CLASS = 3

const equitySymbolBody = (characters: string): string =>
  `${characters}{1,${MAX_SYMBOL_ROOT}}(?:/${characters}{1,${MAX_SHARE_CLASS}})?`

const EQUITY_SYMBOL_BODY = equitySymbolBody('[A-Z0-9]')

/**
 * The shape a symbol may arrive in when it comes out of model text: X's cashtag, any letter
 * case, and nothing else. It admits exactly what `equitySymbolFromModelText` can read, so the
 * schema a provider validates against and the reader behind it cannot disagree about what is
 * well formed.
 */
export const MODEL_TEXT_EQUITY_SYMBOL_PATTERN = `^\\$?${equitySymbolBody('[A-Za-z0-9]')}$`

/** Root, the one slash, and the share class: derived from the pattern's bounds, never restated. */
export const MAX_EQUITY_SYMBOL_LENGTH = MAX_SYMBOL_ROOT + '/'.length + MAX_SHARE_CLASS

export const EQUITY_SYMBOL_PATTERN = `^${EQUITY_SYMBOL_BODY}$`
export const EQUITY_SYMBOL_REGEX = new RegExp(EQUITY_SYMBOL_PATTERN)

/** Trims, upper-cases, and validates an equity symbol against the canonical pattern. */
export function parseEquitySymbol(value: string): string | undefined {
  const normalized = value.trim().toUpperCase()
  return EQUITY_SYMBOL_REGEX.test(normalized) ? normalized : undefined
}

/**
 * The same grammar as a SQL predicate over `column`, for a read that must filter before its LIMIT
 * so the limit counts only symbols the schema will accept. A value satisfies it exactly when it
 * matches `EQUITY_SYMBOL_REGEX`: only `[A-Z0-9/]`, at most one slash, a root of 1 to
 * `MAX_SYMBOL_ROOT` characters, and a share class of 1 to `MAX_SHARE_CLASS` after the slash.
 * The bounds are checked with `length`/`instr` rather than spelled out as one GLOB per width,
 * because D1 refuses a GLOB pattern over 50 bytes and the widest spelled-out shape needs 73.
 * GLOB is case sensitive, so pass the column upper-cased, as `EquitySymbolSchema` reads it.
 */
export function equitySymbolSql(column: string): string {
  const slash = `instr(${column}, '/')`
  return `(${column} NOT GLOB '*[^A-Z0-9/]*'
    AND CASE ${slash}
      WHEN 0 THEN length(${column}) BETWEEN 1 AND ${MAX_SYMBOL_ROOT}
      ELSE ${slash} - 1 BETWEEN 1 AND ${MAX_SYMBOL_ROOT}
        AND length(${column}) - ${slash} BETWEEN 1 AND ${MAX_SHARE_CLASS}
        AND instr(substr(${column}, ${slash} + 1), '/') = 0
    END)`
}

/**
 * A ticker arriving from model text may still wear the cashtag X writes it with, and Reddit
 * uses both forms. Search keeps whichever the venue expects; every provider and internal
 * lookup takes the bare symbol, so a symbol crossing out of model text is read here rather
 * than rejected for a convention it was written in. Anything still unreadable stays refused.
 */
export function equitySymbolFromModelText(value: string): string | undefined {
  return parseEquitySymbol(value.trim().replace(/^\$/, ''))
}

/** Reads every value as a ticker, or names the first one that is not. */
export function equitySymbolsFromModelText(values: readonly string[]):
  { symbols: string[] } | { unreadable: string } {
  const symbols: string[] = []
  for (const value of values) {
    const symbol = equitySymbolFromModelText(value)
    if (symbol === undefined) return { unreadable: value }
    symbols.push(symbol)
  }
  return { symbols }
}
