import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'

import { errorName, toError } from '../domain/failure'
import { EquitySymbolSchema } from '../domain/instrument'
import { jsonNoStore } from '../server/http'
import { refreshTrackedSymbolDdResearch } from '../server/symbol-dd-research'
import { appEnv } from '../server/worker-env'

const RefreshBodySchema = z.strictObject({ symbol: EquitySymbolSchema })

/**
 * Attention-funded fundamental & positioning refresh triggered by a human opening
 * `/options/$symbol` in the browser when one or more DD panels are unfetched or stale.
 *
 * Guarded by `PUBLIC_READ_LIMITER` in `request-limits.ts` and restricted to symbols on the
 * published public watchlist; each D1 source table enforces its own atomic refresh lease so
 * concurrent viewers trigger at most one upstream SEC/Yahoo fetch per TTL window.
 */
export const Route = createFileRoute('/api/public-symbol-dd-refresh')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const parsed = RefreshBodySchema.safeParse(await request.json().catch(() => null))
        if (!parsed.success) return jsonNoStore({ error: 'Name one symbol' }, { status: 400 })
        if (!appEnv.DB) return jsonNoStore({ error: 'Symbol research is unavailable' }, { status: 503 })
        try {
          const research = await refreshTrackedSymbolDdResearch(appEnv, parsed.data.symbol)
          if (!research) return jsonNoStore({ error: 'Symbol is not on the public watchlist' }, { status: 404 })
          return jsonNoStore(research)
        } catch (error) {
          console.error('SymbolDdRefreshUnavailable', errorName(toError(error)))
          return jsonNoStore({ error: 'Symbol research is temporarily unavailable' }, { status: 503 })
        }
      },
    },
  },
})
