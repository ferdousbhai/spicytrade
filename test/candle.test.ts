import { describe, expect, it } from 'vitest'

import {
  CandleSnapshotAccumulator,
  MAX_YEAR_CANDLES,
  normalizeYearCandles,
  oneYearBeforeIsoDate,
  updateCandleSeries,
  type CandlePoint,
} from '../src/domain/candle'

const utcDay = (iso: string) => Date.parse(`${iso}T00:00:00.000Z`)

describe('daily candle series', () => {
  it('sorts candles and replaces updates with the same time and sequence', () => {
    const first = { time: 1_000, sequence: 0, close: 100 }
    const second = { time: 2_000, sequence: 0, close: 101 }
    const initial = updateCandleSeries([second], first)

    expect(initial).toEqual([first, second])
    expect(updateCandleSeries(initial, { ...second, close: 102 })).toEqual([
      first,
      { ...second, close: 102 },
    ])
  })

  it('removes corrected candles and bounds series length to MAX_YEAR_CANDLES', () => {
    const points = Array.from({ length: MAX_YEAR_CANDLES + 2 }, (_, index) => ({
      time: index * 86_400_000,
      sequence: 0,
      close: 100 + index,
    }))
    const bounded = points.reduce<CandlePoint[]>((series, point) => updateCandleSeries(series, point), [])

    expect(bounded).toHaveLength(MAX_YEAR_CANDLES)
    expect(bounded[0]?.time).toBe(2 * 86_400_000)
    expect(updateCandleSeries(bounded, bounded[0]!, true)).not.toContainEqual(bounded[0])
  })

  it('commits a snapshot only once the transaction closes', () => {
    const accumulator = new CandleSnapshotAccumulator()
    const open = { time: 1_000, sequence: 0, close: 100, eventFlags: 0x4 }
    const middle = { time: 2_000, sequence: 0, close: 101, eventFlags: 0x1 }
    const end = { time: 3_000, sequence: 0, close: 102, eventFlags: 0x8 }

    expect(accumulator.accept('SPY', open)).toEqual({ status: 'buffering' })
    expect(accumulator.accept('SPY', middle)).toEqual({ status: 'buffering' })
    expect(accumulator.accept('SPY', end)).toEqual({
      status: 'complete',
      points: [
        { time: 1_000, sequence: 0, close: 100 },
        { time: 2_000, sequence: 0, close: 101 },
        { time: 3_000, sequence: 0, close: 102 },
      ],
    })
    // With no snapshot open, the next point is an ordinary live update the caller owns.
    expect(accumulator.accept('SPY', { time: 4_000, sequence: 0, close: 103, eventFlags: 0 }))
      .toEqual({ status: 'live' })
  })

  it('holds a snapshot open while the closing batch is still pending', () => {
    const accumulator = new CandleSnapshotAccumulator()
    accumulator.accept('SPY', { time: 1_000, sequence: 0, close: 100, eventFlags: 0x4 })

    // SNAPSHOT_END arrives, but TX_PENDING says the transaction has more to deliver.
    expect(accumulator.accept('SPY', { time: 2_000, sequence: 0, close: 101, eventFlags: 0x8 | 0x1 }))
      .toEqual({ status: 'buffering' })
    expect(accumulator.accept('SPY', { time: 3_000, sequence: 0, close: 102, eventFlags: 0 }))
      .toMatchObject({ status: 'complete' })
  })

  it('anchors 1Y closes to one calendar year earlier and excludes in-progress bars before close', () => {
    expect(oneYearBeforeIsoDate('2026-12-18')).toBe('2025-12-18')
    expect(oneYearBeforeIsoDate('2028-02-29')).toBe('2027-02-28')

    const backfill: CandlePoint[] = [
      { time: utcDay('2025-12-10'), sequence: 0, close: 183.78 },
      { time: utcDay('2025-12-17'), sequence: 0, close: 170.94 },
      { time: utcDay('2025-12-18'), sequence: 0, close: 174.14 },
      { time: utcDay('2025-12-19'), sequence: 0, close: 180.99 },
      { time: utcDay('2026-12-17'), sequence: 0, close: 137.77 },
      { time: utcDay('2026-12-18'), sequence: 0, close: 141.22 },
    ]

    // Post-close: starts at exact 1Y anchor (2025-12-18, dropping 53-week slack) and keeps settled today.
    expect(normalizeYearCandles(backfill, '2026-12-18', true)).toEqual([
      { time: utcDay('2025-12-18'), sequence: 0, close: 174.14 },
      { time: utcDay('2025-12-19'), sequence: 0, close: 180.99 },
      { time: utcDay('2026-12-17'), sequence: 0, close: 137.77 },
      { time: utcDay('2026-12-18'), sequence: 0, close: 141.22 },
    ])

    // Pre-close: excludes today's live partial bar so an opening print cannot freeze as a close.
    expect(normalizeYearCandles(backfill, '2026-12-18', false)).toEqual([
      { time: utcDay('2025-12-18'), sequence: 0, close: 174.14 },
      { time: utcDay('2025-12-19'), sequence: 0, close: 180.99 },
      { time: utcDay('2026-12-17'), sequence: 0, close: 137.77 },
    ])

    // Weekend 1Y anniversary (2025-12-21 is Sunday): anchors to Friday 2025-12-19.
    expect(normalizeYearCandles(backfill, '2026-12-21', true)[0]).toEqual({
      time: utcDay('2025-12-19'), sequence: 0, close: 180.99,
    })

    // Newer listing (< 1 year old): preserves all settled sessions.
    const recentIpo: CandlePoint[] = [
      { time: utcDay('2026-06-15'), sequence: 0, close: 20 },
      { time: utcDay('2026-12-18'), sequence: 0, close: 30 },
    ]
    expect(normalizeYearCandles(recentIpo, '2026-12-18', true)).toEqual(recentIpo)
  })
})
