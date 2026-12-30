import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'

export const Route = createFileRoute('/api/market-quotes')({
  server: {
    handlers: {
      GET: async ({ request }) => (await import('../server/tastytrade-web-connection')).serveMemberQuotes(request, appEnv),
    },
  },
})
