import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'

/**
 * tastytrade's redirect URI. Unauthenticated by necessity; it records the return for the CLI
 * that is polling for it (see `tastytradeCallback`).
 */
export const Route = createFileRoute('/api/brokers/tastytrade/callback')({
  server: {
    handlers: {
      GET: async ({ request }) => (await import('../server/broker-consents')).tastytradeCallback(request, appEnv),
    },
  },
})
