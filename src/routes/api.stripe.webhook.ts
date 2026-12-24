import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'

/**
 * Stripe subscription webhook receiver. Unauthenticated by session cookie on purpose: Stripe
 * delivers server-to-server events authenticated strictly by the `Stripe-Signature` HMAC header.
 */
export const Route = createFileRoute('/api/stripe/webhook')({
  server: {
    handlers: {
      POST: async ({ request }) => (await import('../server/stripe-billing')).handleStripeWebhookRequest(request, appEnv),
    },
  },
})
