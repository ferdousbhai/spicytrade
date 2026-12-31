import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'

/**
 * Alpaca Connect's redirect URI. Unauthenticated by necessity; records the return for the CLI
 * polling with its verifier (see `alpacaCallback`).
 */
export const Route = createFileRoute('/api/brokers/alpaca/callback')({
  server: {
    handlers: {
      GET: async ({ request }) => (await import('../server/broker-consents')).alpacaCallback(request, appEnv),
    },
  },
})
