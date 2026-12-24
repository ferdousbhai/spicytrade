import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'

/** Opens a Stripe Billing Portal session for the signed-in member to manage their subscription. */
export const Route = createFileRoute('/api/billing/portal')({
  server: {
    handlers: {
      POST: async ({ request }) => (await import('../server/stripe-billing')).handleBillingPortalRequest(request, appEnv),
    },
  },
})
