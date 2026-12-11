import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'

export const Route = createFileRoute('/briefs/feed.xml')({
  server: {
    handlers: {
      GET: async () => (await import('../server/brief-feed')).briefFeedResponse(appEnv),
    },
  },
})
