import { upcomingCatalystsForSymbol } from '../domain/catalyst'
import { type BriefArchiveEntry, type BriefPageData, type SymbolPageData, type ThesisPageData } from '../domain/public-page'
import { CallerVisibleError } from './caller-visible-error'
import { listDailyBriefRecords, readAdjacentBriefDates, readDailyBriefOn } from './daily-brief-store'
import { type AppEnv } from './env'
import { readStoredSymbolDdResearch } from './symbol-dd-research'
import { readSymbolEvidence } from './symbol-evidence'
import { brokerApi, loadStoredPublicSymbol, readListedPublicTickers } from './tastytrade'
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
    readStoredSymbolDdResearch(db, stored.ticker.symbol, { now }),
  ])
  return {
    // The store keeps one row per producer; a reader is shown one row per event.
    catalysts: upcomingCatalystsForSymbol(stored.ticker.symbol, stored.catalysts, now),
    evidence,
    readAt: now.toISOString(),
    research,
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
  const [stored, evidence] = await Promise.all([
    loadStoredPublicSymbol(env, thesis.symbol).catch(() => undefined),
    readSymbolEvidence(db, thesis.symbol),
  ])
  const page: ThesisPageData = {
    catalysts: stored ? upcomingCatalystsForSymbol(thesis.symbol, stored.catalysts, now) : [],
    evidence,
    hasSymbolPage: stored !== undefined,
    readAt: now.toISOString(),
    thesis,
  }
  if (stored) page.ticker = stored.ticker
  return page
}

/** Every published thesis slug for `/sitemap.xml`. */
export async function readThesisPageSlugs(env: AppEnv): Promise<string[]> {
  return listThesisSlugs(database(env))
}

/** The brief published for one market date with its archive neighbours, or `null` for none. */
export async function readBriefPage(env: AppEnv, marketDate: string): Promise<BriefPageData | null> {
  const db = database(env)
  const [brief, adjacent] = await Promise.all([
    readDailyBriefOn(db, marketDate),
    readAdjacentBriefDates(db, marketDate),
  ])
  if (!brief) return null
  const mentioned = [
    ...brief.recommendations.map((recommendation) => recommendation.symbol),
    ...(brief.watching ?? []).map((entry) => entry.symbol),
    ...(brief.reviewed ?? []).map((review) => review.symbol),
  ]
  return {
    brief,
    newerMarketDate: adjacent.newer,
    olderMarketDate: adjacent.older,
    symbolsWithPages: mentioned.length
      ? (await readListedPublicTickers(env, mentioned)).map((ticker) => ticker.symbol)
      : [],
  }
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
 * (alphabetical, source-neutral) order. An empty list throws, so the sitemap built from this
 * cannot go out without its symbol pages.
 */
export async function readSymbolPageSymbols(env: AppEnv): Promise<string[]> {
  const stored = await brokerApi().loadStoredPublicMarketSnapshot(env)
  if (!stored.snapshot.tickers.length) throw new CallerVisibleError('PublicPages:snapshot-unavailable')
  return stored.snapshot.tickers.map((ticker) => ticker.symbol)
}
