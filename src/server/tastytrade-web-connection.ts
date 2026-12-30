import { z } from 'zod'

import { BROKER_CONSENT_TTL_MS } from '../domain/broker-consent'
import { EquitySymbolSchema } from '../domain/instrument'
import { errorName, toError } from '../domain/failure'
import { TASTYTRADE_CONNECTED_COOKIE } from '../domain/tastytrade-connection'
import { MAX_WATCHLIST_SYMBOLS } from '../domain/watchlist'
import { type BrokerCredential } from './broker-credential'
import { randomBase64Url } from './digest'
import { type AppEnv } from './env'
import { authenticateRequest, type IdentityReader, jsonNoStore } from './http'
import {
  isSameOriginWebSocketRequest,
  memberFeedInstance,
  parseRequestedSymbols,
  relayRequest,
} from './market-feed-contracts'
import { openArtifact, readCookie, sealArtifact, shortDigest } from './sealed-artifact'
import { readStoredSecret } from './secrets'
import { brokerApi } from './tastytrade'
import {
  exchangeTastytradeAuthorizationCodeGrant,
  refreshTastytradeMemberAccess,
  revokeTastytradeRefreshToken,
  TastytradeMemberGrantError,
} from './tastytrade-member-grant'
import { type BridgeConfig, htmlPage, readBridgeConfig } from './tastytrade-oauth-bridge'
import { TASTYTRADE_AUTHORIZATION_ENDPOINT } from './tastytrade-oauth-verify'

/*
 * A signed-in member's read-only tastytrade login, for the prices on their own screen.
 *
 * tastytrade licenses quotes to the customer who asks for them, so the site can only show a
 * member prices fetched on that member's login. The login is requested with the `read` scope and
 * nothing else, so it cannot place an order, and it is never written to any store here: the
 * member's own browser holds it, sealed under a key only this Worker has and bound to their user
 * id. Page script cannot read the cookies, and a copy is useless in another member's session.
 */

/** Distinguishes this flow on the callback address the CLI and the MCP bridge also use. */
export const TASTYTRADE_WEB_STATE_PREFIX = 'web.'

const REFRESH_COOKIE = '__Host-st_tt_refresh'
const ACCESS_COOKIE = '__Host-st_tt_access'
const NONCE_COOKIE = '__Host-st_tt_connect'
const REFRESH_PREFIX = 'st_wr.'
const ACCESS_PREFIX = 'st_wa.'
const NONCE_BYTES = 32

/** A connection nobody has used for this long ends by itself; each token renewal restarts it. */
const CONNECTION_TTL_S = 30 * 24 * 60 * 60
/** Renew this long before expiry, so a token cannot lapse during the reads it was opened for. */
const ACCESS_RENEWAL_MARGIN_MS = 60_000
/** RFC 6265 §6.1: the least a browser must accept for one cookie, name and attributes included. */
const MAX_COOKIE_BYTES = 4_096

const StateSchema = z.strictObject({
  exp: z.number().int().positive(),
  nonceDigest: z.string().min(1),
  returnTo: z.string().startsWith('/'),
  userId: z.string().min(1),
})
const SealedTokenSchema = z.strictObject({
  exp: z.number().int().positive(),
  token: z.string().min(1),
  userId: z.string().min(1),
})
const QuoteSymbolsSchema = z.array(EquitySymbolSchema).min(1).max(MAX_WATCHLIST_SYMBOLS)

type Cookies = string[]

function cookie(name: string, value: string, maxAgeS: number, attributes: string): string {
  return `${name}=${value}; ${attributes}Secure; Path=/; Max-Age=${maxAgeS}`
}

const PRIVATE = 'HttpOnly; SameSite=Strict; '
// tastytrade sends the browser back from its own site, which `Strict` would withhold this from.
const NONCE = 'HttpOnly; SameSite=Lax; '
const READABLE = 'SameSite=Strict; '

/** Ends the connection in this browser. Sign-out sends these too, so a login never outlives it. */
export function clearedConnectionCookies(): Cookies {
  return [
    cookie(REFRESH_COOKIE, '', 0, PRIVATE),
    cookie(ACCESS_COOKIE, '', 0, PRIVATE),
    cookie(TASTYTRADE_CONNECTED_COOKIE, '', 0, READABLE),
  ]
}

export function withCookies(response: Response, cookies: Cookies): Response {
  for (const value of cookies) response.headers.append('Set-Cookie', value)
  return response
}

async function connectionCookies(
  config: BridgeConfig,
  userId: string,
  tokens: { accessToken: string; expiresIn: number; refreshToken: string },
  now: Date,
): Promise<Cookies> {
  const refresh = cookie(REFRESH_COOKIE, await sealArtifact(config.masterSecret, 'web-refresh', REFRESH_PREFIX, {
    exp: now.getTime() + CONNECTION_TTL_S * 1_000, token: tokens.refreshToken, userId,
  }), CONNECTION_TTL_S, PRIVATE)
  // A browser drops an oversized cookie without a word, which would look like a connection that
  // never took. The access token is only a shortcut, so an oversized one is left out instead.
  if (refresh.length > MAX_COOKIE_BYTES) throw new Error('TastytradeWebConnection:token-too-large')
  const access = cookie(ACCESS_COOKIE, await sealArtifact(config.masterSecret, 'web-access', ACCESS_PREFIX, {
    exp: now.getTime() + tokens.expiresIn * 1_000, token: tokens.accessToken, userId,
  }), tokens.expiresIn, PRIVATE)
  if (access.length > MAX_COOKIE_BYTES) console.warn('TastytradeAccessCookieTooLarge')
  return [
    refresh,
    ...(access.length > MAX_COOKIE_BYTES ? [] : [access]),
    cookie(TASTYTRADE_CONNECTED_COOKIE, '1', CONNECTION_TTL_S, READABLE),
  ]
}

async function openToken(
  request: Request,
  config: BridgeConfig,
  userId: string,
  kind: 'access' | 'refresh',
): Promise<z.infer<typeof SealedTokenSchema> | undefined> {
  const [name, purpose, prefix] = kind === 'access'
    ? [ACCESS_COOKIE, 'web-access', ACCESS_PREFIX] as const
    : [REFRESH_COOKIE, 'web-refresh', REFRESH_PREFIX] as const
  const sealed = readCookie(request, name)
  const opened = sealed && await openArtifact(config.masterSecret, purpose, prefix, sealed, SealedTokenSchema)
  return opened && opened.userId === userId ? opened : undefined
}

const unavailable = () => jsonNoStore({ error: 'Connecting tastytrade is unavailable' }, { status: 503 })

/** Where to return after approval: a path on this site, whatever the caller sent. */
function returnPath(value: string | null, origin: string): string {
  if (value === null || !URL.canParse(value, origin)) return '/'
  const url = new URL(value, origin)
  // Rebuilt from the path alone, with leading slashes collapsed: `//host` would leave the site.
  return url.origin === origin ? url.pathname.replace(/^\/+/, '/') : '/'
}

/** Begin a connection: answers with tastytrade's approval address and marks this browser. */
export async function startWebConnection(
  request: Request,
  env: AppEnv,
  now = new Date(),
  readIdentity?: IdentityReader,
): Promise<Response> {
  const authenticated = await authenticateRequest(request, env, true, readIdentity)
  if ('response' in authenticated) return authenticated.response
  const config = readBridgeConfig(env)
  if (!config) return unavailable()
  const nonce = randomBase64Url(NONCE_BYTES)
  const url = new URL(TASTYTRADE_AUTHORIZATION_ENDPOINT)
  url.search = new URLSearchParams({
    client_id: config.tastytradeClientId,
    redirect_uri: config.tastytradeRedirectUri,
    response_type: 'code',
    scope: 'read',
    state: await sealArtifact(config.masterSecret, 'web-state', TASTYTRADE_WEB_STATE_PREFIX, {
      exp: now.getTime() + BROKER_CONSENT_TTL_MS,
      nonceDigest: await shortDigest(nonce),
      returnTo: returnPath(new URL(request.url).searchParams.get('returnTo'), config.origin),
      userId: authenticated.identity.id,
    }),
  }).toString()
  return withCookies(
    jsonNoStore({ url: url.toString() }),
    [cookie(NONCE_COOKIE, nonce, BROKER_CONSENT_TTL_MS / 1_000, NONCE)],
  )
}

/** The browser returning from tastytrade; reached only through `tastytradeCallback`. */
export async function finishWebConnection(
  request: Request,
  env: AppEnv,
  now: Date,
  readIdentity: IdentityReader,
): Promise<Response> {
  const config = readBridgeConfig(env)
  const notConnected = (reason: string, status: number) => withCookies(
    htmlPage('Not connected', `<h1>tastytrade is not connected</h1><p>${reason}</p><p><a href="/">Back to spicytrade</a></p>`, status),
    [cookie(NONCE_COOKIE, '', 0, NONCE)],
  )
  if (!config) return notConnected('Connecting is unavailable right now.', 503)
  const params = new URL(request.url).searchParams
  const state = await openArtifact(
    config.masterSecret, 'web-state', TASTYTRADE_WEB_STATE_PREFIX, params.get('state') ?? '', StateSchema,
  )
  if (!state || now.getTime() >= state.exp) return notConnected('That approval expired. Start again.', 400)
  try {
    // The approval must land in the browser and the account that asked for it, or one member
    // could hand another a link that connects the wrong login.
    const nonce = readCookie(request, NONCE_COOKIE)
    const identity = await readIdentity(request, env)
    if (!nonce || await shortDigest(nonce) !== state.nonceDigest || identity?.id !== state.userId) {
      return notConnected('Approve in the same browser and account you started from.', 403)
    }
    const code = params.get('error') ? null : params.get('code')
    if (!code) return notConnected('tastytrade did not approve the connection.', 400)
    const clientSecret = await readStoredSecret(config.tastytradeClientSecret, 'TASTYTRADE_OAUTH_CLIENT_SECRET')
    const issued = await exchangeTastytradeAuthorizationCodeGrant(env, {
      clientId: config.tastytradeClientId, clientSecret, code, redirectUri: config.tastytradeRedirectUri,
    })
    // An unstated scope is the requested one (RFC 6749 §5.1). A wider one is not kept: this login
    // sits in a browser, and the promise made on the button is that it cannot trade.
    if (issued.scope?.split(' ').includes('trade')) {
      await revokeTastytradeRefreshToken(env, {
        clientId: config.tastytradeClientId, clientSecret, refreshToken: issued.refreshToken,
      })
      return notConnected('tastytrade granted more than read access, so nothing was kept.', 502)
    }
    const response = new Response(null, {
      headers: { 'Cache-Control': 'no-store', Location: state.returnTo, 'Referrer-Policy': 'no-referrer' },
      status: 303,
    })
    return withCookies(response, [
      ...await connectionCookies(config, state.userId, issued, now),
      cookie(NONCE_COOKIE, '', 0, NONCE),
    ])
  } catch (cause) {
    console.error('TastytradeWebConnectionFailed', errorName(toError(cause)))
    return notConnected('tastytrade could not be reached. Try again.', 502)
  }
}

/** Disconnect: revoke the login at tastytrade, best effort, and forget it in this browser. */
export async function endWebConnection(request: Request, env: AppEnv, readIdentity?: IdentityReader): Promise<Response> {
  const authenticated = await authenticateRequest(request, env, true, readIdentity)
  if ('response' in authenticated) return authenticated.response
  const config = readBridgeConfig(env)
  const refresh = config && await openToken(request, config, authenticated.identity.id, 'refresh')
  if (refresh) {
    try {
      await revokeTastytradeRefreshToken(env, {
        clientId: config.tastytradeClientId,
        clientSecret: await readStoredSecret(config.tastytradeClientSecret, 'TASTYTRADE_OAUTH_CLIENT_SECRET'),
        refreshToken: refresh.token,
      })
    } catch (cause) {
      console.error('TastytradeWebRevocationFailed', errorName(toError(cause)))
    }
  }
  return withCookies(new Response(null, { headers: { 'Cache-Control': 'no-store' }, status: 204 }), clearedConnectionCookies())
}

type MemberConnection = { cookies: Cookies; credential: BrokerCredential }

/** The member's own login from their cookies, renewed when due, or the response that refuses. */
async function memberConnection(
  request: Request,
  env: AppEnv,
  now: Date,
  readIdentity: IdentityReader | undefined,
): Promise<MemberConnection | { response: Response }> {
  const authenticated = await authenticateRequest(request, env, false, readIdentity)
  if ('response' in authenticated) return authenticated
  const userId = authenticated.identity.id
  const config = readBridgeConfig(env)
  if (!config) return { response: unavailable() }
  const access = await openToken(request, config, userId, 'access')
  if (access && access.exp - now.getTime() > ACCESS_RENEWAL_MARGIN_MS) {
    return { cookies: [], credential: { accessToken: access.token, broker: 'tastytrade' } }
  }
  const disconnected = () => ({
    response: withCookies(
      jsonNoStore({ error: 'Connect tastytrade to see quotes' }, { status: 401 }),
      clearedConnectionCookies(),
    ),
  })
  const refresh = await openToken(request, config, userId, 'refresh')
  if (!refresh || now.getTime() >= refresh.exp) return disconnected()
  try {
    const renewed = await refreshTastytradeMemberAccess(env, {
      clientSecret: await readStoredSecret(config.tastytradeClientSecret, 'TASTYTRADE_OAUTH_CLIENT_SECRET'),
      refreshToken: refresh.token,
    })
    return {
      cookies: await connectionCookies(config, userId, { ...renewed, refreshToken: refresh.token }, now),
      credential: { accessToken: renewed.accessToken, broker: 'tastytrade' },
    }
  } catch (cause) {
    console.error('TastytradeWebRenewalFailed', errorName(toError(cause)))
    // 400 and 401 are tastytrade rejecting the login itself; anything else may pass, and must not
    // cost the member their connection.
    if (cause instanceof TastytradeMemberGrantError && (cause.status === 400 || cause.status === 401)) return disconnected()
    return { response: jsonNoStore({ error: 'tastytrade is unavailable' }, { status: 502 }) }
  }
}

/** Quotes and volatility for the member who asks, on their own login. */
export async function serveMemberQuotes(
  request: Request,
  env: AppEnv,
  now = new Date(),
  readIdentity?: IdentityReader,
): Promise<Response> {
  const parsed = QuoteSymbolsSchema.safeParse(new URL(request.url).searchParams.get('symbols')?.split(','))
  if (!parsed.success) return jsonNoStore({ error: 'Invalid symbols' }, { status: 400 })
  const connection = await memberConnection(request, env, now, readIdentity)
  if ('response' in connection) return connection.response
  try {
    const quotes = await brokerApi().loadMemberQuotes(env, [...new Set(parsed.data)], connection.credential)
    return withCookies(jsonNoStore({ quotes }), connection.cookies)
  } catch (cause) {
    console.error('MemberQuotesFailed', errorName(toError(cause)))
    return withCookies(jsonNoStore({ error: 'tastytrade quotes are unavailable' }, { status: 502 }), connection.cookies)
  }
}

/** Live quotes for the member who asks. Their quote token goes to their relay, never to a browser. */
export async function serveMemberStream(
  request: Request,
  env: AppEnv,
  now = new Date(),
  readIdentity?: IdentityReader,
): Promise<Response> {
  if (!isSameOriginWebSocketRequest(request)) {
    return new Response('Cross-origin WebSocket rejected', {
      headers: { 'Cache-Control': 'no-store' },
      status: 403,
    })
  }
  if (!env.MARKET_FEED) {
    return new Response('Live market feed unavailable', {
      headers: { 'Cache-Control': 'no-store' },
      status: 503,
    })
  }
  const url = new URL(request.url)
  try {
    url.searchParams.set('symbols', parseRequestedSymbols(url).join(','))
  } catch {
    return new Response('Invalid market feed subscription', {
      headers: { 'Cache-Control': 'no-store' },
      status: 400,
    })
  }
  const connection = await memberConnection(request, env, now, readIdentity)
  if ('response' in connection) return connection.response
  try {
    const quoteToken = await brokerApi().loadQuoteToken(env, connection.credential)
    return await env.MARKET_FEED.getByName(await memberFeedInstance(quoteToken.token))
      .fetch(relayRequest(request, url, quoteToken))
  } catch (cause) {
    console.error('MemberStreamFailed', errorName(toError(cause)))
    return new Response('Live market feed unavailable', {
      headers: { 'Cache-Control': 'no-store' },
      status: 502,
    })
  }
}
