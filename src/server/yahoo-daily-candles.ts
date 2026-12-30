import { z } from 'zod'

import { SPICE_DEPLOYMENT_ID } from '../deployment'
import { marketDate } from '../domain/catalyst'
import { chunked } from '../domain/chunked'
import { SPICE_DEPLOYMENT_ID_HEADER } from '../domain/deployment'
import { calendarDaysBetween } from '../domain/expected-move'
import { errorName, toError } from '../domain/failure'
import { EquitySymbolSchema } from '../domain/instrument'
import { addDays, isValidIsoDate } from '../domain/iso-date'
import { isAfterCashClose, MAX_YEAR_CANDLES, YearCandlesSchema } from '../domain/market'
import { d1InListChunks, d1RowPlaceholders, rowsPerD1Statement } from './d1-limits'
import { type AppEnv } from './env'
import { jsonNoStore, jsonPublic, matchesIfNoneMatch } from './http'
import { loadStoredPublicMarketUniverse } from './public-market-universe'
import { yahooFinance, yahooSymbol, type YahooFinanceClient } from './yahoo-finance-client'

/*
 * Yahoo Finance end-of-day daily close store (`yahoo_daily_candles`).
 *
 * Supplies public EOD close, daily change, 52-week high/low, volume, and 1-year daily closes
 * for sparklines, StructureExplorer payoff charts, and Position Watchdog EOD price alerts,
 * completely isolated from tastytrade's licensed market data.
 */

const CANDLE_BOUND_PARAMETERS_PER_ROW = 10
const CANDLE_ROWS_PER_STATEMENT = rowsPerD1Statement(CANDLE_BOUND_PARAMETERS_PER_ROW)
/** Calendar days to pull for a full 1-year daily series (with a week of holiday slack). */
const YEAR_LOOKBACK_CALENDAR_DAYS = 372
/** Minimum calendar-day span required before publishing a 1Y return anchor (`yearAgoClose`). */
const MIN_YEAR_RETURN_SPAN_DAYS = 330
/** Rows lagging `targetDate` beyond this window are likely delisted/halted and retry daily. */
const STALE_HALTED_LAG_DAYS = 14
/** Minimum interval between retries for likely delisted/halted rows so they never hog 45s passes. */
const STALE_HALTED_RETRY_MS = 24 * 60 * 60_000
/** Concurrency budget for batch Yahoo chart refreshes so a Worker tick stays responsive. */
const YAHOO_REFRESH_CONCURRENCY = 8
/** Maximum stale/missing watchlist symbols refreshed in one pass (within Worker subrequest budget). */
export const MAX_YAHOO_CANDLES_PER_TICK = 50

// Daily closes change once per market day; cache 15 minutes in browsers and 1 hour at the edge
// once the full watchlist is populated, and fall back to 60s while missing symbols are catching up.
const YEAR_CANDLES_BROWSER_MAX_AGE_SECONDS = 15 * 60
const YEAR_CANDLES_EDGE_MAX_AGE_SECONDS = 60 * 60
const YEAR_CANDLES_CATCHUP_MAX_AGE_SECONDS = 60

const StoredCandlePointSchema = z.object({
  close: z.number().finite().positive(),
  date: z.string().refine(isValidIsoDate),
})
const StoredClosesSchema = z.array(StoredCandlePointSchema).max(MAX_YEAR_CANDLES)

const StoredSummaryRowSchema = z.object({
  as_of: z.string().refine(isValidIsoDate),
  close: z.number().finite().positive(),
  prev_close: z.number().finite().positive().nullable(),
  symbol: EquitySymbolSchema,
  volume: z.number().nonnegative().nullable(),
  year_ago_close: z.number().finite().positive().nullable(),
  year_high: z.number().finite().positive().nullable(),
  year_low: z.number().finite().positive().nullable(),
})

const StoredSeriesRowSchema = z.object({
  as_of: z.string().refine(isValidIsoDate),
  closes_json: z.string(),
  symbol: EquitySymbolSchema,
})

const StoredAsOfRowSchema = z.object({
  as_of: z.string(),
  symbol: EquitySymbolSchema,
  updated_at: z.string(),
})

export type YahooDailySummary = {
  asOf: string
  change?: number
  changePercent?: number
  close: number
  prevClose?: number
  volume?: number
  yearAgoClose?: number
  yearHigh?: number
  yearLow?: number
}

type BuiltYahooCandleRow = {
  asOf: string
  close: number
  closes: Array<{ close: number; date: string }>
  prevClose: number | null
  symbol: string
  volume: number | null
  yearAgoClose: number | null
  yearHigh: number | null
  yearLow: number | null
}

/** Most recent completed US cash-equity trading date (weekday) at `now`. */
export function lastSettledMarketDate(now: Date): string {
  const today = marketDate(now)
  let day = isAfterCashClose(now) ? today : addDays(today, -1)
  while ([0, 6].includes(new Date(`${day}T00:00:00.000Z`).getUTCDay())) day = addDays(day, -1)
  return day
}

function roundTwo(value: number): number {
  return Math.round(value * 100) / 100
}

/** Lightweight public summary read (no `closes_json`) for `/api/public-snapshot` and symbol pages. */
export async function readYahooDailySummaries(
  db: D1Database | undefined,
  symbols: readonly string[],
): Promise<Map<string, YahooDailySummary>> {
  const summaries = new Map<string, YahooDailySummary>()
  if (!db || !symbols.length) return summaries
  const statements = d1InListChunks(symbols).map((chunk) =>
    db.prepare(
      `SELECT symbol, as_of, close, prev_close, year_ago_close, year_high, year_low, volume
         FROM yahoo_daily_candles
        WHERE symbol IN ${d1RowPlaceholders(chunk.length)}`,
    ).bind(...chunk))
  const batchResults = statements.length === 1
    ? [await statements[0]!.all()]
    : await db.batch(statements)
  let skipped = 0
  for (const { results } of batchResults) {
    for (const raw of results) {
      const parsed = StoredSummaryRowSchema.safeParse(raw)
      if (!parsed.success) {
        skipped += 1
        continue
      }
      const row = parsed.data
      const summary: YahooDailySummary = { asOf: row.as_of, close: row.close }
      if (row.prev_close !== null && row.prev_close > 0) {
        summary.prevClose = row.prev_close
        summary.change = roundTwo(row.close - row.prev_close)
        summary.changePercent = roundTwo(((row.close - row.prev_close) / row.prev_close) * 100)
      }
      if (row.year_ago_close !== null) summary.yearAgoClose = row.year_ago_close
      if (row.year_high !== null) summary.yearHigh = row.year_high
      if (row.year_low !== null) summary.yearLow = row.year_low
      if (row.volume !== null) summary.volume = Math.round(row.volume)
      summaries.set(row.symbol, summary)
    }
  }
  if (skipped) console.warn('YahooDailySummaryRowsSkipped', skipped)
  return summaries
}

/** Stored 1Y daily closes (oldest first) for `/api/public-year-candles`. */
export async function readYahooYearCandleSeries(
  db: D1Database,
  symbols: readonly string[],
): Promise<{ asOf?: string; series: Map<string, number[]> }> {
  const series = new Map<string, number[]>()
  let asOf: string | undefined
  let skipped = 0
  if (!symbols.length) return { series }
  const { results } = await db.prepare(
    `SELECT symbol, closes_json, as_of FROM yahoo_daily_candles
      WHERE symbol IN (SELECT value FROM json_each(?))
      ORDER BY symbol ASC`,
  ).bind(JSON.stringify(symbols)).all()
  for (const raw of results) {
    const row = StoredSeriesRowSchema.safeParse(raw)
    if (!row.success) {
      skipped += 1
      continue
    }
    let closes: Array<{ close: number; date: string }> | undefined
    try {
      closes = StoredClosesSchema.safeParse(JSON.parse(row.data.closes_json)).data
    } catch {
      closes = undefined
    }
    if (!closes?.length) {
      skipped += 1
      continue
    }
    series.set(row.data.symbol, closes.map((point) => point.close))
    // Use the newest `as_of` across rows so one delisted/halted symbol never drags the top-level
    // `asOf` backwards and breaks live-price alignment for every active ticker.
    if (asOf === undefined || row.data.as_of > asOf) asOf = row.data.as_of
  }
  if (skipped) console.warn('YahooYearCandleRowsSkipped', skipped)
  return { asOf, series }
}

/**
 * Weak cyrb53 validator over the deterministically ordered year-candles payload so unchanged
 * EOD series answer `304 Not Modified` without re-sending ~200 KB of closes.
 */
export function yearCandlesEtag(payload: z.infer<typeof YearCandlesSchema>): string {
  const text = JSON.stringify(payload)
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    h1 = Math.imul(h1 ^ code, 2_654_435_761)
    h2 = Math.imul(h2 ^ code, 1_597_334_677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2_246_822_507) ^ Math.imul(h2 ^ (h2 >>> 13), 3_266_489_909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2_246_822_507) ^ Math.imul(h1 ^ (h1 >>> 13), 3_266_489_909)
  const hash = 4_294_967_296 * (2_097_151 & h2) + (h1 >>> 0)
  return `W/"${hash.toString(36)}"`
}

/** Serves `/api/public-year-candles` with deterministic weak `ETag` and `If-None-Match` -> 304. */
export async function servePublicYearCandles(request: Request, env: AppEnv): Promise<Response> {
  if (!env.DB) return jsonNoStore({ error: 'Year history is unavailable' }, { status: 503 })
  try {
    const universe = await loadStoredPublicMarketUniverse(env)
    const { asOf, series } = await readYahooYearCandleSeries(env.DB, universe.symbols)
    const complete = series.size >= universe.symbols.length
    const cacheControl = complete
      ? `public, max-age=${YEAR_CANDLES_BROWSER_MAX_AGE_SECONDS}, s-maxage=${YEAR_CANDLES_EDGE_MAX_AGE_SECONDS}`
      : `public, max-age=${YEAR_CANDLES_CATCHUP_MAX_AGE_SECONDS}, s-maxage=${YEAR_CANDLES_CATCHUP_MAX_AGE_SECONDS}`
    const payload = YearCandlesSchema.parse({
      asOf,
      series: [...series].map(([symbol, closes]) => ({ closes, symbol })),
    })
    const etag = yearCandlesEtag(payload)
    if (matchesIfNoneMatch(request, etag)) {
      return new Response(null, {
        headers: {
          'Cache-Control': cacheControl,
          ETag: etag,
          [SPICE_DEPLOYMENT_ID_HEADER]: SPICE_DEPLOYMENT_ID,
        },
        status: 304,
      })
    }
    return jsonPublic(payload, { headers: { ETag: etag } }, cacheControl)
  } catch (error) {
    console.error('YearCandlesUnavailable', errorName(toError(error)))
    return jsonNoStore({ error: 'Year history is temporarily unavailable' }, { status: 503 })
  }
}

async function fetchYahooDailyRow(
  symbol: string,
  targetDate: string,
  client: Pick<YahooFinanceClient, 'chart'>,
): Promise<BuiltYahooCandleRow | undefined> {
  const chart = await client.chart(yahooSymbol(symbol), {
    interval: '1d',
    period1: addDays(targetDate, -YEAR_LOOKBACK_CALENDAR_DAYS),
    period2: addDays(targetDate, 1),
  })
  const byDate = new Map<string, { close: number; high: number; low: number; volume?: number }>()
  for (const bar of chart.quotes) {
    const close = bar.close
    if (close === null || close === undefined || !Number.isFinite(close) || close <= 0) continue
    const date = marketDate(bar.date)
    if (!isValidIsoDate(date) || date > targetDate) continue
    const high = bar.high !== null && bar.high !== undefined && Number.isFinite(bar.high) && bar.high > 0 ? bar.high : close
    const low = bar.low !== null && bar.low !== undefined && Number.isFinite(bar.low) && bar.low > 0 ? bar.low : close
    const volume = bar.volume !== null && bar.volume !== undefined && Number.isFinite(bar.volume) && bar.volume >= 0
      ? Math.round(bar.volume)
      : undefined
    byDate.set(date, { close: roundTwo(close), high: roundTwo(high), low: roundTwo(low), volume })
  }
  const ordered = [...byDate.entries()].sort(([left], [right]) => left.localeCompare(right))
  if (!ordered.length) return undefined
  const trimmed = ordered.slice(-MAX_YEAR_CANDLES)
  const latest = trimmed[trimmed.length - 1]!
  const prior = trimmed.length >= 2 ? trimmed[trimmed.length - 2]! : undefined
  const oneYearCutoff = addDays(latest[0], -365)
  const yearWindow = trimmed.filter(([date]) => date >= oneYearCutoff)
  const activeWindow = yearWindow.length ? yearWindow : trimmed
  // A 1-bar stub (such as a delisted ticker) has no meaningful multi-session range or 1Y return.
  // Partial-year listings keep their to-date high/low and sparkline, but omit `yearAgoClose`
  // until the series spans a real ~1-year window so incomparable returns never mix into 1Y sorts.
  const hasMultiDaySeries = activeWindow.length >= 2
  let yearHigh: number | null = null
  let yearLow: number | null = null
  if (hasMultiDaySeries) {
    yearHigh = activeWindow[0]![1].high
    yearLow = activeWindow[0]![1].low
    for (const [, bar] of activeWindow) {
      if (bar.high > yearHigh) yearHigh = bar.high
      if (bar.low < yearLow) yearLow = bar.low
    }
  }
  const spanDays = hasMultiDaySeries
    ? calendarDaysBetween(activeWindow[0]![0], latest[0])
    : undefined
  const yearAgoClose = spanDays !== undefined && spanDays >= MIN_YEAR_RETURN_SPAN_DAYS
    ? activeWindow[0]![1].close
    : null
  return {
    asOf: latest[0],
    close: latest[1].close,
    closes: activeWindow.map(([date, bar]) => ({ close: bar.close, date })),
    prevClose: prior ? prior[1].close : null,
    symbol,
    volume: latest[1].volume ?? null,
    yearAgoClose,
    yearHigh,
    yearLow,
  }
}

async function persistYahooCandleRows(db: D1Database, rows: readonly BuiltYahooCandleRow[], now: Date): Promise<void> {
  if (!rows.length) return
  const updatedAt = now.toISOString()
  const statements = chunked(rows, CANDLE_ROWS_PER_STATEMENT).map((chunk) =>
    db.prepare(
      `INSERT INTO yahoo_daily_candles
         (symbol, as_of, close, prev_close, year_ago_close, year_high, year_low, volume, closes_json, updated_at)
       VALUES ${chunk.map(() => d1RowPlaceholders(CANDLE_BOUND_PARAMETERS_PER_ROW)).join(', ')}
       ON CONFLICT(symbol) DO UPDATE SET
         as_of = excluded.as_of,
         close = excluded.close,
         prev_close = excluded.prev_close,
         year_ago_close = excluded.year_ago_close,
         year_high = excluded.year_high,
         year_low = excluded.year_low,
         volume = excluded.volume,
         closes_json = excluded.closes_json,
         updated_at = excluded.updated_at
       WHERE excluded.as_of >= yahoo_daily_candles.as_of`,
    ).bind(...chunk.flatMap((row) => [
      row.symbol, row.asOf, row.close, row.prevClose, row.yearAgoClose,
      row.yearHigh, row.yearLow, row.volume, JSON.stringify(row.closes), updatedAt,
    ])))
  await db.batch(statements)
}

/**
 * Refresh stale or missing `yahoo_daily_candles` rows for `symbols` up to `maxSymbols`.
 * Returns how many rows were written. Missing rows are prioritized before older `as_of` dates.
 */
export async function refreshYahooDailyCandles(
  env: AppEnv,
  symbols: readonly string[],
  now = new Date(),
  client: Pick<YahooFinanceClient, 'chart'> = yahooFinance,
  options: { maxSymbols?: number; pruneUniverse?: boolean } = {},
): Promise<number> {
  const db = env.DB
  if (!db || !symbols.length) return 0
  const canonical = [...new Set(symbols.map((symbol) => EquitySymbolSchema.parse(symbol)))]
  const targetDate = lastSettledMarketDate(now)
  const existing = new Map<string, { asOf: string; updatedAt: string }>()
  const { results } = await db.prepare(
    `SELECT symbol, as_of, updated_at FROM yahoo_daily_candles
      WHERE symbol IN (SELECT value FROM json_each(?))`,
  ).bind(JSON.stringify(canonical)).all()
  for (const raw of results) {
    const parsed = StoredAsOfRowSchema.safeParse(raw)
    if (parsed.success) {
      existing.set(parsed.data.symbol, { asOf: parsed.data.as_of, updatedAt: parsed.data.updated_at })
    }
  }
  const missing = canonical.filter((symbol) => !existing.has(symbol))
  const isLongStale = (asOf: string): boolean => {
    const lagDays = calendarDaysBetween(asOf, targetDate)
    return lagDays !== undefined && lagDays > STALE_HALTED_LAG_DAYS
  }
  const stale = canonical
    .filter((symbol) => {
      const row = existing.get(symbol)
      if (!row || row.asOf >= targetDate) return false
      // Likely delisted or halted rows (>14 days behind targetDate) are retried at most once per
      // day so they cannot monopolize 45-second catch-up slots ahead of active symbols.
      if (isLongStale(row.asOf)) {
        const updatedAtMs = Date.parse(row.updatedAt)
        if (Number.isFinite(updatedAtMs) && now.getTime() - updatedAtMs < STALE_HALTED_RETRY_MS) {
          return false
        }
      }
      return true
    })
    .sort((left, right) => {
      const leftRow = existing.get(left)!
      const rightRow = existing.get(right)!
      const leftTier = isLongStale(leftRow.asOf) ? 1 : 0
      const rightTier = isLongStale(rightRow.asOf) ? 1 : 0
      if (leftTier !== rightTier) return leftTier - rightTier
      return leftRow.asOf.localeCompare(rightRow.asOf)
        || leftRow.updatedAt.localeCompare(rightRow.updatedAt)
    })
  const limit = options.maxSymbols ?? MAX_YAHOO_CANDLES_PER_TICK
  const targets = [...missing, ...stale].slice(0, limit)

  const fetched: BuiltYahooCandleRow[] = []
  for (const group of chunked(targets, YAHOO_REFRESH_CONCURRENCY)) {
    const settled = await Promise.all(group.map(async (symbol) => {
      try {
        return await fetchYahooDailyRow(symbol, targetDate, client)
      } catch (cause) {
        console.error('YahooDailyCandleRefreshFailed', errorName(toError(cause)))
        return undefined
      }
    }))
    for (const row of settled) {
      if (row) fetched.push(row)
    }
  }
  await persistYahooCandleRows(db, fetched, now)
  if (options.pruneUniverse) {
    await db.prepare(
      'DELETE FROM yahoo_daily_candles WHERE symbol NOT IN (SELECT value FROM json_each(?))',
    ).bind(JSON.stringify(canonical)).run()
  }
  return fetched.length
}

/**
 * Latest settled Yahoo close & day change for `symbols`, reading `yahoo_daily_candles` first and
 * fetching directly from Yahoo (and caching) for any symbol missing or behind `lastSettledMarketDate`.
 */
export async function readLatestYahooCloses(
  db: D1Database,
  symbols: readonly string[],
  now = new Date(),
  client: Pick<YahooFinanceClient, 'chart'> = yahooFinance,
): Promise<Map<string, YahooDailySummary>> {
  const canonical = [...new Set(symbols.map((symbol) => EquitySymbolSchema.parse(symbol)))]
  const summaries = await readYahooDailySummaries(db, canonical)
  const targetDate = lastSettledMarketDate(now)
  const needFetch = canonical.filter((symbol) => {
    const row = summaries.get(symbol)
    return !row || row.asOf < targetDate
  })
  if (!needFetch.length) return summaries

  const fetched: BuiltYahooCandleRow[] = []
  for (const group of chunked(needFetch, YAHOO_REFRESH_CONCURRENCY)) {
    const settled = await Promise.all(group.map(async (symbol) => {
      try {
        return await fetchYahooDailyRow(symbol, targetDate, client)
      } catch (cause) {
        console.error('YahooCloseReadFailed', errorName(toError(cause)))
        return undefined
      }
    }))
    for (const row of settled) {
      if (!row) continue
      fetched.push(row)
      const summary: YahooDailySummary = { asOf: row.asOf, close: row.close }
      if (row.prevClose !== null && row.prevClose > 0) {
        summary.prevClose = row.prevClose
        summary.change = roundTwo(row.close - row.prevClose)
        summary.changePercent = roundTwo(((row.close - row.prevClose) / row.prevClose) * 100)
      }
      if (row.yearAgoClose !== null) summary.yearAgoClose = row.yearAgoClose
      if (row.yearHigh !== null) summary.yearHigh = row.yearHigh
      if (row.yearLow !== null) summary.yearLow = row.yearLow
      if (row.volume !== null) summary.volume = row.volume
      summaries.set(row.symbol, summary)
    }
  }
  await persistYahooCandleRows(db, fetched, now).catch((cause: unknown) => {
    console.error('YahooDailyCandlePersistFailed', errorName(toError(cause)))
  })
  return summaries
}
