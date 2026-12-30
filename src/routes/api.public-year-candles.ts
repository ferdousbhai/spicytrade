import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'
import { servePublicYearCandles } from '../server/yahoo-daily-candles'

/**
 * The Yahoo Finance 1-year daily close series on its own, for the 1Y sparklines and charts.
 * Stored in `yahoo_daily_candles`, separate from any broker login or tastytrade data.
 */
export const Route = createFileRoute('/api/public-year-candles')({
  server: {
    handlers: {
      GET: ({ request }) => servePublicYearCandles(request, appEnv),
    },
  },
})
