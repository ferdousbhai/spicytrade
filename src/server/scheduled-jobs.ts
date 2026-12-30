import { chunked } from '../domain/chunked'
import { errorName, toError } from '../domain/failure'
import { isPostCloseMinute } from '../domain/market'
import { type AppEnv } from './env'
import { loadStoredPublicMarketUniverse, publishInternalWatchlistUniverse } from './public-market-universe'
import { MAX_YAHOO_CANDLES_PER_TICK, refreshYahooDailyCandles } from './yahoo-daily-candles'
import { readOrRefreshYahooPositioning } from './yahoo-positioning'

/** Maximum watchlist symbols whose Yahoo positioning + earnings dates refresh per daily tick. */
const MAX_YAHOO_EARNINGS_PER_TICK = 25
const YAHOO_EARNINGS_CONCURRENCY = 4

/**
 * What one tick's daily refresh did. The off-hour fire is its own outcome rather than a count of
 * zero, because a refresh that published no symbol is worth noticing, and a skip that
 * logged the same line would hide it every day.
 */
type DailyMarketRefresh =
  | { candleCount: number; earningsCount: number; event: 'DailyMarketRefreshed'; symbolCount: number }
  | { event: 'DailyMarketRefreshSkipped'; reason: 'not-post-close' }

async function refreshStaleYahooEarnings(env: AppEnv, symbols: readonly string[], now: Date): Promise<number> {
  const db = env.DB
  if (!db || !symbols.length) return 0
  // Prioritize symbols that have no Yahoo positioning/earnings row yet, then oldest `fetched_at`.
  const { results } = await db.prepare(
    `SELECT symbol, fetched_at FROM yahoo_positioning
      WHERE symbol IN (SELECT value FROM json_each(?))`,
  ).bind(JSON.stringify(symbols)).all<{ fetched_at: string; symbol: string }>()
  const fetchedAt = new Map(results.map((row) => [row.symbol, row.fetched_at]))
  const targets = [...symbols]
    .sort((left, right) => {
      const l = fetchedAt.get(left)
      const r = fetchedAt.get(right)
      if (!l && !r) return left.localeCompare(right)
      if (!l) return -1
      if (!r) return 1
      return l.localeCompare(r)
    })
    .slice(0, MAX_YAHOO_EARNINGS_PER_TICK)
  let refreshed = 0
  for (const group of chunked(targets, YAHOO_EARNINGS_CONCURRENCY)) {
    const outcomes = await Promise.all(group.map(async (symbol) => {
      try {
        const read = await readOrRefreshYahooPositioning(db, symbol, { now })
        return read.status === 'ready' ? 1 : 0
      } catch (cause) {
        console.error('DailyYahooEarningsRefreshFailed', errorName(toError(cause)))
        return 0
      }
    }))
    refreshed += outcomes.reduce<number>((sum, count) => sum + count, 0)
  }
  return refreshed
}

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
    refreshStaleYahooEarnings(env, symbols, now),
  ])
  return { candleCount, earningsCount, symbolCount: symbols.length }
}

/** `refreshPublishedMarket`, once per market day. */
export async function refreshDailyMarket(env: AppEnv, now = new Date()): Promise<DailyMarketRefresh> {
  if (!isPostCloseMinute(now)) return { event: 'DailyMarketRefreshSkipped', reason: 'not-post-close' }
  return { event: 'DailyMarketRefreshed', ...await refreshPublishedMarket(env, now) }
}
