import { z } from 'zod'

import { DailyBriefSubmissionSchema } from '../domain/brief'
import { errorName, toError } from '../domain/failure'
import { EquitySymbolSchema } from '../domain/instrument'
import { jsonObject, jsonText, type JsonValue } from '../domain/json-payload'
import { publishBrief } from './brief-publish'
import { CallerVisibleError } from './caller-visible-error'
import {
  applyDailyCatalystCuration,
  DailyCatalystCurationSubmissionSchema,
  readCatalystsForCuration,
  selectStaleWatchlistForCuration,
} from './daily-catalyst-curation'
import { type AppEnv } from './env'
import { jsonNoStore } from './http'
import { McpCallerLookupError, resolveMcpCaller } from './mcp'
import { readSymbolResearchForWorkflow } from './symbol-dd-research'
import { readEvidenceForSymbols } from './symbol-evidence'
import { tastyRequest } from './tastytrade'

/*
 * Owner-only workflow ingress (`/api/owner/workflow`), replacing the retired Cloudflare
 * `BriefPublisher` service binding after `spicy-workflow` moved to local execution with `agy`.
 *
 * Security boundary:
 * - Authenticates strictly via a revocable minted `user_mcp_tokens` bearer token belonging to the
 *   owner account (`resolveMcpCaller` + `caller.owner === true`). No cookie auth, no shared static
 *   secret, and browser `Origin` requests are refused outright.
 * - Every model-authored payload (briefs, catalyst additions/retirements) is still treated as
 *   untrusted and re-parsed against this Worker's own schemas and Browser-Rendering citation checks
 *   before anything is written.
 */

const OwnerWorkflowRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('marketSession'),
  }),
  z.strictObject({
    action: z.literal('publish'),
    submission: DailyBriefSubmissionSchema,
  }),
  z.strictObject({
    action: z.literal('readCatalysts'),
    symbols: z.array(EquitySymbolSchema),
  }),
  z.strictObject({
    action: z.literal('selectStaleWatchlist'),
    excludeSymbols: z.array(EquitySymbolSchema).optional(),
    limit: z.number().int().min(1).optional(),
  }),
  z.strictObject({
    action: z.literal('curateCatalysts'),
    submission: DailyCatalystCurationSubmissionSchema,
  }),
  z.strictObject({
    action: z.literal('readSymbolResearch'),
    symbol: EquitySymbolSchema,
  }),
  z.strictObject({
    action: z.literal('readEvidence'),
    symbols: z.array(EquitySymbolSchema),
  }),
])

type OwnerMarketSession = {
  opensAt: string[]
  state: string
}

function parseMarketSessionPayload(payload: JsonValue): OwnerMarketSession {
  const session = jsonObject(jsonObject(payload)?.data ?? payload)
  const state = session ? jsonText(session.state) : undefined
  if (!state) throw new CallerVisibleError('TastytradeMarketSession:missing-state')
  const nextSession = session ? jsonObject(session['next-session']) : undefined
  const opensAt: string[] = []
  for (const value of [session?.['open-at'], nextSession?.['open-at']]) {
    if (value === undefined || value === null) continue
    const instant = Date.parse(jsonText(value) ?? '')
    if (!Number.isFinite(instant)) throw new CallerVisibleError('TastytradeMarketSession:invalid-open-at')
    opensAt.push(new Date(instant).toISOString())
  }
  return { opensAt, state }
}

export async function handleOwnerWorkflowRequest(
  request: Request,
  env: AppEnv,
  now = new Date(),
): Promise<Response> {
  // Reject any browser-originated request outright; this endpoint is strictly for headless local CLI runs.
  if (request.headers.get('Origin') !== null) {
    return jsonNoStore({ error: 'Cross-origin request rejected.' }, { status: 403 })
  }
  if (!env.DB) return jsonNoStore({ error: 'Workflow store is unavailable.' }, { status: 503 })

  let caller
  try {
    caller = await resolveMcpCaller(request, env)
  } catch (error) {
    if (error instanceof McpCallerLookupError) {
      return jsonNoStore({ error: 'Authentication store is unavailable.' }, { status: 503 })
    }
    console.error('OwnerWorkflowAuthFailed', errorName(toError(error)))
    return jsonNoStore({ error: 'Authentication failed.' }, { status: 503 })
  }

  if (!caller) {
    return jsonNoStore({ error: 'Owner authentication required.' }, { status: 401 })
  }
  if (!caller.owner) {
    return jsonNoStore({ error: 'Owner access required.' }, { status: 403 })
  }

  const parsed = OwnerWorkflowRequestSchema.safeParse(await request.json().catch(() => null))
  if (!parsed.success) {
    return jsonNoStore({ error: 'Invalid workflow payload.' }, { status: 400 })
  }

  try {
    const body = parsed.data
    switch (body.action) {
      case 'marketSession': {
        const payload = await tastyRequest(env, '/market-time/equities/sessions/current')
        return jsonNoStore(parseMarketSessionPayload(payload))
      }
      case 'publish': {
        return jsonNoStore(await publishBrief(env, body.submission, now))
      }
      case 'readCatalysts': {
        return jsonNoStore({ catalysts: await readCatalystsForCuration(env, body.symbols, now) })
      }
      case 'selectStaleWatchlist': {
        const { action: _, ...options } = body
        return jsonNoStore({ candidates: await selectStaleWatchlistForCuration(env, options, now) })
      }
      case 'curateCatalysts': {
        return jsonNoStore(await applyDailyCatalystCuration(env, body.submission, now))
      }
      case 'readSymbolResearch': {
        return jsonNoStore(await readSymbolResearchForWorkflow(env, body.symbol, now))
      }
      case 'readEvidence': {
        return jsonNoStore({ evidence: await readEvidenceForSymbols(env.DB, body.symbols) })
      }
    }
  } catch (error) {
    const cause = toError(error)
    console.error('OwnerWorkflowActionFailed', errorName(cause))
    if (error instanceof CallerVisibleError) {
      return jsonNoStore({ error: error.message }, { status: 503 })
    }
    return jsonNoStore({ error: 'Owner workflow request failed.' }, { status: 503 })
  }
}
