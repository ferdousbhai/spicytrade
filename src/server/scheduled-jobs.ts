import { marketDate } from '../domain/catalyst'
import { normalizeYearCandles, type CandlePoint } from '../domain/candle'
import { chunked } from '../domain/chunked'
import { isAfterCashClose, isYearCandleRefreshMinute } from '../domain/market'
import { type AppEnv } from './env'
import { MARKET_FEED_INSTANCE, MAX_DAILY_CANDLE_SYMBOLS } from './market-feed-contracts'
import { loadStoredPublicMarketUniverse } from './public-market-universe'
import { ConfigurationError } from './secrets'
import { replaceYearCandles } from './year-candle-store'

/**
 * What one tick's year refresh did. The off-hour fire is its own outcome rather than a count of
 * zero, because a refresh that ran and stored nothing -- an empty focus, a feed that answered for
 * no symbol -- is worth noticing, and a skip that logs the same line would hide it every day.
 */
type YearCandleRefresh =
  | { status: 'refreshed'; symbolCount: number }
  | { reason: 'not-post-close'; status: 'skipped' }

/** The tick's log line for a refresh: an event name and a count, never symbols or content. */
export function yearCandleRefreshEvent(refresh: YearCandleRefresh) {
  return refresh.status === 'skipped'
    ? { event: 'YearCandlesRefreshSkipped', reason: refresh.reason }
    : { event: 'YearCandlesRefreshed', symbolCount: refresh.symbolCount }
}

/**
 * Refresh the cached year of settled daily closes. A daily bar settles once a session, so this
 * runs 30 minutes after the 16:00 ET close rather than during trading hours (when dxLink's
 * `{=d}` emits an in-progress bar) and trims every series to the 1-calendar-year anchor.
 */
export async function refreshYearCandles(env: AppEnv, asOf = new Date()): Promise<YearCandleRefresh> {
  // The trigger fires at 20:30 and 21:30 UTC so one of them is 16:30 Eastern in either DST
  // offset. The off-season fire is a no-op rather than a second DXLink subscription.
  if (!isYearCandleRefreshMinute(asOf)) return { reason: 'not-post-close', status: 'skipped' }
  // A missing binding is a misconfiguration, not a refresh of nothing: throw its name so the
  // tick's failure log says which one, rather than logging a count of zero that reads as success.
  if (!env.DB) throw new ConfigurationError('BindingMissing', 'DB')
  if (!env.MARKET_FEED) throw new ConfigurationError('BindingMissing', 'MARKET_FEED')
  const { symbols } = await loadStoredPublicMarketUniverse(env)
  if (!symbols.length) return { status: 'refreshed', symbolCount: 0 }
  const feed = env.MARKET_FEED.getByName(MARKET_FEED_INSTANCE)
  const asOfDay = marketDate(asOf)
  const includeToday = isAfterCashClose(asOf)
  const series = new Map<string, readonly CandlePoint[]>()
  // The published universe grows independently of tastytrade's 100-subscription dxLink Candle
  // limit; page it into feed-sized chunks and merge them before writing the full universe atomically.
  for (const chunk of chunked(symbols, MAX_DAILY_CANDLE_SYMBOLS)) {
    const result = await feed.readDailyCandles(chunk)
    for (const { symbol, closes } of result.series) {
      series.set(symbol, normalizeYearCandles(closes, asOfDay, includeToday))
    }
  }
  await replaceYearCandles(env.DB, asOfDay, symbols, series)
  // The count is what was stored: a series that arrived empty retires its row rather than
  // refreshing it, so it is not a refreshed symbol.
  const symbolCount = [...series.values()].filter((closes) => closes.length > 0).length
  return { status: 'refreshed', symbolCount }
}
