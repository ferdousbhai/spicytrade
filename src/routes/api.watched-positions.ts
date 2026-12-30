import { createFileRoute } from '@tanstack/react-router'

import { errorName, toError } from '../domain/failure'
import { RemoveWatchedPositionSchema } from '../domain/watched-position'
import { authenticateRequest, jsonNoStore } from '../server/http'
import { readWatchedPositions, removeWatchedPosition } from '../server/watched-positions'
import { appEnv } from '../server/worker-env'

const unavailable = () => jsonNoStore({ error: 'Watched positions are unavailable right now. Try again in a minute.' }, { status: 503 })

/** Open to every signed-in member, not only Pro: what someone saved stays theirs to see and delete. */
export const Route = createFileRoute('/api/watched-positions')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const authenticated = await authenticateRequest(request, appEnv)
        if ('response' in authenticated) return authenticated.response
        if (!appEnv.DB) return unavailable()
        try {
          return jsonNoStore({ positions: await readWatchedPositions(appEnv.DB, authenticated.identity.id) })
        } catch (error) {
          console.error('WatchedPositionsReadFailed', errorName(toError(error)))
          return unavailable()
        }
      },
      DELETE: async ({ request }) => {
        const authenticated = await authenticateRequest(request, appEnv, true)
        if ('response' in authenticated) return authenticated.response
        if (!appEnv.DB) return unavailable()
        const parsed = RemoveWatchedPositionSchema.safeParse(await request.json().catch(() => null))
        if (!parsed.success) return jsonNoStore({ error: 'Invalid position' }, { status: 400 })
        try {
          // Already gone is what was asked for, so a repeat answers with the list as it stands.
          await removeWatchedPosition(appEnv.DB, authenticated.identity.id, parsed.data.id)
          return jsonNoStore({ positions: await readWatchedPositions(appEnv.DB, authenticated.identity.id) })
        } catch (error) {
          console.error('WatchedPositionRemoveFailed', errorName(toError(error)))
          return unavailable()
        }
      },
    },
  },
})
