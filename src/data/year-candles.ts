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

let request: { day: string; promise: Promise<YearCandlesRead> } | undefined

const NO_SERIES: ReadonlyMap<string, readonly number[]> = new Map()
const NOT_YET_READ: YearCandlesRead = { failed: false, series: NO_SERIES }

function loadYearCandles(day: string): Promise<YearCandlesRead> {
  if (request?.day === day) return request.promise
  const pending = {
    day,
    promise: loadPublicJson('/api/public-year-candles', YearCandlesSchema)
      .then((parsed): YearCandlesRead => ({
        asOf: parsed.asOf,
        failed: false,
        loadedDay: day,
        series: new Map(parsed.series.map((entry) => [entry.symbol, entry.closes])),
      }))
      .catch((): YearCandlesRead => {
        if (request === pending) request = undefined
        return { failed: true, series: NO_SERIES }
      }),
  }
  request = pending
  return pending.promise
}

/**
 * Loads the cached Yahoo 1Y daily close series once per market date. A failed read retries
 * when the window regains focus, and a successful read renews on the next market date.
 */
export function useYearCandles(): YearCandlesRead {
  const [read, setRead] = useState<YearCandlesRead>(NOT_YET_READ)
  const [attempt, setAttempt] = useState(0)
  const day = marketDate()

  useEffect(() => {
    let cancelled = false
    void loadYearCandles(day).then((loaded) => {
      if (!cancelled) setRead(loaded)
    })
    return () => { cancelled = true }
  }, [attempt, day])

  useRetryOnFocus(true, () => {
    if (read.failed || read.loadedDay !== marketDate()) setAttempt((current) => current + 1)
  })

  return read
}
