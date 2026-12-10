import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'

export const Route = createFileRoute('/sitemap.xml')({
  server: {
    handlers: {
      GET: async () => (await import('../server/sitemap')).sitemapResponse(appEnv),
    },
  },
})
