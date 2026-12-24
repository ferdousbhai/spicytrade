import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'

/** Starts a SpicyTrade Pro Stripe Checkout Session for the signed-in member. */
export const Route = createFileRoute('/api/billing/checkout')({
  server: {
    handlers: {
      POST: async ({ request }) => (await import('../server/stripe-billing')).handleBillingCheckoutRequest(request, appEnv),
    },
  },
})
