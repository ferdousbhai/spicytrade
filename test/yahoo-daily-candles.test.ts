import { afterEach, describe, expect, it, vi } from 'vitest'

import { persistYahooEarningsCatalyst, readUpcomingCatalystsForSymbol, yahooEarningsCatalyst } from '../src/server/catalysts'
import { type YahooChart, type YahooFinanceClient } from '../src/server/yahoo-finance-client'
import {
  readLatestYahooCloses,
  readYahooDailySummaries,
  readYahooYearCandleSeries,
  refreshYahooDailyCandles,
  servePublicYearCandles,
} from '../src/server/yahoo-daily-candles'
import { refreshStaleYahooEarnings } from '../src/server/yahoo-positioning'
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

  it('prevents 1-bar delisted stubs and partial-year IPOs from poisoning asOf, 52w range, or 1Y return', async () => {
    store = await migrationStore()
    const now = new Date('2026-12-30T21:30:00.000Z')
    const client = stubChartClient({
      // Partial-year IPO (27 calendar days): keeps high/low & sparkline, omits yearAgoClose.
      ANT: [
        { close: 20, date: new Date('2026-12-03T21:00:00.000Z'), high: 22, low: 19, open: 20, volume: 500_000 },
        { close: 31, date: new Date('2026-12-30T21:00:00.000Z'), high: 33, low: 29, open: 30, volume: 800_000 },
      ],
      // Full-year active ticker (>= 330 days): keeps full 1Y anchor, 52w range, and latest asOf.
      NVDA: [
        { close: 120, date: new Date('2026-01-05T21:00:00.000Z'), high: 125, low: 118, open: 120, volume: 10_000_000 },
        { close: 185, date: new Date('2026-12-29T21:00:00.000Z'), high: 188, low: 182, open: 184, volume: 12_000_000 },
        { close: 190, date: new Date('2026-12-30T21:00:00.000Z'), high: 192, low: 186, open: 187, volume: 14_000_000 },
      ],
      // Delisted 1-bar stub 85 days behind: omits yearAgoClose, yearHigh, yearLow.
      WBD: [
        { close: 30.95, date: new Date('2026-10-05T20:00:00.000Z'), high: 30.99, low: 30.94, open: 0, volume: 40 },
      ],
    })

    expect(await refreshYahooDailyCandles({ DB: store.database }, ['ANT', 'NVDA', 'WBD'], now, client)).toBe(3)
    const summaries = await readYahooDailySummaries(store.database, ['ANT', 'NVDA', 'WBD'])

    expect(summaries.get('WBD')).toEqual({
      asOf: '2026-10-05',
      close: 30.95,
      volume: 40,
    })
    expect(summaries.get('ANT')).toEqual({
      asOf: '2026-12-30',
      change: 11,
      changePercent: 55,
      close: 31,
      prevClose: 20,
      volume: 800_000,
      yearHigh: 33,
      yearLow: 19,
    })
    expect(summaries.get('NVDA')?.yearAgoClose).toBe(120)

    // Top-level asOf takes the newest (max) date across stored rows, never WBD's stale Oct 5.
    const series = await readYahooYearCandleSeries(store.database, ['ANT', 'NVDA', 'WBD'])
    expect(series.asOf).toBe('2026-12-30')
    expect([...series.series.keys()]).toEqual(['ANT', 'NVDA', 'WBD'])
  })

  it('backs off long-stale delisted rows to daily retries so active stale symbols refresh first', async () => {
    store = await migrationStore()
    const day1 = new Date('2026-12-30T21:30:00.000Z')
    const client = stubChartClient({
      NVDA: [
        { close: 120, date: new Date('2026-01-05T21:00:00.000Z'), high: 125, low: 118, open: 120, volume: 10_000_000 },
        { close: 185, date: new Date('2026-12-29T21:00:00.000Z'), high: 188, low: 182, open: 184, volume: 12_000_000 },
      ],
      WBD: [
        { close: 30.95, date: new Date('2026-10-05T20:00:00.000Z'), high: 30.99, low: 30.94, open: 0, volume: 40 },
      ],
    })

    // Initial seed: both are missing so both refresh.
    expect(await refreshYahooDailyCandles({ DB: store.database }, ['WBD', 'NVDA'], day1, client)).toBe(2)
    expect(client.chart).toHaveBeenCalledTimes(2)

    // 1 minute later (still same day): WBD is >14d behind targetDate AND updated <24h ago -> skipped.
    // Only NVDA (1 day behind) uses the 1-symbol refresh slot.
    const laterSameDay = new Date('2026-12-30T21:31:00.000Z')
    expect(await refreshYahooDailyCandles(
      { DB: store.database }, ['WBD', 'NVDA'], laterSameDay, client, { maxSymbols: 1 },
    )).toBe(1)
    expect(client.chart).toHaveBeenCalledTimes(3)
    expect(vi.mocked(client.chart).mock.lastCall?.[0]).toBe('NVDA')

    // >24h later: WBD becomes eligible again, but active stale NVDA still sorts ahead of it.
    const nextDay = new Date('2026-12-31T21:35:00.000Z')
    expect(await refreshYahooDailyCandles(
      { DB: store.database }, ['WBD', 'NVDA'], nextDay, client, { maxSymbols: 1 },
    )).toBe(1)
    expect(vi.mocked(client.chart).mock.lastCall?.[0]).toBe('NVDA')

    // With room for both, WBD gets its once-daily retry.
    expect(await refreshYahooDailyCandles(
      { DB: store.database }, ['WBD', 'NVDA'], nextDay, client, { maxSymbols: 2 },
    )).toBe(2)
  })

  it('serves /api/public-year-candles with weak ETag and 304 Not Modified preserving Cache-Control', async () => {
    store = await migrationStore()
    const now = new Date('2026-12-30T21:30:00.000Z')
    store.sqlite.prepare(
      `INSERT INTO public_market_universe (id, payload_json, updated_at) VALUES ('primary', ?, ?)`,
    ).run(JSON.stringify({ symbols: ['NVDA', 'WBD'] }), now.toISOString())
    const client = stubChartClient({
      NVDA: [
        { close: 120, date: new Date('2026-01-05T21:00:00.000Z'), high: 125, low: 118, open: 120, volume: 10_000_000 },
        { close: 190, date: new Date('2026-12-30T21:00:00.000Z'), high: 192, low: 186, open: 187, volume: 14_000_000 },
      ],
      WBD: [
        { close: 30.95, date: new Date('2026-10-05T20:00:00.000Z'), high: 30.99, low: 30.94, open: 0, volume: 40 },
      ],
    })
    await refreshYahooDailyCandles({ DB: store.database }, ['NVDA', 'WBD'], now, client)

    const first = await servePublicYearCandles(new Request('https://spicy.trade/api/public-year-candles'), { DB: store.database })
    expect(first.status).toBe(200)
    const etag = first.headers.get('ETag')
    expect(etag).toMatch(/^W\/"[a-z0-9]+"$/)
    expect(first.headers.get('Cache-Control')).toBe('public, max-age=900, s-maxage=3600')
    await expect(first.json()).resolves.toMatchObject({ asOf: '2026-12-30' })

    const notModified = await servePublicYearCandles(
      new Request('https://spicy.trade/api/public-year-candles', { headers: { 'If-None-Match': etag! } }),
      { DB: store.database },
    )
    expect(notModified.status).toBe(304)
    expect(await notModified.text()).toBe('')
    expect(notModified.headers.get('ETag')).toBe(etag)
    expect(notModified.headers.get('Cache-Control')).toBe('public, max-age=900, s-maxage=3600')

    const mismatch = await servePublicYearCandles(
      new Request('https://spicy.trade/api/public-year-candles', { headers: { 'If-None-Match': 'W/"stale"' } }),
      { DB: store.database },
    )
    expect(mismatch.status).toBe(200)
  })

  it('catches up missing Yahoo earnings catalysts in bounded batches and skips already-fresh rows', async () => {
    store = await migrationStore()
    const now = new Date('2026-12-30T15:00:00.000Z')
    const client = {
      fundamentalsTimeSeries: vi.fn(async () => []),
      quoteSummary: vi.fn(async (sym: string) => ({
        calendarEvents: {
          earnings: {
            earningsDate: ['2027-02-10T21:00:00.000Z'],
            isEarningsDateEstimate: true,
          },
        },
        defaultKeyStatistics: { enterpriseValue: sym === 'AAPL' ? 3_000_000_000_000 : 1_000_000_000_000 },
      })),
    }

    // Batch 1 refreshes 2 of 3 missing symbols.
    expect(await refreshStaleYahooEarnings(store.database, ['AAPL', 'MSFT', 'NVDA'], now, { client, maxSymbols: 2 })).toBe(2)
    expect(client.quoteSummary).toHaveBeenCalledTimes(2)
    expect(await readUpcomingCatalystsForSymbol({ DB: store.database }, 'AAPL', now)).toHaveLength(1)

    // Batch 2 refreshes only the remaining missing symbol (skips already-fresh AAPL and MSFT).
    expect(await refreshStaleYahooEarnings(store.database, ['AAPL', 'MSFT', 'NVDA'], now, { client, maxSymbols: 2 })).toBe(1)
    expect(client.quoteSummary).toHaveBeenCalledTimes(3)

    // Batch 3 makes zero Yahoo calls because all 3 rows are fresh within TTL.
    expect(await refreshStaleYahooEarnings(store.database, ['AAPL', 'MSFT', 'NVDA'], now, { client, maxSymbols: 2 })).toBe(0)
    expect(client.quoteSummary).toHaveBeenCalledTimes(3)
  })
})
