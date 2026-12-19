import { upcomingCatalystsForSymbol } from '../domain/catalyst'
import { type BriefArchiveEntry, type BriefPageData, type SymbolPageData, type ThesisPageData } from '../domain/public-page'
import { CallerVisibleError } from './caller-visible-error'
import { listDailyBriefRecords, readAdjacentBriefDates, readDailyBriefOn } from './daily-brief-store'
import { type AppEnv } from './env'
import { loadStoredPublicMarketUniverse } from './public-market-universe'
import { readStoredSymbolDdResearch } from './symbol-dd-research'
import { readSymbolEvidence } from './symbol-evidence'
import { brokerApi, loadStoredPublicSymbol } from './tastytrade'
import { readStoredQuotedSymbols } from './tastytrade-market-store'
import { listThesisSlugs, readThesesForSymbol, readThesisBySlug } from './thesis-store'

/*
 * What the server-rendered public pages read. Every function here is a read over rows already
 * stored: no provider request, no catalyst search, no watchlist admission, no attention receipt,
 * no refresh lease. Crawlers request every one of these pages, and reader attention -- not a
 * crawl -- is what buys a search, so nothing reachable from here may write or spend.
 *
 * Absence (`null`) is a page that does not exist and is answered 404 by its route; a store that
 * cannot be read throws, so an outage is never served as a missing page.
 */

function database(env: AppEnv): D1Database {
  if (!env.DB) throw new CallerVisibleError('PublicPages:store-unavailable')
  return env.DB
}

/** One symbol on the public snapshot, or `null` for a symbol that snapshot does not show. */
export async function readSymbolPage(env: AppEnv, symbol: string, now = new Date()): Promise<SymbolPageData | null> {
  const db = database(env)
  const stored = await loadStoredPublicSymbol(env, symbol)
  if (!stored) return null
  const [dd, evidence, research] = await Promise.all([
    readThesesForSymbol(db, stored.ticker.symbol),
    readSymbolEvidence(db, stored.ticker.symbol),
    readStoredSymbolDdResearch(db, stored.ticker.symbol, {
      livePrice: stored.ticker.price,
      now,
      yearHigh: stored.ticker.yearHigh,
    }),
  ])
  return {
    // The store keeps one row per producer; a reader is shown one row per event.
    catalysts: upcomingCatalystsForSymbol(stored.ticker.symbol, stored.catalysts, now),
    evidence,
    marketState: stored.marketState,
    research,
    syncedAt: stored.syncedAt,
    theses: dd.theses,
    ticker: stored.ticker,
    watching: dd.watching,
  }
}

/** One durable thesis's permanent server-rendered dossier, or `null` when no such slug exists. */
export async function readThesisPage(env: AppEnv, slug: string, now = new Date()): Promise<ThesisPageData | null> {
  const db = database(env)
  const thesis = await readThesisBySlug(db, slug)
  if (!thesis) return null
  const [stored, spyStored, evidence] = await Promise.all([
    loadStoredPublicSymbol(env, thesis.symbol).catch(() => null),
    loadStoredPublicSymbol(env, 'SPY').catch(() => null),
    readSymbolEvidence(db, thesis.symbol),
  ])
  return {
    catalysts: stored ? upcomingCatalystsForSymbol(thesis.symbol, stored.catalysts, now) : [],
    evidence,
    marketState: stored?.marketState ?? null,
    spyPrice: spyStored?.ticker.price ?? null,
    syncedAt: stored?.syncedAt ?? null,
    thesis,
    ticker: stored?.ticker ?? null,
  }
}

/** Every published thesis slug for `/sitemap.xml`. */
export async function readThesisPageSlugs(env: AppEnv): Promise<string[]> {
  return listThesisSlugs(database(env))
}

/** The brief published for one market date with its archive neighbours, or `null` for none. */
export async function readBriefPage(env: AppEnv, marketDate: string): Promise<BriefPageData | null> {
  const db = database(env)
  const [brief, adjacent, universe] = await Promise.all([
    readDailyBriefOn(db, marketDate),
    readAdjacentBriefDates(db, marketDate),
    loadStoredPublicMarketUniverse(env).catch((error) => ({ error })),
  ])
  if (!brief) return null
  const mentioned = [
    ...brief.recommendations.map((recommendation) => recommendation.symbol),
    ...(brief.watching ?? []).map((entry) => entry.symbol),
    ...(brief.reviewed ?? []).map((review) => review.symbol),
  ]
  if (!mentioned.length) {
    return {
      brief,
      newerMarketDate: adjacent.newer,
      olderMarketDate: adjacent.older,
      symbolsWithPages: [],
    }
  }
  if ('error' in universe) throw universe.error
  return {
    brief,
    newerMarketDate: adjacent.newer,
    olderMarketDate: adjacent.older,
    symbolsWithPages: await symbolsWithPages(env, universe.symbols, mentioned),
  }
}

/**
 * Which of these symbols the stored public snapshot shows (listed in the published universe
 * and holding a stored quote, the same two conditions `loadStoredPublicSymbol` answers a page on).
 */
async function symbolsWithPages(
  env: AppEnv,
  universeSymbols: readonly string[],
  symbols: readonly string[],
): Promise<string[]> {
  const universe = new Set(universeSymbols)
  const listed = [...new Set(symbols)].filter((symbol) => universe.has(symbol))
  if (!listed.length) return []
  const quoted = await readStoredQuotedSymbols(env, listed)
  return listed.filter((symbol) => quoted.has(symbol))
}

/** Every published brief's market date, traded names, watched names, and reviewed names, newest first. */
export async function readBriefArchive(env: AppEnv): Promise<BriefArchiveEntry[]> {
  return (await listDailyBriefRecords(database(env))).map(({ archived, brief }) => {
    const watching = [...new Set((brief.watching ?? []).map((entry) => entry.symbol))]
    const entry: BriefArchiveEntry = {
      marketDate: brief.marketDate,
      reviewed: [...new Set((brief.reviewed ?? []).map((review) => review.symbol))],
      symbols: brief.recommendations.map((recommendation) => recommendation.symbol),
    }
    if (archived) entry.archived = true
    if (watching.length) entry.watching = watching
    return entry
  })
}

/**
 * The symbols that have a page: exactly the tickers of the stored public snapshot, in its own
 * (alphabetical, source-neutral) order. A cold store throws rather than answering with an empty
 * list, so the sitemap built from this cannot go out without its symbol pages.
 */
export async function readSymbolPageSymbols(env: AppEnv): Promise<string[]> {
  const stored = await brokerApi().loadStoredPublicMarketSnapshot(env)
  if (!stored) throw new CallerVisibleError('PublicPages:snapshot-unavailable')
  return stored.snapshot.tickers.map((ticker) => ticker.symbol)
}
