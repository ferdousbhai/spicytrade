import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'

/** The CLI collecting an approved Alpaca connection's OAuth token, once, with its agent token and verifier. */
export const Route = createFileRoute('/api/brokers/alpaca/exchange')({
  server: {
    handlers: {
      POST: async ({ request }) => (await import('../server/broker-consents')).exchangeAlpaca(request, appEnv),
    },
  },
})
