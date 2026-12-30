import { SymbolDdResearchResponseSchema, type SymbolDdResearchResponse } from '../domain/fundamentals'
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

/**
 * Strictly read-only D1 snapshot of fundamental, SEC filing, and positioning data
 * for `/options/$symbol` SSR. Never triggers network requests or D1 writes.
 */
export async function readStoredSymbolDdResearch(
  db: D1Database,
  symbol: string,
  options: { now?: Date } = {},
): Promise<SymbolDdResearchResponse> {
  const canonical = EquitySymbolSchema.parse(symbol)
  const now = options.now ?? new Date()
  const [fundamentals, filings, positioning] = await Promise.all([
    readStoredSecFundamentals(db, canonical, now),
    readStoredSecFilings(db, canonical, now),
    readStoredYahooPositioning(db, canonical, now),
  ])
  return SymbolDdResearchResponseSchema.parse({
    filings,
    fundamentals,
    positioning,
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
  const [fundamentals, filings] = await Promise.all([
    readOrRefreshSecFundamentals(db, canonical, now),
    readOrRefreshSecFilings(db, canonical, now),
  ])
  const positioning = await readOrRefreshYahooPositioning(db, canonical, {
    includeAdrFinancials: fundamentals.status === 'unavailable',
    now,
  })
  return SymbolDdResearchResponseSchema.parse({
    filings,
    fundamentals,
    positioning,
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
 * (with activist/dilution risk flags) and Yahoo positioning/insiders/estimates.
 */
export async function readSymbolResearchForWorkflow(
  env: AppEnv,
  symbol: string,
  now = new Date(),
): Promise<SymbolDdResearchResponse> {
  if (!env.DB) throw new Error('BriefPublisher:store-unavailable')
  return refreshSymbolDdResearch(env.DB, symbol, { now })
}
