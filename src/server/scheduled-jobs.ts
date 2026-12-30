import { isPostCloseMinute } from '../domain/market'
import { type AppEnv } from './env'
import { loadStoredPublicMarketUniverse, publishInternalWatchlistUniverse } from './public-market-universe'
import { MAX_YAHOO_CANDLES_PER_TICK, refreshYahooDailyCandles } from './yahoo-daily-candles'
import { MAX_YAHOO_EARNINGS_PER_TICK, refreshStaleYahooEarnings } from './yahoo-positioning'

/**
 * What one tick's daily refresh did. The off-hour fire is its own outcome rather than a count of
 * zero, because a refresh that published no symbol is worth noticing, and a skip that
 * logged the same line would hide it every day.
 */
type DailyMarketRefresh =
  | { candleCount: number; earningsCount: number; event: 'DailyMarketRefreshed'; symbolCount: number }
  | { event: 'DailyMarketRefreshSkipped'; reason: 'not-post-close' }

/**
 * Republish the public list, refresh Yahoo end-of-day closes/1Y candles, and rotate Yahoo
 * positioning + earnings dates for the published universe.
 */
export async function refreshPublishedMarket(env: AppEnv, now: Date): Promise<{
  candleCount: number
  earningsCount: number
  symbolCount: number
}> {
  await publishInternalWatchlistUniverse(env, now)
  const { symbols } = await loadStoredPublicMarketUniverse(env)
  const [candleCount, earningsCount] = await Promise.all([
    refreshYahooDailyCandles(env, symbols, now, undefined, {
      maxSymbols: MAX_YAHOO_CANDLES_PER_TICK,
      pruneUniverse: true,
    }),
    refreshStaleYahooEarnings(env.DB, symbols, now, { maxSymbols: MAX_YAHOO_EARNINGS_PER_TICK }),
  ])
  return { candleCount, earningsCount, symbolCount: symbols.length }
}

/** `refreshPublishedMarket`, once per market day. */
export async function refreshDailyMarket(env: AppEnv, now = new Date()): Promise<DailyMarketRefresh> {
  if (!isPostCloseMinute(now)) return { event: 'DailyMarketRefreshSkipped', reason: 'not-post-close' }
  return { event: 'DailyMarketRefreshed', ...await refreshPublishedMarket(env, now) }
}
