import { z } from 'zod'

import { type BrokerId } from '../domain/broker'
import { type JsonObject, type JsonValue } from '../domain/json-payload'
import { readBoundedJson } from './bounded-response'
import { BrokerCredentialMissingError, type BrokerCredential } from './broker-credential'
import { type BrokerMutationLease } from './brokers/contract'
import { CallerVisibleError } from './caller-visible-error'
import { type AppEnv } from './env'
import { ConfigurationError } from './secrets'

/**
 * Stateless Alpaca Connect OAuth 2.0 + Trading API v2 bearer client.
 *
 * Zero brokerage credentials are cached or persisted here: every API request spends the
 * request-scoped OAuth bearer token passed in `credential`, and every OAuth code exchange
 * returns its grant directly to the caller.
 */

export const ALPACA_BROKER_ID: BrokerId = 'alpaca'

export const ALPACA_LIVE_API_BASE = 'https://api.alpaca.markets'
export const ALPACA_PAPER_API_BASE = 'https://paper-api.alpaca.markets'
export const ALPACA_DATA_API_BASE = 'https://data.alpaca.markets'
export const ALPACA_OAUTH_AUTHORIZE_URL = 'https://app.alpaca.markets/oauth/authorize'
export const ALPACA_OAUTH_TOKEN_URL = 'https://api.alpaca.markets/oauth/token'

/**
 * Per-request timeout budget matching `TASTYTRADE_REQUEST_TIMEOUT_MS` so Alpaca placements
 * share the same upper-edge transport budget used by order reconciliation.
 */
export const ALPACA_REQUEST_TIMEOUT_MS = 20_000

const USER_AGENT = 'Spice/0.1'

// Named response-size budgets so a runaway or hostile upstream body cannot exhaust Worker memory.
const MAX_ALPACA_AUTH_RESPONSE_BYTES = 256_000
const MAX_ALPACA_RESPONSE_BYTES = 4 * 1024 * 1024

function validatedHttpsUrl(raw: string | undefined, fallback: string, bindingName: string): string {
  const candidate = raw?.trim() || fallback
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new ConfigurationError('InvalidBrokerUrl', bindingName)
  }
  if (parsed.protocol !== 'https:' || parsed.search || parsed.hash) {
    throw new ConfigurationError('InvalidBrokerUrl', bindingName)
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '')
}

export function alpacaApiBase(env: AppEnv): string {
  return validatedHttpsUrl(env.ALPACA_API_BASE, ALPACA_LIVE_API_BASE, 'ALPACA_API_BASE')
}

export function alpacaDataApiBase(env: AppEnv): string {
  return validatedHttpsUrl(env.ALPACA_DATA_API_BASE, ALPACA_DATA_API_BASE, 'ALPACA_DATA_API_BASE')
}

export function alpacaOAuthAuthorizeUrl(env: AppEnv): string {
  return validatedHttpsUrl(
    env.ALPACA_OAUTH_AUTHORIZE_URL,
    ALPACA_OAUTH_AUTHORIZE_URL,
    'ALPACA_OAUTH_AUTHORIZE_URL',
  )
}

export function alpacaOAuthTokenUrl(env: AppEnv): string {
  return validatedHttpsUrl(
    env.ALPACA_OAUTH_TOKEN_URL,
    ALPACA_OAUTH_TOKEN_URL,
    'ALPACA_OAUTH_TOKEN_URL',
  )
}

const OAUTH_FAILURE_NAMES = {
  'invalid-response': 'AlpacaOAuthInvalidResponse',
  refused: 'AlpacaOAuthRefused',
  unreachable: 'AlpacaOAuthUnreachable',
} as const

type AlpacaOAuthFailure = keyof typeof OAUTH_FAILURE_NAMES

/**
 * A refused, unreachable, or unreadable Alpaca OAuth token request. Never carries response
 * bodies or credential material in its message.
 */
export class AlpacaOAuthError extends Error {
  readonly reason: AlpacaOAuthFailure
  readonly status?: number

  constructor(reason: AlpacaOAuthFailure, status?: number) {
    super(`AlpacaOAuth:${reason}`)
    this.name = OAUTH_FAILURE_NAMES[reason]
    this.reason = reason
    if (status !== undefined) this.status = status
  }
}

/** Definite HTTP 4xx broker refusal (excluding 408 timeout). Never echoes provider bodies or tokens. */
export class AlpacaApiError extends Error {
  constructor(
    readonly status: number,
    readonly endpoint: string,
  ) {
    super(`AlpacaApi:${status}:${endpoint}`)
    this.name = 'AlpacaApiError'
  }
}

/**
 * Ambiguous Alpaca failure (5xx, 408 timeout, network loss, abort, or unreadable 2xx body).
 * Mutations must never retry after this error; callers quarantine or report ambiguity instead.
 */
export class AlpacaApiAmbiguousError extends Error {
  readonly status?: number

  constructor(
    reason: string,
    readonly endpoint: string,
    status?: number,
  ) {
    super(`AlpacaApi:${reason}:${endpoint}`)
    this.name = 'AlpacaApiAmbiguousError'
    if (status !== undefined) this.status = status
  }
}

/** The account's mutation lease lapsed before the next broker step, so nothing further was sent. */
export class AlpacaMutationLeaseExpiredError extends CallerVisibleError {
  constructor() {
    super('BrokerMutationLeaseExpired')
    this.name = 'BrokerMutationLeaseExpiredError'
  }
}

const AlpacaTokenResponseSchema = z.object({
  access_token: z.string().trim().min(1),
  expires_in: z.number().int().positive().optional(),
  refresh_token: z.string().trim().min(1).optional(),
  scope: z.string().trim().optional(),
  token_type: z.string().trim().refine((value) => value.toLowerCase() === 'bearer'),
})

export type AlpacaAuthorizeParams = {
  clientId: string
  codeChallenge?: string
  env?: 'live' | 'paper'
  redirectUri: string
  scope: string
  state: string
}

/** Build the Alpaca Connect OAuth 2.0 authorization URL for browser consent. */
export function buildAlpacaAuthorizeUrl(env: AppEnv, params: AlpacaAuthorizeParams): string {
  const url = new URL(alpacaOAuthAuthorizeUrl(env))
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', params.clientId)
  url.searchParams.set('redirect_uri', params.redirectUri)
  url.searchParams.set('state', params.state)
  url.searchParams.set('scope', params.scope)
  if (params.env) url.searchParams.set('env', params.env)
  if (params.codeChallenge) {
    url.searchParams.set('code_challenge', params.codeChallenge)
    url.searchParams.set('code_challenge_method', 'S256')
  }
  return url.toString()
}

export type AlpacaCodeGrantRequest = {
  clientId: string
  clientSecret: string
  code: string
  codeVerifier?: string
  redirectUri: string
}

export type AlpacaTokenGrant = {
  accessToken: string
  expiresIn?: number
  refreshToken?: string
  scope?: string
  tokenType: 'bearer'
}

/**
 * Statelessly redeem an Alpaca Connect OAuth 2.0 authorization code for a bearer access token.
 * Uses RFC 6749 `application/x-www-form-urlencoded` and stores nothing in module state.
 */
export async function exchangeAlpacaAuthorizationCode(
  env: AppEnv,
  grant: AlpacaCodeGrantRequest,
): Promise<AlpacaTokenGrant> {
  const form = new URLSearchParams({
    client_id: grant.clientId,
    client_secret: grant.clientSecret,
    code: grant.code,
    grant_type: 'authorization_code',
    redirect_uri: grant.redirectUri,
  })
  if (grant.codeVerifier) form.set('code_verifier', grant.codeVerifier)

  let response: Response
  try {
    response = await fetch(alpacaOAuthTokenUrl(env), {
      body: form.toString(),
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': USER_AGENT,
      },
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(ALPACA_REQUEST_TIMEOUT_MS),
    })
  } catch {
    throw new AlpacaOAuthError('unreachable')
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new AlpacaOAuthError('refused', response.status)
  }
  let payload: JsonValue
  try {
    payload = await readBoundedJson(response, MAX_ALPACA_AUTH_RESPONSE_BYTES, 'AlpacaOAuth')
  } catch {
    throw new AlpacaOAuthError('invalid-response')
  }
  const parsed = AlpacaTokenResponseSchema.safeParse(payload)
  if (!parsed.success) throw new AlpacaOAuthError('invalid-response')
  const result: AlpacaTokenGrant = {
    accessToken: parsed.data.access_token,
    tokenType: 'bearer',
  }
  if (parsed.data.expires_in !== undefined) result.expiresIn = parsed.data.expires_in
  if (parsed.data.refresh_token !== undefined) result.refreshToken = parsed.data.refresh_token
  if (parsed.data.scope !== undefined) result.scope = parsed.data.scope
  return result
}

type BrokerRequestGate = ReturnType<NonNullable<AppEnv['BROKER_GATE']>['getByName']>

function alpacaGateKey(accountId?: string): string {
  return accountId ? `alpaca:${accountId}` : 'alpaca:discovery'
}

function requestGate(env: AppEnv, accountId?: string): BrokerRequestGate {
  // Broker coordination is part of the provider safety boundary: a missing binding fails closed
  // rather than bypassing per-account request serialization.
  const namespace = env.BROKER_GATE
  if (!namespace) throw new CallerVisibleError('AlpacaCoordinatorUnavailable')
  return namespace.getByName(alpacaGateKey(accountId))
}

/**
 * Serialize one Alpaca read-modify-write sequence for `accountId` across Worker isolates via
 * `BROKER_GATE` keyed `alpaca:<accountId>`.
 */
export async function withAlpacaMutationLease<T>(
  env: AppEnv,
  accountId: string,
  operation: (lease: BrokerMutationLease) => Promise<T>,
): Promise<T> {
  if (!accountId.trim()) throw new CallerVisibleError('AlpacaAccount:invalid-account-id')
  const gate = requestGate(env, accountId)
  const token = await gate.acquireMutation()
  try {
    return await operation({
      renew: async () => {
        if (!await gate.renewMutation(token)) throw new AlpacaMutationLeaseExpiredError()
      },
    })
  } finally {
    try {
      await gate.releaseMutation(token)
    } catch {
      console.error('BrokerMutationLeaseReleaseFailed')
    }
  }
}

function validatedPathWithPrefixes(path: string, prefixes: readonly string[]): string {
  if (!prefixes.some((prefix) => path.startsWith(prefix)) || path.startsWith('//') || path.includes('\\')) {
    throw new CallerVisibleError('AlpacaApi:invalid-path')
  }
  const rawPathname = path.split(/[?#]/, 1)[0]!
  let resolvedPathname: string
  try {
    resolvedPathname = new URL(rawPathname, ALPACA_LIVE_API_BASE).pathname
  } catch {
    throw new CallerVisibleError('AlpacaApi:invalid-path')
  }
  if (resolvedPathname !== rawPathname) throw new CallerVisibleError('AlpacaApi:invalid-path')
  for (const rawSegment of resolvedPathname.split('/')) {
    let decoded: string
    try {
      decoded = decodeURIComponent(rawSegment)
    } catch {
      throw new CallerVisibleError('AlpacaApi:invalid-path')
    }
    if (decoded === '.' || decoded === '..') throw new CallerVisibleError('AlpacaApi:invalid-path')
  }
  return resolvedPathname
}

function validatedApiPath(path: string): string {
  return validatedPathWithPrefixes(path, ['/v2/'])
}

function validatedDataPath(path: string): string {
  return validatedPathWithPrefixes(path, ['/v2/', '/v1beta1/'])
}

function bearerToken(credential: BrokerCredential | undefined): string {
  const token = credential?.accessToken.trim()
  if (credential?.broker !== ALPACA_BROKER_ID || !token) throw new BrokerCredentialMissingError()
  return token
}

export type AlpacaRequestInit = {
  accountId?: string
  body?: JsonObject
  method?: 'DELETE' | 'GET' | 'PATCH' | 'POST'
  signal?: AbortSignal
}

function combinedSignal(callerSignal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ALPACA_REQUEST_TIMEOUT_MS)
  return callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout
}

/**
 * Send one authenticated Alpaca Trading API v2 request through `BROKER_GATE` without retries.
 *
 * Error boundary:
 * - Definite HTTP 4xx (except 408 Request Timeout) -> `AlpacaApiError`
 * - HTTP 5xx, 408 timeout, network/abort failures, or unreadable 2xx bodies -> `AlpacaApiAmbiguousError`
 */
export async function alpacaRequest(
  env: AppEnv,
  path: string,
  init: AlpacaRequestInit = {},
  credential?: BrokerCredential,
): Promise<JsonValue> {
  return sendAlpacaRequest(env, alpacaApiBase(env), validatedApiPath(path), path, init, credential)
}

/**
 * Send one authenticated GET request to Alpaca's Market Data API (`data.alpaca.markets`) using
 * the caller's own Alpaca OAuth bearer token.
 */
export async function alpacaDataRequest(
  env: AppEnv,
  path: string,
  init: Pick<AlpacaRequestInit, 'signal'> = {},
  credential?: BrokerCredential,
): Promise<JsonValue> {
  return sendAlpacaRequest(
    env,
    alpacaDataApiBase(env),
    validatedDataPath(path),
    path,
    { accountId: 'market-data', method: 'GET', signal: init.signal },
    credential,
  )
}

async function sendAlpacaRequest(
  env: AppEnv,
  base: string,
  endpoint: string,
  path: string,
  init: AlpacaRequestInit,
  credential?: BrokerCredential,
): Promise<JsonValue> {
  // Check the caller credential before touching the coordinator or network.
  const token = bearerToken(credential)
  const gate = requestGate(env, init.accountId)

  if (init.signal?.aborted) throw new AlpacaApiAmbiguousError('no-response', endpoint)
  await gate.acquire()
  // Re-check after waiting on the gate so an expired submission deadline never sends late.
  if (init.signal?.aborted) throw new AlpacaApiAmbiguousError('no-response', endpoint)

  const headers = new Headers({
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
    'User-Agent': USER_AGENT,
  })
  const requestInit: RequestInit = {
    headers,
    method: init.method ?? 'GET',
    redirect: 'error',
    signal: combinedSignal(init.signal),
  }
  if (init.body !== undefined) {
    headers.set('Content-Type', 'application/json')
    requestInit.body = JSON.stringify(init.body)
  }

  let response: Response
  try {
    response = await fetch(`${base}${path}`, requestInit)
  } catch {
    throw new AlpacaApiAmbiguousError('no-response', endpoint)
  }

  if (!response.ok) {
    await response.body?.cancel()
    if (response.status >= 400 && response.status < 500 && response.status !== 408) {
      throw new AlpacaApiError(response.status, endpoint)
    }
    throw new AlpacaApiAmbiguousError(String(response.status), endpoint, response.status)
  }

  if (response.status === 204) {
    await response.body?.cancel()
    return null
  }

  try {
    return await readBoundedJson(response, MAX_ALPACA_RESPONSE_BYTES, 'AlpacaApi')
  } catch {
    throw new AlpacaApiAmbiguousError('unreadable-response', endpoint)
  }
}
