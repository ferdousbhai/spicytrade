import { useEffect, useState } from 'react'

import { marketDate } from '../domain/catalyst'
import { YearCandlesSchema } from '../domain/market'
import { loadPublicJson } from './public-json'
import { useRetryOnFocus } from './retry-on-focus'

/**
 * The Yahoo Finance 1Y daily close series is fetched once per market date and only where
 * something draws it. One shared request outside React so multiple views share one answer.
 */
type YearCandlesRead = {
  asOf?: string
  failed: boolean
  loadedDay?: string
  series: ReadonlyMap<string, readonly number[]>
}

let request: { coveredCount: number; day: string; promise: Promise<YearCandlesRead> } | undefined

const NO_SERIES: ReadonlyMap<string, readonly number[]> = new Map()
const NOT_YET_READ: YearCandlesRead = { failed: false, series: NO_SERIES }

function loadYearCandles(day: string, expectedCount: number): Promise<YearCandlesRead> {
  // Reuse the shared promise unless the market day rolled over or the snapshot now carries more
  // symbols with 1Y history than this copy covered (e.g. while backfill batches complete).
  if (request && request.day === day && request.coveredCount >= expectedCount) return request.promise
  const pending: NonNullable<typeof request> = {
    coveredCount: expectedCount,
    day,
    promise: loadPublicJson('/api/public-year-candles', YearCandlesSchema)
      .then((parsed): YearCandlesRead => {
        pending.coveredCount = Math.max(expectedCount, parsed.series.length)
        return {
          asOf: parsed.asOf,
          failed: false,
          loadedDay: day,
          series: new Map(parsed.series.map((entry) => [entry.symbol, entry.closes])),
        }
      })
      .catch((): YearCandlesRead => {
        if (request === pending) request = undefined
        return { failed: true, series: NO_SERIES }
      }),
  }
  request = pending
  return pending.promise
}

/**
 * Loads the cached Yahoo 1Y daily close series once per market date, refreshing if the snapshot
 * later arrives with more 1Y-backed symbols than the cached copy covered.
 */
export function useYearCandles(expectedCount = 0): YearCandlesRead {
  const [read, setRead] = useState<YearCandlesRead>(NOT_YET_READ)
  const [attempt, setAttempt] = useState(0)
  const day = marketDate()

  useEffect(() => {
    let cancelled = false
    void loadYearCandles(day, expectedCount).then((loaded) => {
      if (!cancelled) setRead(loaded)
    })
    return () => { cancelled = true }
  }, [attempt, day, expectedCount])

  useRetryOnFocus(true, () => {
    if (read.failed || read.loadedDay !== marketDate()) setAttempt((current) => current + 1)
  })

  return read
}
