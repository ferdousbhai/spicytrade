import { createFileRoute } from '@tanstack/react-router'

import { appEnv } from '../server/worker-env'

/**
 * The CLI polling for its agent token until the member approves. Unauthenticated by necessity
 * (the CLI has no credential yet) and bound instead by the verifier (see `exchangeAgentLogin`).
 */
export const Route = createFileRoute('/api/agent-logins/exchange')({
  server: {
    handlers: {
      POST: async ({ request }) => (await import('../server/agent-logins')).exchangeAgentLogin(request, appEnv),
    },
  },
})
