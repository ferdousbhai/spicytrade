import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'

/** Owner-only daily brief and catalyst curation surface for the local `spicy-workflow` runner. */
export const Route = createFileRoute('/api/owner/workflow')({
  server: {
    handlers: {
      POST: async ({ request }) => (await import('../server/owner-workflow')).handleOwnerWorkflowRequest(request, appEnv),
    },
  },
})
