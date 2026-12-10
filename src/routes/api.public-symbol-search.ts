import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'

export const Route = createFileRoute('/api/public-symbol-search')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const [{ edgeCache }, { servePublicSymbolSearch }] = await Promise.all([
          import('../server/public-snapshot-cache'),
          import('../server/public-symbol-search'),
        ])
        return servePublicSymbolSearch(request, appEnv, edgeCache())
      },
    },
  },
})
