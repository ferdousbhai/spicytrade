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

type YearCandlesRequest = {
  coveredCount: number
  day: string
  promise: Promise<YearCandlesRead>
  settled: boolean
}

let request: YearCandlesRequest | undefined

const NO_SERIES: ReadonlyMap<string, readonly number[]> = new Map()
const NOT_YET_READ: YearCandlesRead = { failed: false, series: NO_SERIES }

export async function loadYearCandles(day: string, expectedCount: number): Promise<YearCandlesRead> {
  // Reuse the shared promise while it is in-flight for the same market day, or once settled when
  // it already covers `expectedCount`. Waiting for an in-flight request to settle prevents a
  // duplicate fetch on initial mount when the snapshot arrives (`0` -> `140`) mid-request.
  if (request && request.day === day) {
    if (request.settled) {
      if (request.coveredCount >= expectedCount) return request.promise
    } else {
      const active = request
      const settledRead = await active.promise
      if (settledRead.failed || active.coveredCount >= expectedCount) return settledRead
      if (request && request !== active && request.day === day) {
        return loadYearCandles(day, expectedCount)
      }
    }
  }
  let pending: YearCandlesRequest
  const promise = loadPublicJson('/api/public-year-candles', YearCandlesSchema)
    .then((parsed): YearCandlesRead => {
      pending.settled = true
      pending.coveredCount = Math.max(expectedCount, parsed.series.length)
      return {
        asOf: parsed.asOf,
        failed: false,
        loadedDay: day,
        series: new Map(parsed.series.map((entry) => [entry.symbol, entry.closes])),
      }
    })
    .catch((): YearCandlesRead => {
      pending.settled = true
      if (request === pending) request = undefined
      return { failed: true, series: NO_SERIES }
    })
  pending = { coveredCount: expectedCount, day, promise, settled: false }
  request = pending
  return promise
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
