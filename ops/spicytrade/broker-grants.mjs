import { z } from 'zod'

import { ALPACA_OAUTH_TOKEN_URL, ORIGIN, TASTYTRADE_API_BASE } from './config.mjs'
import { ALPACA, TASTYTRADE } from './keyring.mjs'
import { TOKEN_REQUEST_TIMEOUT_MS } from './token-refresh.mjs'

/**
 * Minting short-lived brokerage access tokens from long-lived grants in the OS keyring, for
 * `spicytrade call` and `spicytrade doctor`. Each broker's grant stays in the keyring under that
 * broker's own service name; only the short-lived access token rides on `/mcp` requests.
 */

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
})

/**
 * Alpaca OAuth token responses may omit `expires_in` for long-lived tokens; cap local caching at
 * 15 minutes (matching tastytrade's refresh cadence) so a revoked token is never cached forever.
 */
const DEFAULT_ALPACA_TOKEN_LIFETIME_SECONDS = 900

const SafeTokenStringSchema = z.string().trim().min(1).refine((value) => !/[\r\n\0]/.test(value))

const AlpacaDirectTokenResponseSchema = z.object({
  access_token: SafeTokenStringSchema,
  expires_in: z.number().int().positive().optional(),
  refresh_token: SafeTokenStringSchema.optional(),
})

// What the Worker's `/api/brokers/<broker>/token` answers: a mint (plus an optional rotated
// refresh token), or a refusal carrying the upstream broker's status when the broker refused.
const AppGrantResponseSchema = z.object({
  accessToken: SafeTokenStringSchema,
  expiresIn: z.number().int().positive(),
  refreshToken: SafeTokenStringSchema.optional(),
})
export const AppGrantRefusalSchema = z.object({ tastytradeStatus: z.number().int() })
const BrokerAppGrantRefusalSchema = z.object({
  alpacaStatus: z.number().int().optional(),
  brokerStatus: z.number().int().optional(),
  tastytradeStatus: z.number().int().optional(),
})

/**
 * A refused, unreachable, or unreadable token exchange for one brokerage. Its `code` is the
 * broker's HTTP status, a fixed word of ours, or `spicytrade-` and the Worker's status when the
 * Worker refused an app-grant mint itself. Nothing here carries request or response bodies, either
 * of which can hold credential material.
 */
export class BrokerAuthError extends Error {
  constructor(broker, code, transport, party = broker) {
    super(`${broker === TASTYTRADE ? 'TastytradeAuth' : `BrokerAuth:${broker}`}:${code}`)
    this.name = broker === TASTYTRADE ? 'TastytradeAuth' : 'BrokerAuth'
    this.broker = broker
    this.code = code
    this.transport = transport
    this.party = party
  }
}

export class TastytradeAuthError extends BrokerAuthError {
  constructor(code, transport, party = TASTYTRADE) {
    super(TASTYTRADE, code, transport, party)
  }
}

function brokerAuthError(broker, code, transport, party = broker) {
  return broker === TASTYTRADE
    ? new TastytradeAuthError(code, transport, party)
    : new BrokerAuthError(broker, code, transport, party)
}

/**
 * Whether the broker refused the grant itself, which only a new connection fixes: a 4xx answer.
 * Throttling (429) and the broker's own failures (5xx) are not refusals -- a new connection would
 * fail the same way and throw away a grant that still works -- so they are retried later instead.
 */
export function grantRefused(error) {
  return error instanceof BrokerAuthError && Number.isInteger(error.code)
    && error.code >= 400 && error.code < 500 && error.code !== 429
}

/** The broker answered with a status that says to try again later rather than reconnect. */
export function brokerUnavailable(error) {
  return error instanceof BrokerAuthError && Number.isInteger(error.code) && !grantRefused(error)
}

export const tastytradeUnavailable = brokerUnavailable

/**
 * The mint failed on the way, not at the member's end: spicytrade itself could not mint (any
 * refusal of its own but a refused sign-in), or the answer could not be read. Waited out, like
 * the broker not answering -- the member's network is fine, and setup cannot fix it.
 */
export function mintUnavailable(error) {
  if (!(error instanceof BrokerAuthError)) return false
  const code = String(error.code)
  return (code.startsWith('spicytrade-') && code !== 'spicytrade-401') || code === 'invalid-token-response'
}

/** A fixed-vocabulary code for a failed fetch: the cause's errno word, or the abort's name. */
export function transportCode(error) {
  const candidate = error instanceof Error && error.cause instanceof Error && 'code' in error.cause
    ? String(error.cause.code)
    : error instanceof Error ? error.name : undefined
  return candidate && /^[A-Za-z0-9_]+$/.test(candidate) ? candidate : undefined
}

/** A tastytrade personal grant: the member's own client secret and refresh token, straight to tastytrade. */
async function mintPersonalTastytradeGrant(clientSecret, refreshToken) {
  let response
  try {
    response = await fetch(`${TASTYTRADE_API_BASE}/oauth/token`, {
      body: JSON.stringify({
        client_secret: clientSecret,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'Spicytrade-Proxy/0.1',
      },
      method: 'POST',
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    // The broker, not the Worker, could not be reached or did not answer in time.
    throw new TastytradeAuthError('unreachable', transportCode(error))
  }
  if (!response.ok) {
    // Status only. A token endpoint's body can echo credential material.
    throw new TastytradeAuthError(response.status)
  }
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new TastytradeAuthError('invalid-token-response')
  }
  const grant = TokenResponseSchema.safeParse(payload)
  if (!grant.success) throw new TastytradeAuthError('invalid-token-response')
  return { lifetimeSeconds: grant.data.expires_in, token: grant.data.access_token }
}

/** An Alpaca personal OAuth grant: exchanged directly against Alpaca's token endpoint. */
async function mintPersonalAlpacaGrant(clientId, clientSecret, refreshToken) {
  let response
  try {
    response = await fetch(ALPACA_OAUTH_TOKEN_URL, {
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }).toString(),
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'Spicytrade-Proxy/0.1',
      },
      method: 'POST',
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new BrokerAuthError(ALPACA, 'unreachable', transportCode(error), ALPACA)
  }
  if (!response.ok) {
    throw new BrokerAuthError(ALPACA, response.status, undefined, ALPACA)
  }
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new BrokerAuthError(ALPACA, 'invalid-token-response', undefined, ALPACA)
  }
  const grant = AlpacaDirectTokenResponseSchema.safeParse(payload)
  if (!grant.success) throw new BrokerAuthError(ALPACA, 'invalid-token-response', undefined, ALPACA)
  return {
    lifetimeSeconds: grant.data.expires_in ?? DEFAULT_ALPACA_TOKEN_LIFETIME_SECONDS,
    rotatedRefreshToken: grant.data.refresh_token,
    token: grant.data.access_token,
  }
}

function relayedBrokerStatus(broker, payload) {
  const refusal = BrokerAppGrantRefusalSchema.safeParse(payload)
  if (!refusal.success) return undefined
  if (broker === TASTYTRADE) return refusal.data.tastytradeStatus ?? refusal.data.brokerStatus
  if (broker === ALPACA) return refusal.data.alpacaStatus ?? refusal.data.brokerStatus
  return refusal.data.brokerStatus
}

/**
 * An app grant for `broker`: the member's refresh token, minted by the Worker at
 * `/api/brokers/<broker>/token`, which adds spicytrade's OAuth app client secret. The refresh
 * token leaves this machine only in this request's body, over the authenticated channel every
 * forwarded call uses.
 */
async function mintAppGrant(broker, agentBearer, refreshToken) {
  const url = new URL(`/api/brokers/${broker}/token`, ORIGIN)
  let response
  try {
    response = await fetch(url, {
      body: JSON.stringify({ refreshToken }),
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${agentBearer}`,
        'Content-Type': 'application/json',
        'User-Agent': 'Spicytrade-Proxy/0.1',
      },
      method: 'POST',
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw brokerAuthError(broker, 'unreachable', transportCode(error), 'spicytrade')
  }
  let payload
  try {
    payload = await response.json()
  } catch {
    throw brokerAuthError(broker, response.ok ? 'invalid-token-response' : `spicytrade-${response.status}`)
  }
  if (!response.ok) {
    const upstreamStatus = relayedBrokerStatus(broker, payload)
    throw brokerAuthError(broker, upstreamStatus ?? `spicytrade-${response.status}`)
  }
  const grant = AppGrantResponseSchema.safeParse(payload)
  if (!grant.success) throw brokerAuthError(broker, 'invalid-token-response')
  return {
    lifetimeSeconds: grant.data.expiresIn,
    rotatedRefreshToken: grant.data.refreshToken,
    token: grant.data.accessToken,
  }
}

/**
 * The mint for whichever grant the keyring holds for `broker`, or undefined when none can mint
 * alone. An ambiguous keyring is the caller's to refuse first.
 */
export function brokerGrantMinter(broker, agentBearer, credential) {
  if (credential.appRefreshToken) return () => mintAppGrant(broker, agentBearer, credential.appRefreshToken)
  if (broker === TASTYTRADE && credential.clientSecret && credential.refreshToken) {
    return () => mintPersonalTastytradeGrant(credential.clientSecret, credential.refreshToken)
  }
  if (broker === ALPACA && credential.clientId && credential.clientSecret && credential.refreshToken) {
    return () => mintPersonalAlpacaGrant(credential.clientId, credential.clientSecret, credential.refreshToken)
  }
  return undefined
}

/** Backwards-compatible tastytrade minter wrapper used by setup, connect, and doctor. */
export function grantMinter(agentBearer, credential) {
  return brokerGrantMinter(TASTYTRADE, agentBearer, credential)
}
