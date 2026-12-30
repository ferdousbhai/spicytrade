import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('loadYearCandles client deduplication', () => {
  it('waits for an in-flight mount request instead of fetching twice when expectedCount jumps from 0 to 140', async () => {
    let resolveFetch!: (response: Response) => void
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve }))
    vi.stubGlobal('fetch', fetchMock)

    const { loadYearCandles } = await import('../src/data/year-candles')

    const initial = loadYearCandles('2026-12-30', 0)
    const afterSnapshot = loadYearCandles('2026-12-30', 3)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    resolveFetch(Response.json({
      asOf: '2026-12-30',
      series: [
        { closes: [100, 110], symbol: 'AAPL' },
        { closes: [200, 220], symbol: 'MSFT' },
        { closes: [150, 190], symbol: 'NVDA' },
      ],
    }))

    const [first, second] = await Promise.all([initial, afterSnapshot])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(first.failed).toBe(false)
    expect(second.failed).toBe(false)
    expect(second.series.size).toBe(3)
    expect(second.asOf).toBe('2026-12-30')
  })

  it('re-fetches once after an in-flight backfill response settles with fewer symbols than expectedCount', async () => {
    let resolveFirst!: (response: Response) => void
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveFirst = resolve }))
      .mockResolvedValueOnce(Response.json({
        asOf: '2026-12-30',
        series: [
          { closes: [100, 110], symbol: 'AAPL' },
          { closes: [200, 220], symbol: 'MSFT' },
        ],
      }))
    vi.stubGlobal('fetch', fetchMock)

    const { loadYearCandles } = await import('../src/data/year-candles')

    const initial = loadYearCandles('2026-12-30', 0)
    const afterSnapshot = loadYearCandles('2026-12-30', 2)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // First response arrives mid-backfill with only 1 of 2 symbols.
    resolveFirst(Response.json({
      asOf: '2026-12-30',
      series: [{ closes: [100, 110], symbol: 'AAPL' }],
    }))

    const [first, second] = await Promise.all([initial, afterSnapshot])
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(first.series.size).toBe(1)
    expect(second.series.size).toBe(2)
  })
})
