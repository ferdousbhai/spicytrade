import { z } from 'zod'

import { PublicTickerSchema } from '../domain/market'
import { type AgentTool } from '../domain/agent-tool'
import { textResult } from './agent-tool-result'
import { type AppEnv } from './env'
import { edgeCache } from './public-snapshot-cache'
import { servePublicSymbolSearch } from './public-symbol-search'
import { SymbolSearchQueryError, SymbolSearchQueryType } from './brokerage-read-contracts'
import { CallerVisibleError } from './caller-visible-error'

/** The shared query schema, advertised so an agent is never offered a query the route would refuse. */
const PublicSearchParameters = z.strictObject({ query: SymbolSearchQueryType })

/**
 * The public search route answered something other than a match or a clean miss. `status` is
 * this Worker's own public search route's answer, never a provider's.
 */
export class PublicSymbolSearchError extends CallerVisibleError {
  constructor(status: number) {
    super(`Symbol search is unavailable (HTTP ${status}).`)
    this.name = 'PublicSymbolSearchError'
  }
}

/** Whatever the public route answers, read at this boundary rather than passed through blind. */
const SearchResultSchema = z.union([
  z.object({ error: z.string() }),
  z.object({ ticker: PublicTickerSchema, watchlisted: z.boolean().optional() }).passthrough(),
])

function requiredOrigin(env: AppEnv): string {
  const origin = env.AUTH_BASE_URL
  if (!origin) throw new CallerVisibleError('PublicSnapshotOriginMissing')
  return origin
}

export function createPublicSymbolSearchTool(env: AppEnv): AgentTool<typeof PublicSearchParameters> {
  return {
    description: 'Read-only ticker or company-name lookup against the market catalog. Informational market data only; not financial advice.',
    execute: async (params) => {
      const { query } = params
      const response = await servePublicSymbolSearch(
        new Request(`${requiredOrigin(env)}/api/public-symbol-search?q=${encodeURIComponent(query)}`),
        env,
        edgeCache(),
        { readOnly: true },
      )
      if (response.status === 400) throw new SymbolSearchQueryError()
      if (!response.ok && response.status !== 404) throw new PublicSymbolSearchError(response.status)
      return textResult(SearchResultSchema.parse(await response.json()))
    },
    name: 'search_symbols',
    parameters: PublicSearchParameters,
  }
}
