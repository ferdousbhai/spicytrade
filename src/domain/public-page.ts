import type { DailyBrief } from './brief'
import { isValidIsoDate } from './calendar-date'
import type { Catalyst } from './catalyst'
import { parseEquitySymbol } from './equity-symbol'
import type { SymbolDdResearchResponse } from './fundamentals'
import type { MarketState, PublicTicker } from './market'
import type { SymbolEvidence } from './symbol-evidence'
import { thesisSlugFromPageAddress, type ThesisWithUpdates, type WatchingSetup } from './thesis'

export { thesisSlugFromPageAddress }

/*
 * The server-rendered public pages: one per symbol on the public snapshot, one per published
 * brief, and the brief archive. They exist so a crawler, a link preview, or a reader without
 * JavaScript gets the text; the live application stays the client-rendered shell. Everything a
 * page carries already crosses the public boundary through the snapshot, catalyst, and brief
 * reads -- these shapes add nothing account-derived and nothing about watchlist provenance.
 */

/** One symbol as the stored public snapshot holds it, with what is already stored about it. */
export type SymbolPageData = {
  /** Upcoming dated events already on the calendar, one row per event, nearest first. */
  catalysts: Catalyst[]
  /** Verified evidence cards already on file for this symbol, newest first. */
  evidence?: SymbolEvidence[]
  marketState: MarketState
  /** Cached SEC EDGAR fundamentals, filings, Yahoo positioning, and multi-horizon price regime. */
  research?: SymbolDdResearchResponse
  /** The store's instant for this symbol's oldest reading, the same bound a snapshot reports. */
  syncedAt: string
  /** Durable theses (active first, then historical) published on this symbol. */
  theses?: ThesisWithUpdates[]
  ticker: PublicTicker
  /** Active trigger-radar watch setup if this symbol is currently on Watch. */
  watching?: WatchingSetup | null
}

/** One durable thesis's permanent server-rendered dossier page (`/dd/$slug`). */
export type ThesisPageData = {
  /** Upcoming dated events for the thesis's underlying symbol. */
  catalysts: Catalyst[]
  /** Verified evidence cards attached to the thesis's underlying symbol. */
  evidence: SymbolEvidence[]
  marketState: MarketState | null
  /** Latest stored SPY quote for computing live excess return against entry SPY price. */
  spyPrice: number | null
  syncedAt: string | null
  thesis: ThesisWithUpdates
  /** Latest stored quote & IV metrics for the underlying if it sits on the public snapshot. */
  ticker: PublicTicker | null
}

/** One published brief with the market dates of its archive neighbours, when it has them. */
export type BriefPageData = {
  brief: DailyBrief
  newerMarketDate: string | null
  olderMarketDate: string | null
  /**
   * Which of the brief's names have a symbol page today. A brief keeps a name the public
   * snapshot has since dropped, and its page would be a 404, so only these are linked.
   */
  symbolsWithPages: string[]
}

/** One line of the archive index: a published market date, the names traded, watched, and reviewed. */
export type BriefArchiveEntry = {
  /** True on pre-DD legacy briefs archived when `/dd` launched fresh. */
  archived?: boolean
  marketDate: string
  /** Each name once, in the brief's order; empty on a brief stored before reviews were sent. */
  reviewed: string[]
  symbols: string[]
  /** Setups on watch; omitted when empty. */
  watching?: string[]
}

/**
 * The symbol a page address names, and whether the address is already its canonical spelling.
 * The repository's one symbol rule decides both: an address that does not parse names no page,
 * and one that parses to a different string (lower case, stray spaces) is the same page under a
 * non-canonical address, which the route redirects rather than serving twice.
 */
export function symbolFromPageAddress(segment: string): { canonical: boolean; symbol: string } | undefined {
  const symbol = parseEquitySymbol(segment)
  if (!symbol) return undefined
  return { canonical: symbol === segment, symbol }
}

/** The market date a brief address names; anything but a real `YYYY-MM-DD` date names no page. */
export function marketDateFromPageAddress(segment: string): string | undefined {
  return isValidIsoDate(segment) ? segment : undefined
}
