import { afterEach, describe, expect, it, vi } from 'vitest'

import { persistYahooEarningsCatalyst, readUpcomingCatalystsForSymbol, yahooEarningsCatalyst } from '../src/server/catalysts'
import { type YahooChart, type YahooFinanceClient } from '../src/server/yahoo-finance-client'
import {
  readLatestYahooCloses,
  readYahooDailySummaries,
  readYahooYearCandleSeries,
  refreshYahooDailyCandles,
} from '../src/server/yahoo-daily-candles'
import { migrationStore, type SqliteD1Store } from './sqlite-d1'

let store: SqliteD1Store | undefined

afterEach(() => {
  store?.close()
  store = undefined
})

function stubChartClient(barsBySymbol: Record<string, YahooChart['quotes']>): Pick<YahooFinanceClient, 'chart'> {
  return {
    chart: vi.fn(async (symbol: string) => ({
      meta: { currency: 'USD', exchangeName: 'NMS', longName: symbol, shortName: symbol, symbol },
      quotes: barsBySymbol[symbol] ?? [],
    })),
  }
}

describe('Yahoo daily candles & earnings catalysts', () => {
  it('refreshes, stores, and reads Yahoo EOD close summaries and 1Y series cleanly', async () => {
    store = await migrationStore()
    const now = new Date('2026-12-30T21:30:00.000Z')
    const client = stubChartClient({
      'BRK-B': [
        { close: 400, date: new Date('2026-01-05T21:00:00.000Z'), high: 405, low: 395, open: 398, volume: 1_000_000 },
        { close: 460, date: new Date('2026-12-29T21:00:00.000Z'), high: 470, low: 455, open: 456, volume: 2_100_000 },
        { close: 469.2, date: new Date('2026-12-30T21:00:00.000Z'), high: 472, low: 458, open: 461, volume: 2_450_000 },
      ],
    })

    const count = await refreshYahooDailyCandles({ DB: store.database }, ['BRK/B'], now, client)
    expect(count).toBe(1)
    expect(client.chart).toHaveBeenCalledWith('BRK-B', expect.objectContaining({ interval: '1d' }))

    const summaries = await readYahooDailySummaries(store.database, ['BRK/B'])
    expect(summaries.get('BRK/B')).toEqual({
      asOf: '2026-12-30',
      change: 9.2,
      changePercent: 2,
      close: 469.2,
      prevClose: 460,
      volume: 2_450_000,
      yearAgoClose: 400,
      yearHigh: 472,
      yearLow: 395,
    })

    const series = await readYahooYearCandleSeries(store.database, ['BRK/B'])
    expect(series.asOf).toBe('2026-12-30')
    expect(series.series.get('BRK/B')).toEqual([400, 460, 469.2])

    // Already fresh for 2026-12-30, so readLatestYahooCloses uses D1 without another Yahoo fetch.
    const latest = await readLatestYahooCloses(store.database, ['BRK/B'], now, client)
    expect(latest.get('BRK/B')?.close).toBe(469.2)
    expect(client.chart).toHaveBeenCalledTimes(1)
  })

  it('extracts and persists upcoming Yahoo calendarEvents earnings into catalysts', async () => {
    store = await migrationStore()
    const now = new Date('2026-12-30T12:00:00.000Z')
    const catalyst = yahooEarningsCatalyst('NVDA', {
      calendarEvents: {
        earnings: {
          earningsDate: ['2026-11-18T21:00:00.000Z', '2027-02-24T21:00:00.000Z'],
          isEarningsDateEstimate: false,
        },
      },
    }, now)
    expect(catalyst).toMatchObject({
      confidence: 'confirmed',
      date: '2027-02-24',
      id: 'yahoo:NVDA:earnings',
      kind: 'earnings',
      source: 'Yahoo Finance',
      symbol: 'NVDA',
      title: 'NVDA earnings',
    })

    expect(await persistYahooEarningsCatalyst(store.database, 'NVDA', {
      calendarEvents: {
        earnings: {
          earningsDate: ['2027-02-24T21:00:00.000Z'],
          isEarningsDateEstimate: true,
        },
      },
    }, now)).toBe(true)

    const stored = await readUpcomingCatalystsForSymbol({ DB: store.database }, 'NVDA', now)
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({
      confidence: 'estimated',
      date: '2027-02-24',
      id: 'yahoo:NVDA:earnings',
      kind: 'earnings',
      source: 'Yahoo Finance',
    })
  })
})
