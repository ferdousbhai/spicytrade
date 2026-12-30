import { createFileRoute } from '@tanstack/react-router'

import { YearCandlesSchema } from '../domain/market'
import { errorName, toError } from '../domain/failure'
import { jsonNoStore, jsonPublic } from '../server/http'
import { loadStoredPublicMarketUniverse } from '../server/public-market-universe'
import { appEnv } from '../server/worker-env'
import { readYahooYearCandleSeries } from '../server/yahoo-daily-candles'

// Daily closes change once per market day; cache 15 minutes in browsers and 1 hour at the edge.
const YEAR_CANDLES_BROWSER_MAX_AGE_SECONDS = 15 * 60
const YEAR_CANDLES_EDGE_MAX_AGE_SECONDS = 60 * 60

/**
 * The Yahoo Finance 1-year daily close series on its own, for the 1Y sparklines and charts.
 * Stored in `yahoo_daily_candles`, separate from any broker login or tastytrade data.
 */
export const Route = createFileRoute('/api/public-year-candles')({
  server: {
    handlers: {
      GET: async () => {
        if (!appEnv.DB) return jsonNoStore({ error: 'Year history is unavailable' }, { status: 503 })
        try {
          const universe = await loadStoredPublicMarketUniverse(appEnv)
          const { asOf, series } = await readYahooYearCandleSeries(appEnv.DB, universe.symbols)
          return jsonPublic(
            YearCandlesSchema.parse({ asOf, series: [...series].map(([symbol, closes]) => ({ closes, symbol })) }),
            {},
            `public, max-age=${YEAR_CANDLES_BROWSER_MAX_AGE_SECONDS}, s-maxage=${YEAR_CANDLES_EDGE_MAX_AGE_SECONDS}`,
          )
        } catch (error) {
          console.error('YearCandlesUnavailable', errorName(toError(error)))
          return jsonNoStore({ error: 'Year history is temporarily unavailable' }, { status: 503 })
        }
      },
    },
  },
})
