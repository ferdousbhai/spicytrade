import { isPostCloseMinute } from '../domain/market'
import { type AppEnv } from './env'
import { loadStoredPublicMarketUniverse, publishInternalWatchlistUniverse } from './public-market-universe'

/**
 * What one tick's daily refresh did. The off-hour fire is its own outcome rather than a count of
 * zero, because a refresh that published no symbol is worth noticing, and a skip that
 * logged the same line would hide it every day.
 */
type DailyMarketRefresh =
  | { event: 'DailyMarketRefreshed'; symbolCount: number }
  | { event: 'DailyMarketRefreshSkipped'; reason: 'not-post-close' }

/**
 * Republish the public list, which drops names the catalog has since marked untradable.
 * Returns how many symbols it now holds.
 */
export async function refreshPublishedMarket(env: AppEnv, now: Date): Promise<number> {
  await publishInternalWatchlistUniverse(env, now)
  return (await loadStoredPublicMarketUniverse(env)).symbols.length
}

/** `refreshPublishedMarket`, once per market day. */
export async function refreshDailyMarket(env: AppEnv, now = new Date()): Promise<DailyMarketRefresh> {
  if (!isPostCloseMinute(now)) return { event: 'DailyMarketRefreshSkipped', reason: 'not-post-close' }
  return { event: 'DailyMarketRefreshed', symbolCount: await refreshPublishedMarket(env, now) }
}
