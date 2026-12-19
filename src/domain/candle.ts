import { z } from 'zod'

import { IsoDateSchema, isValidIsoDate } from './iso-date'

// dxFeed delivers history as a snapshot transaction rather than a plain run of events.
const DXLINK_TX_PENDING = 0x1
export const DXLINK_REMOVE_EVENT = 0x2
export const DXLINK_SNAPSHOT_BEGIN = 0x4
export const DXLINK_SNAPSHOT_END = 0x8
export const DXLINK_SNAPSHOT_SNIP = 0x10

// A US trading year is about 252 sessions; the margin absorbs a provider that counts holidays
// differently rather than silently dropping the oldest weeks of the year chart.
export const MAX_YEAR_CANDLES = 260

export const CandlePointSchema = z.object({
  time: z.number().int().nonnegative(),
  sequence: z.number().int().nonnegative(),
  close: z.number().finite().nonnegative(),
})

export type CandlePoint = z.infer<typeof CandlePointSchema>

function sameCandle(left: CandlePoint, right: Pick<CandlePoint, 'sequence' | 'time'>): boolean {
  return left.time === right.time && left.sequence === right.sequence
}

export function updateCandleSeries(
  current: readonly CandlePoint[],
  point: CandlePoint,
  remove = false,
  limit = MAX_YEAR_CANDLES,
): CandlePoint[] {
  const next = current.filter((candidate) => !sameCandle(candidate, point))
  if (!remove) next.push(point)
  next.sort((left, right) => left.time - right.time || left.sequence - right.sequence)
  return next.slice(Math.max(0, next.length - limit))
}

/** UTC calendar date (`YYYY-MM-DD`) of a dxFeed daily candle timestamp. */
export function candleUtcDate(timeMs: number): string {
  return new Date(timeMs).toISOString().slice(0, 10)
}

/** Exact date one calendar year before `isoDate`, clamping leap day (Feb 29) to Feb 28. */
export function oneYearBeforeIsoDate(isoDate: string): string {
  const [yearText = '', month = '', day = ''] = IsoDateSchema.parse(isoDate).split('-')
  const priorYear = String(Number(yearText) - 1).padStart(4, '0')
  const candidate = `${priorYear}-${month}-${day}`
  return isValidIsoDate(candidate) ? candidate : `${priorYear}-02-28`
}

/**
 * Trim a daily backfill to settled closes spanning one calendar year ending at `asOfDate`.
 *
 * dxFeed `{=d}` bars carry UTC midnight for their session date and emit today's in-progress
 * bar during regular hours. Requiring `date < asOfDate` when `includeAsOfDate` is false keeps
 * an opening or intraday print from freezing into D1 as a closing price. Slicing from the last
 * session on or before one calendar year ago aligns `year_ago_close` and the 1Y chart with
 * standard 1-year return anchors rather than the backfill's extra slack days.
 */
export function normalizeYearCandles(
  points: readonly CandlePoint[],
  asOfDate: string,
  includeAsOfDate: boolean,
): CandlePoint[] {
  const cutoff = IsoDateSchema.parse(asOfDate)
  const settled = points
    .filter((point) => {
      const date = candleUtcDate(point.time)
      return includeAsOfDate ? date <= cutoff : date < cutoff
    })
    .sort((left, right) => left.time - right.time || left.sequence - right.sequence)
  if (!settled.length) return []
  const anchorDate = oneYearBeforeIsoDate(cutoff)
  let anchorIndex = -1
  for (let index = settled.length - 1; index >= 0; index -= 1) {
    if (candleUtcDate(settled[index]!.time) <= anchorDate) {
      anchorIndex = index
      break
    }
  }
  const anchored = anchorIndex >= 0 ? settled.slice(anchorIndex) : settled
  return anchored.slice(Math.max(0, anchored.length - MAX_YEAR_CANDLES))
}

export type CandleFrame = CandlePoint & { eventFlags: number }

type CandleSnapshotResult =
  /** No snapshot is open, so the point is an ordinary live update the caller owns. */
  | { status: 'live' }
  /** The point joined an open snapshot that has not finished arriving. */
  | { status: 'buffering' }
  /** The snapshot closed; these points replace the series wholesale. */
  | { status: 'complete'; points: CandlePoint[] }

/**
 * A snapshot arrives as BEGIN, a run of points, then END or SNIP, with TX_PENDING marking a
 * batch that is still mid-transaction. Buffering the run and committing it whole is what keeps
 * a half-delivered daily year series out of the store.
 */
export class CandleSnapshotAccumulator {
  private readonly pending = new Map<string, { endSeen: boolean; points: CandlePoint[] }>()

  accept(symbol: string, frame: CandleFrame, limit = MAX_YEAR_CANDLES): CandleSnapshotResult {
    const { eventFlags, ...point } = frame
    if (eventFlags & DXLINK_SNAPSHOT_BEGIN) this.pending.set(symbol, { endSeen: false, points: [] })
    const pending = this.pending.get(symbol)
    if (!pending) return { status: 'live' }
    pending.points = updateCandleSeries(
      pending.points,
      point,
      Boolean(eventFlags & DXLINK_REMOVE_EVENT),
      limit,
    )
    pending.endSeen ||= Boolean(eventFlags & (DXLINK_SNAPSHOT_END | DXLINK_SNAPSHOT_SNIP))
    if (!pending.endSeen || eventFlags & DXLINK_TX_PENDING) return { status: 'buffering' }
    this.pending.delete(symbol)
    return { status: 'complete', points: pending.points }
  }

  forget(symbol: string): void {
    this.pending.delete(symbol)
  }

  clear(): void {
    this.pending.clear()
  }
}
