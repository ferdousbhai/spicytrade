import { createFileRoute } from '@tanstack/react-router'

import { errorName, toError } from '../domain/failure'
import { jsonNoStore, jsonPublic } from '../server/http'
import { ensureThesesBackfilled, readThesesHub } from '../server/thesis-store'
import { appEnv } from '../server/worker-env'

/**
 * Living DD hub payload: active theses with monitoring timelines, deduplicated trigger-radar
 * setups on watch, and closed/expired track record.
 *
 * Refreshes once per market morning on publish, so a one-minute browser cache / two-minute edge
 * cache keeps `/dd` snappy without holding stale post-publish state.
 */
const THESES_BROWSER_MAX_AGE_SECONDS = 60
const THESES_EDGE_MAX_AGE_SECONDS = 120

export const Route = createFileRoute('/api/public-theses')({
  server: {
    handlers: {
      GET: async () => {
        if (!appEnv.DB) return jsonNoStore({ error: 'Theses are unavailable' }, { status: 503 })
        try {
          await ensureThesesBackfilled(appEnv.DB)
          const hub = await readThesesHub(appEnv.DB)
          return jsonPublic(
            hub,
            {},
            `public, max-age=${THESES_BROWSER_MAX_AGE_SECONDS}, s-maxage=${THESES_EDGE_MAX_AGE_SECONDS}`,
          )
        } catch (error) {
          console.error('PublicThesesUnavailable', errorName(toError(error)))
          return jsonNoStore({ error: 'Theses are temporarily unavailable' }, { status: 503 })
        }
      },
    },
  },
})
