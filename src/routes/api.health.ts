import { createFileRoute } from '@tanstack/react-router'

import { jsonNoStore } from '../server/http'

export const Route = createFileRoute('/api/health')({
  server: {
    handlers: {
      GET: () => jsonNoStore({ service: 'spice', status: 'ok' }),
    },
  },
})
