import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MAX_WATCHLIST_SYMBOLS } from '../src/domain/watchlist'
import { type AppEnv } from '../src/server/env'
import { MAX_DAILY_CANDLE_SYMBOLS } from '../src/server/market-feed-contracts'
import { publishInternalWatchlistUniverse } from '../src/server/public-market-universe'
import { refreshYearCandles, yearCandleRefreshEvent } from '../src/server/scheduled-jobs'
import { readYearAgoCloses, readYearCandleSeries, replaceYearCandles } from '../src/server/year-candle-store'
import { migrationStore, seededItems, seedWatchlist, type SqliteD1Store } from './sqlite-d1'
import { symbolAt } from './symbols'

let store: SqliteD1Store

beforeEach(async () => {
  store = await migrationStore()
})

afterEach(() => store.close())

/** Fill the watchlist to its own bound, which is five times what one feed read may subscribe. */
async function seededWatchlist(): Promise<void> {
  seedWatchlist(store, seededItems(Array.from({ length: MAX_WATCHLIST_SYMBOLS }, (_, index) => symbolAt(index))))
  await publishInternalWatchlistUniverse({ DB: store.database })
}

describe('year candle refresh', () => {
  // The watchlist grows on its own through visitor search, so it reaches `MAX_WATCHLIST_SYMBOLS`
  // without anyone deciding to grow it. Downstream reads page the full published universe into
  // feed-sized `MAX_DAILY_CANDLE_SYMBOLS` chunks rather than truncating the year store.
  it('pages the full published universe into feed-sized chunks and trims each series to the 1Y anchor', async () => {
    const readDailyCandles = vi.fn(async (symbols: readonly string[]) => ({
      asOf: '2026-09-07T20:30:00.000Z',
      series: symbols.map((symbol) => ({
        symbol,
        closes: [
          // Extra slack week before the 1Y anchor must be trimmed so year_ago_close is 1Y ago, not 53w.
          { time: Date.parse('2025-09-02T00:00:00.000Z'), sequence: 0, close: 90 },
          { time: Date.parse('2025-09-05T00:00:00.000Z'), sequence: 0, close: 95 },
          { time: Date.parse('2026-09-07T00:00:00.000Z'), sequence: 0, close: 100 },
        ],
      })),
      source: 'tastytrade-dxlink' as const,
    }))
    await seededWatchlist()
    const env: AppEnv = {
      DB: store.database,
      MARKET_FEED: {
        getByName: vi.fn(() => ({ fetch: vi.fn(), readDailyCandles, readOptionGreeks: vi.fn() })),
      },
    }

    const refresh = await refreshYearCandles(env, new Date('2026-09-07T20:30:00.000Z'))

    expect(readDailyCandles).toHaveBeenCalledTimes(Math.ceil(MAX_WATCHLIST_SYMBOLS / MAX_DAILY_CANDLE_SYMBOLS))
    for (const [chunk] of readDailyCandles.mock.calls) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_DAILY_CANDLE_SYMBOLS)
    }
    const requested = readDailyCandles.mock.calls.flatMap(([chunk]) => chunk)
    expect(requested).toHaveLength(MAX_WATCHLIST_SYMBOLS)
    expect(refresh).toEqual({ status: 'refreshed', symbolCount: MAX_WATCHLIST_SYMBOLS })
    expect(yearCandleRefreshEvent(refresh)).toEqual({ event: 'YearCandlesRefreshed', symbolCount: MAX_WATCHLIST_SYMBOLS })
    const stored = await readYearCandleSeries(store.database, requested)
    expect(stored.asOf).toBe('2026-09-07')
    expect(stored.series.size).toBe(MAX_WATCHLIST_SYMBOLS)
    expect(stored.series.get(requested.at(-1)!)).toEqual([95, 100])
    await expect(readYearAgoCloses(store.database, [requested[0]!])).resolves.toEqual(new Map([[requested[0]!, 95]]))
  })

  it('counts only the symbols whose series arrived with closes', async () => {
    await seededWatchlist()
    let call = 0
    const readDailyCandles = vi.fn(async (symbols: readonly string[]) => {
      const firstCall = call++ === 0
      return {
        asOf: '2026-09-07T20:30:00.000Z',
        series: symbols.map((symbol, index) => ({
          symbol,
          closes: firstCall && index === 0 ? [] : [{ time: 1_786_000_000_000, sequence: 0, close: 100 }],
        })),
        source: 'tastytrade-dxlink' as const,
      }
    })
    const env: AppEnv = {
      DB: store.database,
      MARKET_FEED: {
        getByName: vi.fn(() => ({ fetch: vi.fn(), readDailyCandles, readOptionGreeks: vi.fn() })),
      },
    }

    const refresh = await refreshYearCandles(env, new Date('2026-09-07T20:30:00.000Z'))

    expect(refresh).toEqual({ status: 'refreshed', symbolCount: MAX_WATCHLIST_SYMBOLS - 1 })
  })

  it('retires the year row of a symbol removed from the published universe while keeping all tracked names', async () => {
    await seededWatchlist()
    const trackedLast = symbolAt(MAX_WATCHLIST_SYMBOLS - 1)
    const removed = 'ZZZZ'
    await replaceYearCandles(
      store.database,
      '2026-09-04',
      [trackedLast, removed],
      new Map([
        [trackedLast, [{ time: 1, sequence: 0, close: 50 }]],
        [removed, [{ time: 1, sequence: 0, close: 75 }]],
      ]),
    )
    const readDailyCandles = vi.fn(async (symbols: readonly string[]) => ({
      asOf: '2026-09-07T20:30:00.000Z',
      series: symbols.map((symbol) => ({ symbol, closes: [{ time: 1_786_000_000_000, sequence: 0, close: 100 }] })),
      source: 'tastytrade-dxlink' as const,
    }))
    const env: AppEnv = {
      DB: store.database,
      MARKET_FEED: {
        getByName: vi.fn(() => ({ fetch: vi.fn(), readDailyCandles, readOptionGreeks: vi.fn() })),
      },
    }

    await refreshYearCandles(env, new Date('2026-09-07T20:30:00.000Z'))

    await expect(readYearAgoCloses(store.database, [trackedLast, removed])).resolves.toEqual(new Map([[trackedLast, 100]]))
  })

  it('skips the off-season UTC fire rather than subscribing twice', async () => {
    const readDailyCandles = vi.fn()
    const env: AppEnv = {
      DB: store.database,
      MARKET_FEED: {
        getByName: vi.fn(() => ({ fetch: vi.fn(), readDailyCandles, readOptionGreeks: vi.fn() })),
      },
    }

    const refresh = await refreshYearCandles(env, new Date('2026-09-16T21:30:00.000Z'))
    expect(readDailyCandles).not.toHaveBeenCalled()
    // A skip logs as a skip, never as a refresh that stored nothing.
    expect(refresh).toEqual({ reason: 'not-post-close', status: 'skipped' })
    expect(yearCandleRefreshEvent(refresh)).toEqual({ event: 'YearCandlesRefreshSkipped', reason: 'not-post-close' })
  })

  it('names a missing binding instead of reporting an empty refresh', async () => {
    const postClose = new Date('2026-09-07T20:30:00.000Z')
    const feed = { getByName: vi.fn(() => ({ fetch: vi.fn(), readDailyCandles: vi.fn(), readOptionGreeks: vi.fn() })) }
    await expect(refreshYearCandles({ MARKET_FEED: feed }, postClose))
      .rejects.toMatchObject({ name: 'BindingMissing', message: 'BindingMissing:DB' })
    await expect(refreshYearCandles({ DB: store.database }, postClose))
      .rejects.toMatchObject({ name: 'BindingMissing', message: 'BindingMissing:MARKET_FEED' })
    // The off-season fire stays a deliberate no-op, binding or not.
    await expect(refreshYearCandles({}, new Date('2026-09-16T21:30:00.000Z')))
      .resolves.toEqual({ reason: 'not-post-close', status: 'skipped' })
  })
})
