import { z } from 'zod'

import { EquitySymbolSchema, MAX_EQUITY_SYMBOL_LENGTH, searchFold } from '../domain/instrument'
import { type AppEnv } from './env'
import { CallerVisibleError } from './caller-visible-error'

/**
 * The watchlist is what the market screen loads, and it is never the whole market. A
 * reader who types a name it does not carry is asking about a real instrument, so the
 * search falls through to the instrument catalog — the resolved tastytrade equities
 * this Worker already stores — and the caller admits the match onto the list.
 *
 * Only the catalog answers here. A symbol the catalog has never heard of is resolved
 * against the broker by the caller, so this module stays a pure read.
 */
type SymbolSearchMatch = {
  name: string
  symbol: string
}

/** Long enough for a company name, short enough that no reader typed it by accident. */
export const MAX_QUERY_LENGTH = 48
const MAX_MATCHES = 5

const SYMBOL_PREFIX_REGEX = /^[A-Z0-9/]+$/

const MatchRowSchema = z.object({
  description: z.string().nullable(),
  short_description: z.string().nullable(),
  symbol: EquitySymbolSchema,
})

export function searchableQuery(rawQuery: string): string | undefined {
  const query = rawQuery.trim()
  if (!query || query.length > MAX_QUERY_LENGTH) return undefined
  // LIKE treats these as wildcards, so a reader cannot turn a name search into a scan.
  return searchFold(query).replace(/[%_]/g, ' ').replace(/\s+/g, ' ').trim() || undefined
}

// D1 refuses a LIKE pattern over 50 bytes, and the widest one here wraps the query in two `%`.
const D1_LIKE_PATTERN_MAX_BYTES = 50
const utf8 = new TextEncoder()

/**
 * The query cut, at a character boundary, to what fits D1's pattern limit. A search is capped at
 * `MAX_QUERY_LENGTH` characters, which is within the limit for ASCII but not once a name carries
 * accented letters; the cut keeps the leading text, which is what a name match turns on.
 */
function likePatternText(query: string): string {
  let text = query
  while (utf8.encode(text).length > D1_LIKE_PATTERN_MAX_BYTES - 2) text = text.slice(0, -1)
  return text.trimEnd()
}

/** Exclusive BINARY upper bound for an ASCII symbol prefix so SQLite uses the PRIMARY KEY index. */
function nextPrefixBound(prefix: string): string {
  return `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`
}

function toMatches(result: D1Result): SymbolSearchMatch[] {
  return z.array(MatchRowSchema).parse(result.results).map((row) => ({
    name: row.description ?? row.short_description ?? row.symbol,
    symbol: row.symbol,
  }))
}

/**
 * Symbol first, then company name: an exact ticker outranks a ticker that starts with
 * the query, which outranks a name that starts with it, which outranks a name that
 * merely contains it. Ties break toward the shorter symbol, which is the more likely
 * subject of a bare search.
 *
 * Exact and prefix ticker lookups run directly against the `symbol` primary key first,
 * falling back to the `%LIKE%` company-name scan only when more rows are still needed.
 */
export async function searchInstrumentCatalog(
  env: AppEnv,
  rawQuery: string,
  limit = MAX_MATCHES,
): Promise<SymbolSearchMatch[]> {
  if (!env.DB) throw new CallerVisibleError('SymbolSearch:store-unavailable')
  const query = searchableQuery(rawQuery)
  if (!query) return []
  const boundedLimit = Math.max(1, Math.min(MAX_MATCHES, limit))
  const matches: SymbolSearchMatch[] = []

  if (query.length <= MAX_EQUITY_SYMBOL_LENGTH && SYMBOL_PREFIX_REGEX.test(query)) {
    if (boundedLimit === 1) {
      const exact = await env.DB.prepare(
        `SELECT symbol, description, short_description
         FROM instrument_catalog
         WHERE symbol = ?1
           AND resolution_status = 'resolved'
           AND coalesce(active, 1) = 1`,
      ).bind(query).all()
      const exactMatches = toMatches(exact)
      if (exactMatches.length) return exactMatches
    }

    const prefixResult = await env.DB.prepare(
      `SELECT symbol, description, short_description
       FROM instrument_catalog
       WHERE symbol >= ?1 AND symbol < ?2
         AND +resolution_status = 'resolved'
         AND coalesce(active, 1) = 1
       ORDER BY CASE WHEN symbol = ?1 THEN 0 ELSE 1 END,
         length(symbol), symbol
       LIMIT ?3`,
    ).bind(query, nextPrefixBound(query), boundedLimit).all()
    matches.push(...toMatches(prefixResult))
    if (matches.length >= boundedLimit) return matches
  }

  const remaining = boundedLimit - matches.length
  const pattern = likePatternText(query)
  const prefix = `${pattern}%`
  const contains = `%${pattern}%`
  const matchedSymbols = JSON.stringify(matches.map((match) => match.symbol))
  const fallback = await env.DB.prepare(
    `SELECT symbol, description, short_description
     FROM instrument_catalog
     WHERE resolution_status = 'resolved'
       AND coalesce(active, 1) = 1
       AND coalesce(search_name, upper(coalesce(description, '') || ' ' || coalesce(short_description, ''))) LIKE ?1
       AND symbol NOT IN (SELECT value FROM json_each(?2))
     ORDER BY CASE
         WHEN coalesce(search_name, upper(coalesce(description, ''))) LIKE ?3 THEN 0
         ELSE 1
       END,
       length(symbol), symbol
     LIMIT ?4`,
  ).bind(contains, matchedSymbols, prefix, remaining).all()
  matches.push(...toMatches(fallback))
  return matches
}
