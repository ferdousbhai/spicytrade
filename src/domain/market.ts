import { z } from 'zod'

import { DailyBriefSchema } from './brief'
import { CatalystSchema, snapshotCatalyst } from './catalyst'
import { CandlePointSchema, MAX_YEAR_CANDLES } from './candle'
import { EquitySymbolSchema } from './instrument'
import { IsoDateSchema } from './iso-date'
import { type JsonValue } from './json-payload'

// One list, two audiences: `private` is the owner's authoritative D1 internal
// watchlist, `public` its published projection. The kind tags which projection a
// snapshot carries -- the public snapshot contract admits only `public` -- and picks
// the table's heading and label. It gates nothing: the list grows server-side as readers
// search, and removal is an owner-only MCP tool absent from any other caller's tool list.
const WatchlistKindSchema = z.enum(['private', 'public'])

const WatchlistSchema = z.object({
  id: z.string(),
  kind: WatchlistKindSchema,
  name: z.string(),
  symbols: z.array(EquitySymbolSchema),
})

const IvTermStructureSchema = z.object({
  backExpiration: IsoDateSchema,
  backIv: z.number().min(0),
  frontExpiration: IsoDateSchema,
  frontIv: z.number().min(0),
})

export const TickerSchema = z.object({
  symbol: EquitySymbolSchema,
  name: z.string(),
  assetType: z.enum(['stock', 'etf', 'index']).optional(),
  /* tastytrade quotes an annual borrow rate, but it is 0 for all but one easy-to-borrow
     name and repeats what lendability reports, so the ticker carries lendability alone.
     The instrument catalog still stores the provider's rate. */
  lendability: z.string().optional(),
  marketCap: z.number().nonnegative().optional(),
  price: z.number(),
  change: z.number(),
  changePercent: z.number(),
  // REST quotes do not contain candle history. Keep this empty until real DXLink
  // candles arrive instead of drawing a synthetic move from previous close.
  sparkline: z.array(CandlePointSchema),
  // Where this symbol's year began. Enough to sort by return and print the move; the closes
  // themselves are large enough that carrying them here cost every reader a year of history
  // per tab focus, including the ones whose screens never draw the chart.
  yearAgoClose: z.number().positive().optional(),
  ivRank: z.number().optional(),
  ivPercentile: z.number().optional(),
  ivIndex: z.number().optional(),
  ivIndex5DayChange: z.number().optional(),
  historicalVolatility30Day: z.number().min(0).optional(),
  ivHistoricalVolatility30DayDifference: z.number().optional(),
  ivTermStructure: IvTermStructureSchema.optional(),
  liquidity: z.number().optional(),
  volume: z.number().nonnegative().optional(),
  yearHigh: z.number().positive().optional(),
  yearLow: z.number().positive().optional(),
  earningsDate: z.string().nullable(),
  /** The provider's instant for the quote. */
  updatedAt: z.string(),
  /**
   * The provider's instant for the volatility and liquidity readings, which it computes on its
   * own schedule and can leave hours behind the quote. Absent for a row stored before the
   * instant was kept; the screen says so rather than borrowing the quote's.
   */
  metricsUpdatedAt: z.string().optional(),
})

/**
 * Both audiences now carry identical ticker fields: the held-position flag is gone, because
 * reading positions needs the member's own broker credential, which this Worker does not hold.
 * Held context reaches a reader through their own agent instead. The audiences still differ on
 * the watchlist, whose `kind` reveals provenance, so the two snapshot contracts stay distinct.
 */
export const PublicTickerSchema = TickerSchema.partial({ earningsDate: true, sparkline: true }).strict()

/**
 * A year of daily closes, oldest first. Only the closes travel: the year chart spaces points
 * by index because a daily grid is near-uniform, so the instants would be sent and never read.
 */
export const YearCandlesSchema = z.object({
  /** The oldest stored refresh among the series carried; absent when nothing is stored. */
  asOf: z.string().optional(),
  series: z.array(z.object({
    closes: z.array(z.number().finite().positive()).max(MAX_YEAR_CANDLES),
    symbol: EquitySymbolSchema,
  })),
})

export const MarketStateSchema = z.enum(['open', 'closed', 'pre', 'after', 'unknown'])

export type MarketState = z.infer<typeof MarketStateSchema>

/** The session as a server-written page words it; a page never infers a session of its own. */
export { formatMarketMetric, formatMarketPrice, MARKET_STATE_LABELS } from './display-format'

const CASH_OPEN_MINUTE_FORMATTER = new Intl.DateTimeFormat('en-US', {
  hour: '2-digit',
  hourCycle: 'h23',
  minute: '2-digit',
  timeZone: 'America/New_York',
  weekday: 'short',
})

/**
 * Cloudflare cron is UTC and cannot name "09:30 America/New_York", so the Worker fires both
 * DST offsets and this keeps the year-candle read on the fire that is actually the cash open.
 */
export function isCashOpenMinute(at: Date): boolean {
  const parts = Object.fromEntries(
    CASH_OPEN_MINUTE_FORMATTER.formatToParts(at).map((part) => [part.type, part.value]),
  )
  if (parts.weekday === 'Sat' || parts.weekday === 'Sun') return false
  return parts.hour === '09' && parts.minute === '30'
}

export const MarketSnapshotSchema = z.object({
  source: z.literal('tastytrade'),
  syncedAt: z.string(),
  marketState: MarketStateSchema,
  // Present when the provider named an opening bell for the current session; a reader waiting
  // through pre-market is counting down to this.
  marketOpensAt: z.string().optional(),
  // Present when the provider named a close that is still ahead, so an open session can count
  // down to the bell rather than inventing 16:00 ET.
  marketClosesAt: z.string().optional(),
  watchlists: z.array(WatchlistSchema).length(1),
  tickers: z.array(TickerSchema),
  catalysts: z.array(CatalystSchema),
  /** The day's brief, when one has been published; absent is a fact, never an empty brief. */
  brief: DailyBriefSchema.optional(),
})

const PublicWatchlistSchema = WatchlistSchema.extend({ kind: z.literal('public') }).strict()

/**
 * The public snapshot is the owner snapshot with its watchlist and tickers narrowed to their
 * public projections, derived rather than restated so the two cannot drift field by field.
 * Strict: an owner-only field on the public wire is a refusal, not something to strip.
 */
export const PublicMarketSnapshotSchema = MarketSnapshotSchema.extend({
  watchlists: z.array(PublicWatchlistSchema).length(1),
  tickers: z.array(PublicTickerSchema),
}).strict()

/**
 * One symbol the loaded watchlist did not carry, resolved on demand. It arrives with the
 * same rows a snapshot ticker has, so the market table renders it as an ordinary row
 * rather than as a second kind of thing. `watchlisted` reports whether the maintained
 * list kept it, which is what decides if it is still here on the next snapshot.
 */
export const PublicSymbolLookupSchema = z.strictObject({
  catalysts: z.array(CatalystSchema),
  ticker: PublicTickerSchema,
  watchlisted: z.boolean(),
})

export type PublicSymbolLookup = z.infer<typeof PublicSymbolLookupSchema>

export type Watchlist = z.infer<typeof WatchlistSchema>
export type Ticker = z.infer<typeof TickerSchema>
export type IvTermStructure = z.infer<typeof IvTermStructureSchema>
export type MarketSnapshot = z.infer<typeof MarketSnapshotSchema>
export type PublicMarketSnapshot = z.infer<typeof PublicMarketSnapshotSchema>
export type PublicTicker = z.infer<typeof PublicTickerSchema>

export function publicTickerFromTicker(ticker: Ticker): PublicTicker {
  return PublicTickerSchema.parse(ticker)
}

/** REST never fills sparklines (those arrive on the live feed) and most names have no
 *  earnings date. Omitting the empty fields is what a visitor actually downloads. */
type SlimPublicTicker = Omit<PublicTicker, 'earningsDate'> & { earningsDate?: string }

export function slimPublicTicker(ticker: PublicTicker): SlimPublicTicker {
  const { earningsDate, sparkline = [], ...rest } = ticker
  if (sparkline.length && earningsDate) return { ...rest, earningsDate, sparkline }
  if (sparkline.length) return { ...rest, sparkline }
  if (earningsDate) return { ...rest, earningsDate }
  return rest
}

export function slimPublicSnapshot(snapshot: PublicMarketSnapshot): JsonValue {
  return {
    ...snapshot,
    catalysts: snapshot.catalysts.map(snapshotCatalyst),
    tickers: snapshot.tickers.map(slimPublicTicker),
  }
}

/** Convert a validated account-free response into the browser's internal model. */
export function tickerFromPublic(ticker: PublicTicker): Ticker {
  return {
    ...ticker,
    earningsDate: ticker.earningsDate ?? null,
    sparkline: ticker.sparkline ?? [],
  }
}

export function marketSnapshotFromPublic(snapshot: PublicMarketSnapshot): MarketSnapshot {
  return MarketSnapshotSchema.parse({
    ...snapshot,
    tickers: snapshot.tickers.map(tickerFromPublic),
  })
}

/** Highest reported share volume first; missing volume sorts last, then ticker. */
export function mostActiveSymbol(
  tickers: readonly Ticker[],
  watchlistSymbols: readonly string[] = [],
): string | undefined {
  const watchlist = new Set(watchlistSymbols)
  const watchlistTickers = tickers.filter((ticker) => watchlist.has(ticker.symbol))
  const candidates = watchlistTickers.length ? watchlistTickers : tickers
  return [...candidates].sort((left, right) => {
    if (left.volume === undefined || right.volume === undefined) {
      const missingOrder = Number(left.volume === undefined) - Number(right.volume === undefined)
      if (missingOrder) return missingOrder
    } else if (left.volume !== right.volume) {
      return right.volume - left.volume
    }
    return left.symbol.localeCompare(right.symbol)
  })[0]?.symbol
}

export type VolatilityVerdict = 'cheap' | 'fair' | 'rich' | 'unavailable'

export function fiftyTwoWeekPosition(
  ticker: Pick<Ticker, 'price' | 'yearHigh' | 'yearLow'>,
): number | undefined {
  if (ticker.yearLow === undefined || ticker.yearHigh === undefined || ticker.yearHigh <= ticker.yearLow) {
    return undefined
  }
  return Math.min(100, Math.max(0, ((ticker.price - ticker.yearLow) / (ticker.yearHigh - ticker.yearLow)) * 100))
}

/*
 * Verdict thresholds on tastytrade's 0-100 IV rank and IV percentile: the owner's product bands,
 * roughly the bottom and top third of the year's range. The rule is symmetric by the owner's
 * choice -- a label needs both measures to agree, at or under the cheap bounds or at or over the
 * rich ones -- so a split reading is `fair` either way, and every label is backed by both.
 */
const CHEAP_MAX_IV_RANK = 30
const CHEAP_MAX_IV_PERCENTILE = 35
const RICH_MIN_IV_RANK = 70
const RICH_MIN_IV_PERCENTILE = 80

export function volatilityVerdict(ticker: Pick<Ticker, 'ivRank' | 'ivPercentile'>): VolatilityVerdict {
  if (ticker.ivRank === undefined || ticker.ivPercentile === undefined) return 'unavailable'
  if (ticker.ivRank <= CHEAP_MAX_IV_RANK && ticker.ivPercentile <= CHEAP_MAX_IV_PERCENTILE) return 'cheap'
  if (ticker.ivRank >= RICH_MIN_IV_RANK && ticker.ivPercentile >= RICH_MIN_IV_PERCENTILE) return 'rich'
  return 'fair'
}

export { issuerName } from './issuer-name'
