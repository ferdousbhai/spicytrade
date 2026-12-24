import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'

/** Returns the signed-in member's effective SpicyTrade Pro / Free entitlement summary. */
export const Route = createFileRoute('/api/billing/status')({
  server: {
    handlers: {
      GET: async ({ request }) => (await import('../server/stripe-billing')).handleBillingStatusRequest(request, appEnv),
    },
  },
})
