import { useEffect, useState } from 'react'

import { marketDate } from '../domain/catalyst'
import { YearCandlesSchema } from '../domain/market'
import { loadPublicJson } from './public-json'
import { useRetryOnFocus } from './retry-on-focus'

/**
 * The year series is fetched once per market date and only where something draws it. It changes
 * once a market day and is large enough that the market snapshot cannot carry it: a reader
 * refetches that on every tab focus, and most screens never render the chart at all.
 *
 * One shared request, outside React, so several views asking are one answer.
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
        // An old day's failure must not clear a newer day's in-flight request.
        if (request === pending) request = undefined
        return { failed: true, series: NO_SERIES }
      }),
  }
  request = pending
  return pending.promise
}

/**
 * Loads the cached 1Y daily close series once per market date. A failed read is asked again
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

  // A successful read also needs renewal after an overnight tab returns to focus.
  useRetryOnFocus(true, () => {
    if (read.failed || read.loadedDay !== marketDate()) setAttempt((current) => current + 1)
  })

  return read
}
