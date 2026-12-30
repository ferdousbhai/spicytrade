import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'

/** Connects and disconnects the member's read-only tastytrade login for this browser. */
export const Route = createFileRoute('/api/brokers/tastytrade/web')({
  server: {
    handlers: {
      DELETE: async ({ request }) => (await import('../server/tastytrade-web-connection')).endWebConnection(request, appEnv),
      POST: async ({ request }) => (await import('../server/tastytrade-web-connection')).startWebConnection(request, appEnv),
    },
  },
})
