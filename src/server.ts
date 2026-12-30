import handler from '@tanstack/react-start/server-entry'

import { TASTYTRADE_OAUTH_ISSUER_PATH } from './server/auth-constants'
import { type AppEnv } from './server/env'
import { finalizeDocumentResponse } from './server/http'
import { createNonce } from './server/security-headers'
import { mcpEndpointRedirect } from './server/mcp-endpoint-redirect'
import {
  MCP_SERVER_CARD_PATH,
  OPENAI_APPS_CHALLENGE_PATH,
  mcpServerCardResponse,
  openaiAppsChallengeResponse,
} from './server/mcp-server-card'
import { limitRequest } from './server/request-limits'
import { injectWatchSummary, isWatchDocument, readPublicSnapshotForDocument } from './server/watch-summary'
import { POSITION_CHECK_CRON } from './domain/schedule'
import { MCP_MEMBER_PATH, MCP_PATH, MCP_TASTYTRADE_PATH } from './domain/site'
import { errorName, toError } from './domain/failure'

/*
 * Heavy sub-surfaces (auth, MCP, snapshot cache, scheduled jobs) are loaded when a request needs
 * them rather than when the isolate starts. Each pulls a large dependency graph (better-auth,
 * kysely, MCP server, broker client, research pipeline) that an ordinary public request never
 * runs, and a cold isolate pays for every module it evaluates before it can answer anyone.
 */
const authSurface = () => import('./server/auth')
const mcpSurface = () => import('./server/mcp')
const tastytradeOAuthSurface = () => import('./server/tastytrade-oauth-bridge')
// Only a `/watch` document reads the snapshot on the server, through the broker client.
const publicSnapshotCache = () => import('./server/public-snapshot-cache')

export { BriefPublisher } from './server/brief-publisher'
export { BrokerGate } from './server/broker-gate'
export { MarketFeed } from './server/market-feed'

export default {
  async fetch(request: Request, env: AppEnv, ctx: ExecutionContext) {
    const url = new URL(request.url)
    const limited = await limitRequest(request, env)
    if (limited) return limited
    // Discovery documents at the origin: MCP server card, OpenAI Apps challenge, and OAuth metadata.
    if (url.pathname === MCP_SERVER_CARD_PATH) return mcpServerCardResponse(request)
    if (url.pathname === OPENAI_APPS_CHALLENGE_PATH) {
      return openaiAppsChallengeResponse(request, env.OPENAI_APPS_CHALLENGE)
    }
    if (url.pathname.startsWith('/.well-known/') || url.pathname.startsWith(`${TASTYTRADE_OAUTH_ISSUER_PATH}/.well-known/`)) {
      const discovery = await (await authSurface()).handleWellKnownDiscovery(request, env)
      if (discovery) return discovery
    }
    // Stateless 1-click OAuth 2.1 bridge for `/mcp/tastytrade` (`/oauth/tastytrade/{register,authorize,token,revoke}`).
    if (url.pathname.startsWith(`${TASTYTRADE_OAUTH_ISSUER_PATH}/`)) {
      const oauth = await (await tastytradeOAuthSurface()).handleTastytradeOAuthRequest(request, env)
      if (oauth) return oauth
    }
    // The tool surface for the agent each caller runs on their own machine or a remote MCP
    // connector -- `/mcp` admits anonymous public reads, `/mcp/member` challenges with 401 for
    // spicytrade OAuth, and `/mcp/tastytrade` challenges with 401 for 1-click tastytrade OAuth.
    if (url.pathname === MCP_PATH || url.pathname === MCP_MEMBER_PATH || url.pathname === MCP_TASTYTRADE_PATH) {
      return (await mcpSurface()).handleMcpRequest(request, env, ctx)
    }
    // An agent aimed at the site rather than at `/mcp` would otherwise be handed the web app's
    // HTML with a 200 and fail inside its JSON parser, saying nothing useful to anyone. The
    // probe is its own zod-only module, so an ordinary JSON POST never loads the MCP graph; the
    // redirect it answers with needs nothing from that graph either.
    const misdirected = await mcpEndpointRedirect(request)
    if (misdirected) return misdirected
    // One nonce per request: the router stamps it on every script it writes (`router.tsx`), and
    // the document's policy names it, so nothing else inline can run.
    const nonce = createNonce()
    // `/watch` is client-rendered; the server writes a plain reading of the public snapshot into
    // the shell's placeholder so a crawler, a link preview, or a reader without JavaScript sees
    // the market rather than an empty page. Read alongside the render, never ahead of it.
    if (request.method === 'GET' && isWatchDocument(url.pathname)) {
      const [document, snapshot] = await Promise.all([
        handler.fetch(request, { context: { nonce } }),
        readPublicSnapshotForDocument(request, async (snapshotRequest) => {
          const { edgeCache, servePublicSnapshot } = await publicSnapshotCache()
          const read = servePublicSnapshot(snapshotRequest, env, edgeCache(), (work) => ctx.waitUntil(work))
          // The document latency budget can expire before a cold-store read finishes. Keep that
          // read alive so its refresh claim can land a snapshot for the next reader.
          ctx.waitUntil(read)
          return read
        }),
      ])
      return finalizeDocumentResponse(request, injectWatchSummary(document, snapshot), nonce)
    }
    return finalizeDocumentResponse(request, await handler.fetch(request, { context: { nonce } }), nonce)
  },
  scheduled(controller: ScheduledController, env: AppEnv, context: ExecutionContext) {
    const scheduledAt = new Date(controller.scheduledTime)
    if (controller.cron === POSITION_CHECK_CRON) {
      context.waitUntil(import('./server/position-monitor')
        .then(({ monitorPositions }) => monitorPositions(env, scheduledAt))
        .then((result) => console.info(JSON.stringify({ event: 'PositionsChecked', ...result })))
        .catch((cause: unknown) => console.error('PositionCheckFailed', errorName(toError(cause)))))
      return
    }
    // A failed refresh leaves the previous list and dates in place rather than failing the tick.
    context.waitUntil(import('./server/scheduled-jobs')
      .then(({ refreshDailyMarket }) => refreshDailyMarket(env, scheduledAt))
      .then((event) => console.info(JSON.stringify(event)))
      .catch((cause: unknown) => console.error(
        'DailyMarketRefreshFailed',
        errorName(toError(cause)),
      )))
    // Each sweep below logs how many rows it dropped, or the error name it failed with.
    const sweep = (work: Promise<number>, event: string, countKey: string, failure: string) => {
      context.waitUntil(work
        .then((count) => console.info(JSON.stringify({ event, [countKey]: count })))
        .catch((cause: unknown) => console.error(failure, errorName(toError(cause)))))
    }
    // Anonymous symbol search claims a lease keyed by the reader's own query text, so each
    // distinct search leaves a row behind and nothing else ever removes one. A lapsed lease
    // guards nothing, so the tick drops the expired per-symbol rows.
    sweep(
      import('./server/tastytrade-market-store').then(({ sweepExpiredSymbolRefreshLeases }) => sweepExpiredSymbolRefreshLeases(env, scheduledAt)),
      'SymbolRefreshLeasesSwept', 'leaseCount', 'SymbolRefreshLeaseSweepFailed',
    )
    // Every distinct valid-pattern ticker a reader searches leaves an unresolved catalog
    // placeholder; one whose retry interval has lapsed already reads as missing, so the tick
    // deletes it rather than letting the table grow with every junk query ever typed.
    sweep(
      import('./server/instrument-catalog').then(({ sweepStaleUnresolvedInstruments }) => sweepStaleUnresolvedInstruments(env, scheduledAt)),
      'UnresolvedInstrumentsSwept', 'instrumentCount', 'UnresolvedInstrumentSweepFailed',
    )
    // A member's lapsed brokerage connections are dropped whenever they start another; the tick
    // drops those of members who never came back.
    sweep(
      import('./server/broker-consents').then(({ sweepExpiredBrokerConsents }) => sweepExpiredBrokerConsents(env, scheduledAt)),
      'BrokerConsentsSwept', 'consentCount', 'BrokerConsentSweepFailed',
    )
    // Likewise a member's lapsed terminal sign-ins, whose CLI never came back to redeem them.
    sweep(
      import('./server/agent-logins').then(({ sweepExpiredAgentLogins }) => sweepExpiredAgentLogins(env, scheduledAt)),
      'AgentLoginsSwept', 'loginCount', 'AgentLoginSweepFailed',
    )
    // A settled order submission is only read on the day it was placed; the tick drops it a few
    // days later, so the table never becomes a history of a member's orders.
    sweep(
      import('./server/brokerage-reconciliation').then(({ sweepSettledSubmissions }) => sweepSettledSubmissions(env, scheduledAt)),
      'BrokerSubmissionsSwept', 'submissionCount', 'BrokerSubmissionSweepFailed',
    )
    // Anyone may register an OAuth client, and each registration is a row; one no member ever
    // approved holds nothing, so the tick drops it once its first authorization has lapsed.
    sweep(
      import('./server/oauth-client-sweep').then(({ sweepUnconsentedOAuthClients }) => sweepUnconsentedOAuthClients(env, scheduledAt)),
      'OAuthClientsSwept', 'clientCount', 'OAuthClientSweepFailed',
    )
  },
}
