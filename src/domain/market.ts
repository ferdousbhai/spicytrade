import { z } from 'zod'

import { DailyBriefSchema } from './brief'
import { CatalystSchema, marketDate, snapshotCatalyst } from './catalyst'
import { EquitySymbolSchema } from './instrument'
import { IsoDateSchema } from './iso-date'
import { type JsonValue } from './json-payload'

/** Maximum trading days in a 1-year daily close series (252 trading days plus calendar slack). */
export const MAX_YEAR_CANDLES = 270

const IvTermStructureSchema = z.object({
  backExpiration: IsoDateSchema,
  backIv: z.number().min(0),
  frontExpiration: IsoDateSchema,
  frontIv: z.number().min(0),
})

/**
 * What every reader sees of a symbol: its identity plus Yahoo Finance end-of-day closes, 1Y
 * anchor, 52-week range, and share volume when stored. Live tastytrade quotes and volatility
 * never cross the public wire; they overlay only for a member who connects tastytrade.
 */
export const PublicTickerSchema = z.strictObject({
  assetType: z.enum(['stock', 'etf', 'index']).optional(),
  change: z.number().optional(),
  changePercent: z.number().optional(),
  name: z.string(),
  price: z.number().positive().optional(),
  priceAsOf: IsoDateSchema.optional(),
  priceSource: z.literal('yahoo-eod').optional(),
  symbol: EquitySymbolSchema,
  volume: z.number().nonnegative().optional(),
  yearAgoClose: z.number().positive().optional(),
  yearHigh: z.number().positive().optional(),
  yearLow: z.number().positive().optional(),
})

/**
 * A year of Yahoo Finance daily closes, oldest first. Only the closes travel: the year chart
 * spaces points by index because a daily grid is near-uniform.
 */
export const YearCandlesSchema = z.object({
  /** The oldest stored refresh date among the series carried; absent when nothing is stored. */
  asOf: z.string().optional(),
  series: z.array(z.object({
    closes: z.array(z.number().finite().positive()).max(MAX_YEAR_CANDLES),
    symbol: EquitySymbolSchema,
  })),
})

/**
 * Pair a cached daily-close series with a newer live price so the 1Y chart's right edge agrees
 * with the 1Y % return printed beside it.
 */
export function yearClosesWithLivePrice(
  closes: readonly number[] | undefined,
  asOf: string | undefined,
  price: number | undefined,
  quoteUpdatedAt: string | undefined,
): readonly number[] | undefined {
  if (!closes?.length || price === undefined || !Number.isFinite(price) || price <= 0 || !quoteUpdatedAt) {
    return closes
  }
  const quoteTime = Date.parse(quoteUpdatedAt)
  if (!Number.isFinite(quoteTime)) return closes
  const quoteDay = marketDate(new Date(quoteTime))
  if (!asOf || quoteDay > asOf) return [...closes, price]
  if (quoteDay === asOf) return [...closes.slice(0, -1), price]
  return closes
}

/** One symbol's quote and volatility, read on the login of the member it is shown to. */
export const MarketQuoteSchema = z.strictObject({
  change: z.number(),
  changePercent: z.number(),
  historicalVolatility30Day: z.number().min(0).optional(),
  ivHistoricalVolatility30DayDifference: z.number().optional(),
  ivIndex: z.number().optional(),
  ivIndex5DayChange: z.number().optional(),
  ivPercentile: z.number().optional(),
  ivRank: z.number().optional(),
  ivTermStructure: IvTermStructureSchema.optional(),
  liquidity: z.number().optional(),
  marketCap: z.number().nonnegative().optional(),
  /**
   * The provider's instant for the volatility and liquidity readings, which it computes on its
   * own schedule and can leave hours behind the quote. Absent when the provider named none; the
   * screen says so rather than borrowing the quote's.
   */
  metricsUpdatedAt: z.string().optional(),
  price: z.number(),
  symbol: EquitySymbolSchema,
  /** The provider's instant for the quote. */
  updatedAt: z.string(),
  volume: z.number().nonnegative().optional(),
  yearHigh: z.number().positive().optional(),
  yearLow: z.number().positive().optional(),
})

/** The answer to a connected member's own quote read; never cached or stored anywhere. */
export const MarketQuotesSchema = z.strictObject({ quotes: z.array(MarketQuoteSchema) })

export const MarketStateSchema = z.enum(['open', 'closed', 'pre', 'after', 'unknown'])

export type MarketState = z.infer<typeof MarketStateSchema>

/** The session as a server-written page words it; a page never infers a session of its own. */
export { formatMarketMetric, formatMarketPrice, MARKET_STATE_LABELS } from './display-format'

const NEW_YORK_CLOCK_FORMATTER = new Intl.DateTimeFormat('en-US', {
  hour: '2-digit',
  hourCycle: 'h23',
  minute: '2-digit',
  timeZone: 'America/New_York',
  weekday: 'short',
})

function newYorkClockParts(at: Date) {
  const parts = Object.fromEntries(
    NEW_YORK_CLOCK_FORMATTER.formatToParts(at).map((part) => [part.type, part.value]),
  )
  return {
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    weekday: parts.weekday ?? '',
  }
}

/**
 * Cloudflare cron is UTC and cannot name "16:30 America/New_York", so the Worker fires both
 * DST offsets (20:30 and 21:30 UTC) and this keeps the daily market refresh on the one fire that
 * lands 30 minutes after the 16:00 ET regular close.
 */
export function isPostCloseMinute(at: Date): boolean {
  const { hour, minute, weekday } = newYorkClockParts(at)
  if (weekday === 'Sat' || weekday === 'Sun') return false
  return hour === 16 && minute === 30
}

/** True once the regular 16:00 America/New_York equity session has closed (or on weekends). */
export function isAfterCashClose(at: Date): boolean {
  const { hour, weekday } = newYorkClockParts(at)
  if (weekday === 'Sat' || weekday === 'Sun') return true
  return hour >= 16
}

/** Everything the public app shows about the market: session, tracked symbols, events, and brief. */
export const MarketSnapshotSchema = z.strictObject({
  /** When this copy was read from the store. */
  syncedAt: z.string(),
  marketState: MarketStateSchema,
  // Present when the provider named an opening bell for the current session; a reader waiting
  // through pre-market is counting down to this.
  marketOpensAt: z.string().optional(),
  // Present when the provider named a close that is still ahead, so an open session can count
  // down to the bell rather than inventing 16:00 ET.
  marketClosesAt: z.string().optional(),
  /** The published watchlist, alphabetical; no order or field here says why a name is on it. */
  tickers: z.array(PublicTickerSchema),
  catalysts: z.array(CatalystSchema),
  /** The day's brief, when one has been published; absent is a fact, never an empty brief. */
  brief: DailyBriefSchema.optional(),
})

/**
 * One symbol the loaded watchlist did not carry, resolved on demand. `watchlisted` reports
 * whether the maintained list kept it, which decides if it is still here on the next snapshot.
 */
export const PublicSymbolLookupSchema = z.strictObject({
  catalysts: z.array(CatalystSchema),
  ticker: PublicTickerSchema,
  watchlisted: z.boolean(),
})

export type PublicSymbolLookup = z.infer<typeof PublicSymbolLookupSchema>
export type IvTermStructure = z.infer<typeof IvTermStructureSchema>
export type MarketSnapshot = z.infer<typeof MarketSnapshotSchema>
export type PublicTicker = z.infer<typeof PublicTickerSchema>
export type MarketQuote = z.infer<typeof MarketQuoteSchema>

/** A row with the reader's own live tastytrade quote overlaid on top of its public identity/EOD close. */
export type QuotedTicker = Omit<PublicTicker, 'change' | 'changePercent' | 'price' | 'priceSource' | 'volume' | 'yearHigh' | 'yearLow'> & MarketQuote & { priceSource?: undefined }
/** A row as the screen holds it: either a live tastytrade quote or public Yahoo EOD / identity fields. */
export type Ticker = QuotedTicker | (PublicTicker & { [Field in Exclude<keyof MarketQuote, keyof PublicTicker | 'symbol'>]?: undefined })

export function slimPublicSnapshot(snapshot: MarketSnapshot): JsonValue {
  return { ...snapshot, catalysts: snapshot.catalysts.map(snapshotCatalyst) }
}

export type VolatilityVerdict = 'cheap' | 'fair' | 'rich' | 'unavailable'

export function fiftyTwoWeekPosition(
  ticker: Pick<Ticker, 'price' | 'yearHigh' | 'yearLow'>,
): number | undefined {
  if (ticker.price === undefined || ticker.yearLow === undefined || ticker.yearHigh === undefined || ticker.yearHigh <= ticker.yearLow) {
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
