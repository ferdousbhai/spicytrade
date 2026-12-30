import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'

export const Route = createFileRoute('/api/stream')({
  server: {
    handlers: {
      GET: async ({ request }) => (await import('../server/tastytrade-web-connection')).serveMemberStream(request, appEnv),
    },
  },
})
