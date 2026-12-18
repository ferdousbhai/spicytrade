import { createFileRoute } from '@tanstack/react-router'

import { OAuthAppRevokeRequestSchema } from '../domain/oauth-apps'
import { errorName, toError } from '../domain/failure'
import { authenticateRequest, jsonNoStore } from '../server/http'
import { listOAuthApps, revokeOAuthApp } from '../server/oauth-apps'
import { appEnv } from '../server/worker-env'

/**
 * Any signed-in member manages their own connected OAuth 2.1 apps (Gemini, Claude, etc.).
 * Every handler scopes by `identity.id`, so a client id from another member's grant resolves
 * to nothing.
 */
export const Route = createFileRoute('/api/oauth-apps')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const authenticated = await authenticateRequest(request, appEnv)
        if ('response' in authenticated) return authenticated.response
        if (!appEnv.DB) return jsonNoStore({ error: 'Connected apps are unavailable right now.' }, { status: 503 })
        try {
          return jsonNoStore({ apps: await listOAuthApps(appEnv.DB, authenticated.identity.id) })
        } catch (error) {
          console.error('OAuthAppListFailed', errorName(toError(error)))
          return jsonNoStore({ error: 'Connected apps are unavailable right now. Try again in a minute.' }, { status: 503 })
        }
      },
      DELETE: async ({ request }) => {
        const authenticated = await authenticateRequest(request, appEnv, true)
        if ('response' in authenticated) return authenticated.response
        if (!appEnv.DB) return jsonNoStore({ error: 'Connected apps are unavailable right now.' }, { status: 503 })
        const parsed = OAuthAppRevokeRequestSchema.safeParse(await request.json().catch(() => null))
        if (!parsed.success) return jsonNoStore({ error: 'Invalid connected app' }, { status: 400 })
        try {
          const revoked = await revokeOAuthApp(appEnv.DB, authenticated.identity.id, parsed.data.clientId)
          if (!revoked) return jsonNoStore({ error: 'No such connected app' }, { status: 404 })
          return jsonNoStore({ apps: await listOAuthApps(appEnv.DB, authenticated.identity.id) })
        } catch (error) {
          console.error('OAuthAppRevokeFailed', errorName(toError(error)))
          return jsonNoStore({ error: 'Connected apps are unavailable right now. Try again in a minute.' }, { status: 503 })
        }
      },
    },
  },
})
