import { createFileRoute } from '@tanstack/react-router'

import { hasSessionCookie, isOwnerEmail } from '../server/auth-constants'
import { appEnv } from '../server/worker-env'
import { jsonNoStore } from '../server/http'
import { errorName, toError } from '../domain/failure'

export const Route = createFileRoute('/api/viewer')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        if (!hasSessionCookie(request)) return jsonNoStore({ user: null })
        try {
          const { getAuthenticatedIdentity } = await import('../server/auth')
          const identity = await getAuthenticatedIdentity(request, appEnv)
          return jsonNoStore({
            user: identity ? {
              id: identity.id,
              image: identity.image,
              name: identity.name,
              role: isOwnerEmail(identity.email) ? 'owner' : 'member',
            } : null,
          })
        } catch (error) {
          console.error('ViewerAuthUnavailable', errorName(toError(error)))
          return jsonNoStore({ error: 'Authentication is temporarily unavailable' }, { status: 503 })
        }
      },
    },
  },
})
