import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'

/** Validates the member's Alpaca OAuth bearer grant and links its account subject without persisting the token. */
export const Route = createFileRoute('/api/brokers/alpaca/token')({
  server: {
    handlers: {
      POST: async ({ request }) => (await import('../server/broker-consents')).alpacaAccessToken(request, appEnv),
    },
  },
})
