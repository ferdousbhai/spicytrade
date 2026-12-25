import {
  McpServer,
  OAuthError,
  bearerAuthChallengeResponse,
  createMcpHandler,
  fromJsonSchema,
  localhostAllowedOrigins,
  originValidationResponse,
} from '@modelcontextprotocol/server'
import { type AgentTool } from '../domain/agent-tool'
import { EquitySymbolSchema } from '../domain/instrument'
import { z } from 'zod'

import { CancelOrderSchema, OrderPlacementSchema } from './agent-contracts'
import { textResult, toolErrorResult } from './agent-tool-result'
import { cancelBrokerageOrder, placeBrokerageOrder, previewBrokerageOrder } from './order-placement'
import { createBrokerageReconciliationTool } from './brokerage-reconciliation'
import { createCatalystRecordTool } from './catalyst-record-tool'
import { createSymbolEvidenceTool } from './symbol-evidence-tool'
import { createBrokerageReadTools } from './brokerage-read-tools'
import { createDdResearchTools } from './dd-research-tools'
import { type AppEnv } from './env'
import { createMarketResearchTools } from './market-research-tools'
import { createPublicMarketReadTools } from './public-market-tools'
import { noteSymbolAttention, readsSymbols, type SymbolNamingCall } from './symbol-attention'
import { createExactOptionGreeksReadTool } from './option-greeks-tool'
import { createResearchReadTools } from './research-read-tools'
import { SIGN_IN_CHALLENGE_DESCRIPTION, callsSignIn, createSignInTool } from './sign-in-tool'
import {
  PLACE_BROKERAGE_ORDER_DESCRIPTION,
  PORTFOLIO_REVIEW_PROMPT,
  PREVIEW_BROKERAGE_ORDER_DESCRIPTION,
  SPICE_GUIDE,
  spiceMcpInstructions,
  type SpiceInstructionTier,
  tradeIdeaPrompt,
} from './doctrine'
import { toolAnnotations } from './mcp-annotations'
import { toolInputSchema } from './tool-input-schema'
import { authenticateMcpToken, isMintedMcpToken, presentedBearer } from './mcp-tokens'
import { getAuthRuntime, isOwnerEmail } from './auth'
import { verifyMcpAccessToken } from './mcp-token-verify'
import {
  TastytradeJwksUnavailableError,
  verifyTastytradeAccessToken,
} from './tastytrade-oauth-verify'
import {
  createRememberSymbolsTool,
  createWatchlistIndexTool,
  createWatchlistManageTool,
  createWatchlistReadTool,
} from './watchlist-tool'
import { type AccountAccessLimits } from './brokerage-context'
import { readBrokerSubjectEntitlement } from './broker-subject-links'
import { jsonNoStore } from './http'
import {
  brokerCredentialsFromHeaders,
  InvalidBrokerCredentialsError,
  type BrokerCredentialSet,
} from './multi-broker-credentials'
import { readMemberEntitlement, type MemberEntitlement } from './stripe-billing'
import { MCP_MEMBER_PATH, MCP_PATH, MCP_TASTYTRADE_PATH } from '../domain/site'
import { errorName, toError } from '../domain/failure'

/**
 * The web app as a tool surface for whatever agent a caller runs on their own machine: every
 * member, the owner, and an anonymous caller at the public tier. Agent loops do not run in this
 * Worker any more — a year of closes, a grown conversation, and a 128 MB
 * isolate were a bad fit three failed runs proved — so the Worker keeps what it is good at:
 * authoritative reads, the deterministic guards, and the stores.
 *
 * Every tool here is stateless per call; all state lives in D1 and at the broker, which is
 * why the stateless handler lane fits and no Durable Object is involved.
 *
 * `waitUntil` is the platform's: the attention search and an accepted order's trade-intent write
 * are scheduled on it rather than awaited, so work the caller did not ask for never lengthens
 * their turn. It is required because there is no honest fallback -- dropping the promise would
 * leave that work running detached and unawaited, not done inline.
 */
function instructionTier(caller: McpCaller): SpiceInstructionTier {
  if (caller.kind === 'anonymous') return 'anonymous'
  if (caller.kind === 'member') return caller.entitlement.canTrade ? 'member' : 'member-free'
  if (caller.canTrade) return 'tastytrade-trade'
  return caller.entitlement.tier === 'free' ? 'tastytrade-free' : 'tastytrade-read'
}

function createSpiceMcpServer(
  env: AppEnv,
  caller: McpCaller,
  credentials: BrokerCredentialSet,
  waitUntil: (task: Promise<unknown>) => void,
): McpServer {
  const isOwner = caller.kind === 'member' && caller.owner
  const hasLiveBrokerMarket = caller.kind !== 'anonymous'
  const canPlaceOrders = (caller.kind === 'member' && caller.entitlement.canTrade)
    || (caller.kind === 'tastytrade' && caller.canTrade)
  const accountLimits: AccountAccessLimits | undefined = (caller.kind === 'member' || caller.kind === 'tastytrade')
    && caller.entitlement.tier === 'free'
    ? { maxAccounts: caller.entitlement.maxAccounts, multiBroker: caller.entitlement.multiBroker }
    : undefined

  // `instructions` reaches the caller's agent as system context, so it is assembled only from
  // this repository's own constants and never from anything a provider or model supplied. It is
  // built for this caller's tier: it is paid for on every turn, and a rule about a tool they
  // were not given is a per-turn tax on a refusal they cannot reach.
  const server = new McpServer(
    { name: 'spicytrade', version: '1.0.0' },
    { instructions: spiceMcpInstructions(instructionTier(caller)) },
  )

  const tools: AgentTool[] = [
    // Price history is the only historical read there is: quotes, metrics, chains and Greeks
    // are all "right now". Without it a connected agent cannot answer how a name has moved,
    // where it sits against its own range, or anything a study describes -- so it was left
    // guessing on exactly the questions a trader asks first. Yahoo, not this Worker's broker
    // quota, so it costs an anonymous caller nothing the website does not already spend.
    ...createMarketResearchTools(),
    // D1 reads. Already public through the website, and free of any per-call provider cost.
    ...createResearchReadTools(env),
    // Attention-funded fundamental, SEC filing, and positioning reads cached in D1.
    ...createDdResearchTools(env),
    // One name at every tier. Only the owner may ask for a symbol's provenance: it names the
    // provider watchlists that seeded it, which are the owner's brokerage data and never public.
    isOwner ? createWatchlistReadTool(env) : createWatchlistIndexTool(env),
    // Quotes and metrics exist at both tiers and mean different things: an authenticated caller
    // (member or direct tastytrade OAuth) asks the broker on every call, an anonymous one reads
    // the website's cached snapshot. They share a name, so the tier chooses which is registered.
    ...(hasLiveBrokerMarket
      ? [
        ...createBrokerageReadTools(env, credentials, accountLimits),
        createExactOptionGreeksReadTool(env),
      ]
      // `sign_in` is the public tier's way to ask for more, so it leaves the list once a caller
      // has authenticated: there is nothing left for it to start.
      : [...createPublicMarketReadTools(env, waitUntil), createSignInTool()]),
    // Member-only shared writes: require a spicytrade member row (`userId` for evidence, and a
    // member account behind watchlist/catalyst writes), so direct tastytrade-only callers do not
    // receive them.
    ...(caller.kind === 'member'
      ? [
        createRememberSymbolsTool(env),
        createCatalystRecordTool(env),
        createSymbolEvidenceTool(env, caller.userId),
      ]
      : []),
    // Placement, cancellation, and reconciliation require a trade-capable path: Pro/owner members
    // or direct tastytrade tokens carrying the `trade` scope. Free members and read-only grants
    // omit them rather than advertising tools that would refuse on call.
    ...(canPlaceOrders
      ? [
        createBrokerageReconciliationTool(env, credentials),
        ...createOrderTools(env, credentials, waitUntil),
      ]
      : []),
    // Removing a name from the shared watchlist is an owner act. A member is not shown a surface
    // they cannot use, so it is absent from their tool list rather than present and refused.
    ...(isOwner ? [createWatchlistManageTool(env)] : []),
  ]
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        annotations: toolAnnotations(tool.name),
        description: tool.description,
        // Published as JSON Schema, which is what MCP advertises and what the SDK validates
        // every call against before dispatch.
        inputSchema: fromJsonSchema(toolInputSchema(tool.parameters)),
      },
      // A throw is answered here, as a result with `isError`, rather than left to the SDK: the
      // SDK would send the error's message verbatim, and only a message this repository wrote
      // for the caller may reach their agent. `toolErrorResult` is that redaction boundary.
      async (params) => {
        let result
        try {
          // SAFETY: the SDK validated `params` against this very tool's own JSON Schema before
          // dispatch, which is exactly the contract `execute` states for its parameters.
          result = await tool.execute(params as never)
        } catch (error) {
          return toolErrorResult(tool.name, toError(error))
        }
        // Reading a symbol is the same signal a reader opening it on the site is, and buys the
        // same bounded catalyst search for everyone. Scheduled after the answer, never blocking
        // it; `symbol-attention.ts` carries the reasoning and the bound.
        if (readsSymbols(tool.name)) {
          // SAFETY: `noteSymbolAttention` re-parses this with its own schema and ignores a call
          // that names no symbol, so a shape it does not expect costs nothing.
          waitUntil(noteSymbolAttention(env, params as SymbolNamingCall))
        }
        // AgentToolResult content is text only, which is already MCP CallToolResult content.
        return { content: result.content }
      },
    )
  }

  // Reviewing positions reads the account, which authenticated callers' tools can do; offering
  // the workflow to an anonymous caller would walk their agent to a tool it was never given.
  if (hasLiveBrokerMarket) {
    server.registerPrompt(
      'portfolio_review',
      {
        description: 'Review every open position against the account\'s risk posture.',
        title: 'Portfolio review',
      },
      () => ({ messages: [{ content: { text: PORTFOLIO_REVIEW_PROMPT, type: 'text' as const }, role: 'user' as const }] }),
    )
  }

  server.registerPrompt(
    'evaluate_trade_idea',
    {
      argsSchema: z.object({
        symbol: EquitySymbolSchema.describe('Underlying ticker'),
        thesis: z.string().min(1).describe('The case to test, in the user\'s own words'),
      }),
      description: canPlaceOrders
        ? 'Test a trade idea against evidence, timing, and what the order guards will admit.'
        : 'Test a trade idea against evidence and timing.',
      title: 'Evaluate a trade idea',
    },
    ({ symbol, thesis }) => ({
      messages: [{
        content: { text: tradeIdeaPrompt(symbol, thesis, canPlaceOrders), type: 'text' as const },
        role: 'user' as const,
      }],
    }),
  )

  // Listed at connect time, fetched only when something wants it -- the orientation that is too
  // long for `instructions` (a per-turn cost) and unreachable in a prompt (user-invoked).
  // Registered for every tier, including the anonymous one: `instructions` points every caller
  // at this URI, and the guide describes the credential-free tier as well.
  server.registerResource(
    'guide',
    'spicytrade://guide',
    { description: 'What spicytrade can answer and which tool answers it.', mimeType: 'text/markdown', title: 'spicytrade guide' },
    (uri) => ({ contents: [{ text: SPICE_GUIDE, uri: uri.href }] }),
  )

  return server
}


/** The guarded mutations. Offered only to a Pro/owner member or a trade-scoped direct broker grant. */
function createOrderTools(
  env: AppEnv,
  credentials: BrokerCredentialSet,
  waitUntil: (task: Promise<unknown>) => void,
): AgentTool[] {
  return [
    {
      description: PREVIEW_BROKERAGE_ORDER_DESCRIPTION,
      execute: async (params) => {
        // SAFETY: `previewBrokerageOrder` re-parses its input with `parseOrderPlacement` at the
        // trust boundary regardless of what the transport already checked.
        return textResult(await previewBrokerageOrder(env, params as never, credentials))
      },
      name: 'preview_brokerage_order',
      parameters: OrderPlacementSchema,
    },
    {
      description: PLACE_BROKERAGE_ORDER_DESCRIPTION,
      // Annotated destructive and non-idempotent (see `mcp-annotations.ts`) so a client can see
      // that calling this twice places two orders. Annotations are hints a client may ignore,
      // and the spec says to treat them as untrusted anyway -- they inform a confirmation
      // prompt, they are not one. What bounds the damage is the guard chain it runs.
      execute: async (params) => {
        // SAFETY: `placeBrokerageOrder` re-parses its input with `parseOrderPlacement` at the
        // trust boundary regardless of what the transport already checked.
        return textResult(await placeBrokerageOrder(env, params as never, credentials, waitUntil))
      },
      name: 'place_brokerage_order',
      // The model and security boundary share one order contract; Zod refinements run again
      // before storage.
      parameters: OrderPlacementSchema,
    },
    {
      description: 'Cancel one working order by broker order ID. Returns confirmed cancellation, broker refusal, or an ambiguous transport status.',
      // Destructive but idempotent: cancelling an order already cancelled changes nothing
      // further, which is the useful thing for a client to know after an ambiguous result.
      execute: async (params) => {
        // Re-parsed here at the trust boundary regardless of what the transport checked.
        const { account, broker, orderId } = CancelOrderSchema.parse(params)
        return textResult(await cancelBrokerageOrder(env, orderId, credentials, account, broker))
      },
      name: 'cancel_brokerage_order',
      parameters: CancelOrderSchema,
    },
  ]
}

/**
 * Who is calling. A bearer token, not a session: the caller is a headless agent on a member's
 * own machine and a cookie jar is the wrong shape for it. Ownership is decided by the same
 * `isOwnerEmail` the cookie surface uses, so there is exactly one definition of it.
 *
 * Every signed-in caller is a spicytrade user row, reached one of two ways: a minted token's digest
 * in `user_mcp_tokens`, or an OAuth access token whose verified `sub` names the user. A caller who
 * presents nothing is `ANONYMOUS_CALLER`, which is no row at all and holds only the public tier.
 * There is no shared secret: the `HESTON_MCP_TOKEN` that authenticated as the owner during the
 * pivot is gone, because it could not be revoked, did not die with the account, sat outside the
 * per-member cap, and left no trace of use.
 */
type MemberMcpCaller = {
  entitlement: MemberEntitlement
  kind: 'member'
  owner: boolean
  userId: string
}

type McpCaller =
  | { kind: 'anonymous' }
  | MemberMcpCaller
  | { canTrade: boolean; entitlement: MemberEntitlement; kind: 'tastytrade' }

/**
 * The caller who presented nothing.
 *
 * Reads the website's own cached snapshot and the rows behind it, so an agent can answer a market
 * question with no setup at all -- the same data a visitor gets, out of the same cache entry, at
 * the same cost. Everything that touches an account stays behind a credential, and so does every
 * other write to shared state and every per-call broker request, with one exception: the
 * anonymous `search_symbols` is the website's own search, so a name it resolves is admitted to the
 * shared watchlist as prunable `visitor-search`, and a query the edge cache has not answered may
 * spend one broker lookup -- claimed one at a time per query, exactly as the website's does.
 */
const ANONYMOUS_CALLER: McpCaller = { kind: 'anonymous' }

/**
 * The token store could not answer: a missing binding or a failed read. Distinct from a token
 * the store answered "no" for, because telling the caller to issue a new token would misreport a
 * fault on this side as one on theirs. Either way it is no access, never open access.
 */
export class McpCallerLookupError extends Error {
  constructor() {
    super('McpCallerLookup:store-unavailable')
    this.name = 'McpCallerLookupError'
  }
}

/**
 * A minted `user_mcp_tokens` credential, resolved to its caller; undefined for anything the
 * store says is not a live token. Throws when the store itself cannot answer.
 */
export async function resolveMcpCaller(request: Request, env: AppEnv): Promise<MemberMcpCaller | undefined> {
  const presented = presentedBearer(request)
  if (!presented || !isMintedMcpToken(presented)) return undefined

  // No store means no way to recognise anyone: no access, never open access -- but reported as
  // this server's fault, not as a dead token.
  if (!env.DB) throw new McpCallerLookupError()
  const identity = await authenticateMcpToken(env.DB, presented)
  if (!identity) return undefined
  return callerForUser(env, env.DB, identity.userId)
}

/**
 * The slice of the platform context this module touches: `waitUntil`, for scheduling the
 * attention-driven search after a tool answers. The MCP handler itself takes no context. Naming
 * the slice lets a test hand in a plain object instead of imitating the whole platform type.
 */
export type McpExecutionContext = Pick<ExecutionContext, 'waitUntil'>

/**
 * The member a verified credential names, or undefined when no such user exists or their OAuth
 * consent for `oauthClientId` has been revoked. A signed JWT outlives the account or revoked
 * consent until it expires, so checking both here makes revocation immediate rather than waiting
 * up to an hour for expiry. Ownership is decided by the same `isOwnerEmail` the cookie surface
 * uses, in one place.
 */
async function callerForUser(
  env: AppEnv,
  database: D1Database,
  userId: string,
  oauthClientId?: string,
): Promise<MemberMcpCaller | undefined> {
  const row = oauthClientId
    ? await database.prepare(
      `SELECT u.email AS email
         FROM "user" u
         INNER JOIN "oauthConsent" c ON c."userId" = u.id AND c."clientId" = ?
        WHERE u.id = ?
        LIMIT 1`,
    ).bind(oauthClientId, userId).first<{ email: string }>()
    : await database.prepare('SELECT email FROM "user" WHERE id = ?')
      .bind(userId).first<{ email: string }>()
  if (!row) return undefined
  const entitlement = await readMemberEntitlement({ ...env, DB: database }, { email: row.email, userId })
  return { entitlement, kind: 'member', owner: isOwnerEmail(row.email), userId }
}

const EMPTY_CREDENTIALS: BrokerCredentialSet = new Map()

async function serveMcp(
  request: Request,
  env: AppEnv,
  ctx: McpExecutionContext,
  caller: McpCaller,
  credentials: BrokerCredentialSet,
): Promise<Response> {
  // The SDK's handler checks no Origin itself. A request from a browser page is refused with a 403
  // unless the page is on localhost: the transport's defence against a page that rebinds its own
  // name to this server. Agents and the CLI send no Origin and pass. A rebound page still sends
  // its own Origin, so the Host header needs no check of its own.
  const rejected = originValidationResponse(request, localhostAllowedOrigins())
  if (rejected) return rejected
  return createMcpHandler(() => createSpiceMcpServer(env, caller, credentials, (task) => ctx.waitUntil(task)), {
    // Out-of-band failures (a rejected request, an error raised after the response is under
    // way) are otherwise dropped without a trace. Named, never bodied: the argument may carry
    // provider or caller content, so only the error's own name is recorded.
    onerror: (error: Error) => console.error('McpHandlerError', errorName(error)),
  }).fetch(request)
}

/**
 * RFC 9728 §3.1: the metadata for resource `<origin>/mcp`, its OAuth-required alias
 * `<origin>/mcp/member`, and the direct-tastytrade endpoint `<origin>/mcp/tastytrade` are
 * published at the well-known name with each resource path appended. `handleWellKnownDiscovery`
 * serves all three at these exact paths.
 */
const PROTECTED_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${MCP_PATH}`
const PROTECTED_MEMBER_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${MCP_MEMBER_PATH}`
const PROTECTED_TASTYTRADE_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${MCP_TASTYTRADE_PATH}`

/**
 * The challenge description for a fault on this side (the token store or the auth runtime), as
 * opposed to a credential the caller can fix. `ops/spicytrade/config.mjs` (WORKER_FAULT_CHALLENGE)
 * reads this text to wait the fault out rather than sign the computer in again -- change both.
 */
const SERVER_FAULT_DESCRIPTION = 'spicytrade could not verify this request.'

function protectedResourceMetadataPath(pathname: string): string {
  if (pathname === MCP_MEMBER_PATH) return PROTECTED_MEMBER_RESOURCE_METADATA_PATH
  if (pathname === MCP_TASTYTRADE_PATH) return PROTECTED_TASTYTRADE_RESOURCE_METADATA_PATH
  return PROTECTED_RESOURCE_METADATA_PATH
}

/** A 401 `invalid_token` challenge that names the discovery document for whichever MCP path was called. */
function authChallenge(request: Request, description: string): Response {
  const metadataPath = protectedResourceMetadataPath(new URL(request.url).pathname)
  return bearerAuthChallengeResponse(new OAuthError('invalid_token', description), {
    resourceMetadataUrl: new URL(metadataPath, request.url).toString(),
  })
}

/**
 * A store fault while resolving who is calling. Answered as the auth-unavailable case is: a
 * challenge rather than an escaped exception, which the platform would turn into a bare 500 with
 * no challenge and no named log. Only the error's name is recorded; D1 detail can carry a token
 * id or user id.
 *
 * A 401 like any refusal, so a fault here can never read as access; only its description tells a
 * caller it was this server's trouble.
 */
function callerLookupFailed(request: Request, errorName: string): Response {
  console.error('McpCallerLookupFailed', errorName)
  return authChallenge(request, SERVER_FAULT_DESCRIPTION)
}

/**
 * Direct tastytrade OAuth endpoint (`/mcp/tastytrade`): accepts only a verified tastytrade
 * `at+jwt` bearer access token signed by tastytrade's JWKS. Never accepts spicytrade tokens,
 * never reads `X-Spicy-Trade-Broker-Token`, and never stores or refreshes the token.
 */
async function handleTastytradeMcpRequest(
  request: Request,
  env: AppEnv,
  ctx: McpExecutionContext,
): Promise<Response> {
  if (!request.headers.get('Authorization')) {
    return authChallenge(request, 'Connect tastytrade via OAuth to access your account.')
  }
  const presented = presentedBearer(request)
  if (!presented) {
    return authChallenge(request, 'Send the token as a bearer credential.')
  }
  let verified
  try {
    verified = await verifyTastytradeAccessToken(presented)
  } catch (error) {
    const cause = toError(error)
    if (error instanceof TastytradeJwksUnavailableError) {
      console.error('McpTastytradeJwksUnavailable', errorName(cause))
      return authChallenge(request, SERVER_FAULT_DESCRIPTION)
    }
    console.error('McpTastytradeTokenRejected', errorName(cause))
    return authChallenge(request, 'spicytrade could not verify this tastytrade token.')
  }
  const entitlement = await readBrokerSubjectEntitlement(env, 'tastytrade', verified.subject)
  return serveMcp(
    request,
    env,
    ctx,
    { canTrade: verified.canTrade && entitlement.canTrade, entitlement, kind: 'tastytrade' },
    new Map([['tastytrade', { accessToken: presented, broker: 'tastytrade' }]]),
  )
}

/**
 * Three ways in, for three kinds of caller.
 *
 * - `/mcp/tastytrade`: remote MCP connectors authenticating directly against tastytrade with the
 *   user's own OAuth client, presenting only a 15-minute tastytrade `at+jwt` bearer token.
 * - `/mcp` & `/mcp/member` via OAuth: interactive sign-in through Google and spicytrade's auth
 *   server for live market data and research writes.
 * - `/mcp` via a minted `user_mcp_tokens` row: local CLI (which attaches short-lived broker
 *   token header(s) per request) and unattended research jobs (no broker header).
 */
export async function handleMcpRequest(request: Request, env: AppEnv, ctx: McpExecutionContext): Promise<Response> {
  const pathname = new URL(request.url).pathname
  if (pathname === MCP_TASTYTRADE_PATH) {
    return handleTastytradeMcpRequest(request, env, ctx)
  }

  // `/mcp/member` always challenges an unauthenticated caller so remote connectors that only
  // trigger OAuth on HTTP 401 (Claude, Gemini) launch sign-in immediately. `/mcp` stays open on
  // the public tier for anonymous reads and relies on `sign_in` for on-demand OAuth.
  const requiresAuth = pathname === MCP_MEMBER_PATH
  let headerCredentials: BrokerCredentialSet
  try {
    headerCredentials = brokerCredentialsFromHeaders(request.headers)
  } catch (error) {
    if (error instanceof InvalidBrokerCredentialsError) {
      return jsonNoStore({ error: error.message }, { status: 400 })
    }
    throw error
  }
  if (!request.headers.get('Authorization')) {
    if (requiresAuth || await callsSignIn(request)) return authChallenge(request, SIGN_IN_CHALLENGE_DESCRIPTION)
    return serveMcp(request, env, ctx, ANONYMOUS_CALLER, EMPTY_CREDENTIALS)
  }

  const presented = presentedBearer(request)
  if (!presented) {
    return authChallenge(request, 'Send the token as a bearer credential.')
  }

  // A string shaped like a minted token is only ever that. A revoked or mistyped one is refused
  // here, and never handed to the JWT verifier, where it could only fail and be logged as an
  // OAuth verification failure it never was.
  if (isMintedMcpToken(presented)) {
    let minted
    try {
      minted = await resolveMcpCaller(request, env)
    } catch (error) {
      return callerLookupFailed(request, errorName(toError(error)))
    }
    if (minted) return serveMcp(request, env, ctx, minted, headerCredentials)
    console.error('McpTokenRejected')
    return authChallenge(request, 'This token was revoked or is mistyped. Create a new one under Signed-in computers on the Connect tab.')
  }

  let runtime
  try {
    runtime = await getAuthRuntime(env)
  } catch (error) {
    // Without the authorization server nobody can be recognised, so the caller is unauthenticated
    // and told so. Not a 500: whether this server can reach its own auth is not the caller's
    // business and is not something they can act on, and answering anything but a refusal here
    // would be the one shape that risks opening the surface. The outage is observable in this log
    // line rather than in the status code.
    console.error('McpAuthUnavailable', errorName(toError(error)))
    return authChallenge(request, SERVER_FAULT_DESCRIPTION)
  }

  let claims
  try {
    claims = await verifyMcpAccessToken(runtime.auth, presented, {
      audience: [runtime.mcpResource, runtime.mcpMemberResource],
      issuer: runtime.authIssuer,
    })
  } catch (error) {
    // Refuse, never throw. A 500 from the auth path tells a caller nothing they can act on and
    // loses the challenge that would let them authenticate; it also reads as a broken endpoint
    // rather than a bad token, which is how a whole broken flow stayed invisible.
    console.error('McpOAuthVerificationFailed', errorName(toError(error)))
    return authChallenge(request, 'spicytrade could not verify this token.')
  }

  let caller
  try {
    caller = await callerForUser(env, runtime.database, claims.sub, claims.azp)
  } catch (error) {
    return callerLookupFailed(request, errorName(toError(error)))
  }
  // A token whose subject is not a known member or whose OAuth consent was revoked authenticates nothing.
  if (!caller) {
    console.error('McpAuthRejected')
    return authChallenge(request, 'This token is revoked or does not identify a spicytrade member.')
  }
  return serveMcp(request, env, ctx, caller, headerCredentials)
}
