import { z } from 'zod'

import { CandlePointSchema, MAX_YEAR_CANDLES, type CandlePoint } from '../domain/candle'
import {
  computePriceRegime,
  SymbolDdResearchResponseSchema,
  type PriceRegimeSummary,
  type SymbolDdResearchResponse,
} from '../domain/fundamentals'
import { EquitySymbolSchema } from '../domain/instrument'
import { type AppEnv } from './env'
import { loadStoredPublicMarketUniverse } from './public-market-universe'
import {
  readOrRefreshSecFilings,
  readOrRefreshSecFundamentals,
  readStoredSecFilings,
  readStoredSecFundamentals,
} from './sec-edgar'
import { readOrRefreshYahooPositioning, readStoredYahooPositioning } from './yahoo-positioning'

const StoredCandleRowSchema = z.object({ closes_json: z.string() })
const StoredClosesSchema = z.array(CandlePointSchema).max(MAX_YEAR_CANDLES)
const StoredQuoteRowSchema = z.object({ price: z.number(), year_high: z.number().nullable() })

async function readStoredCandlePoints(db: D1Database, symbol: string): Promise<CandlePoint[] | undefined> {
  const raw = await db.prepare('SELECT closes_json FROM year_candles WHERE symbol = ?').bind(symbol).first()
  const row = StoredCandleRowSchema.safeParse(raw)
  if (!row.success) return undefined
  try {
    return StoredClosesSchema.safeParse(JSON.parse(row.data.closes_json)).data
  } catch {
    return undefined
  }
}

async function readPriceRegime(
  db: D1Database,
  symbol: string,
  livePrice?: number,
  yearHigh?: number,
): Promise<PriceRegimeSummary | null> {
  const [points, quote] = await Promise.all([
    readStoredCandlePoints(db, symbol),
    livePrice !== undefined
      ? Promise.resolve(undefined)
      : db.prepare(
        `SELECT q.price AS price, m.year_high AS year_high
         FROM tastytrade_market_quotes q
         LEFT JOIN tastytrade_market_metrics m ON m.symbol = q.symbol
         WHERE q.symbol = ?`,
      ).bind(symbol).first().catch(() => null),
  ])
  const parsedQuote = quote ? StoredQuoteRowSchema.safeParse(quote).data : undefined
  const spot = livePrice ?? parsedQuote?.price
  const high = yearHigh ?? parsedQuote?.year_high ?? undefined
  return computePriceRegime(points, spot, high)
}

/**
 * Strictly read-only D1 snapshot of fundamental, SEC filing, positioning, and price-regime data
 * for `/options/$symbol` SSR. Never triggers network requests or D1 writes.
 */
export async function readStoredSymbolDdResearch(
  db: D1Database,
  symbol: string,
  options: { livePrice?: number; now?: Date; yearHigh?: number } = {},
): Promise<SymbolDdResearchResponse> {
  const canonical = EquitySymbolSchema.parse(symbol)
  const now = options.now ?? new Date()
  const [fundamentals, filings, positioning, regime] = await Promise.all([
    readStoredSecFundamentals(db, canonical, now),
    readStoredSecFilings(db, canonical, now),
    readStoredYahooPositioning(db, canonical, now),
    readPriceRegime(db, canonical, options.livePrice, options.yearHigh),
  ])
  return SymbolDdResearchResponseSchema.parse({
    filings,
    fundamentals,
    positioning,
    regime,
    symbol: canonical,
  })
}

/**
 * Attention-funded refresh of SEC EDGAR fundamentals, SEC filings, and Yahoo Finance positioning
 * for one symbol. Runs SEC reads concurrently, then fetches Yahoo positioning (including Yahoo's
 * quarterly ADR financials fallback whenever SEC US-GAAP XBRL is unavailable for the issuer).
 */
export async function refreshSymbolDdResearch(
  db: D1Database,
  symbol: string,
  options: { now?: Date } = {},
): Promise<SymbolDdResearchResponse> {
  const canonical = EquitySymbolSchema.parse(symbol)
  const now = options.now ?? new Date()
  const [fundamentals, filings, regime] = await Promise.all([
    readOrRefreshSecFundamentals(db, canonical, now),
    readOrRefreshSecFilings(db, canonical, now),
    readPriceRegime(db, canonical),
  ])
  const positioning = await readOrRefreshYahooPositioning(db, canonical, {
    includeAdrFinancials: fundamentals.status === 'unavailable',
    now,
  })
  return SymbolDdResearchResponseSchema.parse({
    filings,
    fundamentals,
    positioning,
    regime,
    symbol: canonical,
  })
}

/**
 * Public browser refresh boundary: admits only symbols on the published public watchlist so
 * anonymous visitors cannot force upstream SEC/Yahoo fetches for arbitrary junk tickers.
 */
export async function refreshTrackedSymbolDdResearch(
  env: AppEnv,
  symbol: string,
  now = new Date(),
): Promise<SymbolDdResearchResponse | null> {
  if (!env.DB) throw new Error('SymbolDdResearch:store-unavailable')
  const canonical = EquitySymbolSchema.parse(symbol)
  const universe = await loadStoredPublicMarketUniverse(env)
  if (!universe.symbols.includes(canonical)) return null
  return refreshSymbolDdResearch(env.DB, canonical, { now })
}

/**
 * Private service-binding helper for `spicy-workflow`: returns fresh SEC fundamentals, SEC filings
 * (with activist/dilution risk flags), Yahoo positioning/insiders/estimates, and price regime.
 */
export async function readSymbolResearchForWorkflow(
  env: AppEnv,
  symbol: string,
  now = new Date(),
): Promise<SymbolDdResearchResponse> {
  if (!env.DB) throw new Error('BriefPublisher:store-unavailable')
  return refreshSymbolDdResearch(env.DB, symbol, { now })
}
