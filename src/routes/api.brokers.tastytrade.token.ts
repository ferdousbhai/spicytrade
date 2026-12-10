import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'

/** Mints `spicytrade mcp`'s 15-minute access token from the member's refresh token. */
export const Route = createFileRoute('/api/brokers/tastytrade/token')({
  server: {
    handlers: {
      POST: async ({ request }) => (await import('../server/broker-consents')).tastytradeAccessToken(request, appEnv),
    },
  },
})
