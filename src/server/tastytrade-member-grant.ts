import { z } from 'zod'

import { sha256Base64Url } from './digest'
import { type AppEnv } from './env'
import { readBoundedJson } from './bounded-response'
import { apiBase, TASTYTRADE_REQUEST_TIMEOUT_MS, USER_AGENT } from './tastytrade'

// A named budget for the buffered parse of one OAuth token response. The real response is a handful
// of short fields, a few KB with a JWT access token; about a hundredfold headroom means a longer
// token never trips it, while a runaway or hostile body is still refused before it is buffered.
const MAX_TASTYTRADE_AUTH_RESPONSE_BYTES = 256_000

/** Leave a 60s safety margin before tastytrade's 15-minute access token expiry when caching. */
export const MEMBER_ACCESS_TOKEN_CACHE_MARGIN_MS = 60_000
/** Bounds isolate memory for per-refresh-token access token caching across active callers. */
export const MAX_MEMBER_ACCESS_TOKEN_CACHE_ENTRIES = 64

/*
 * Token requests on a member's behalf, under spicytrade's tastytrade OAuth app.
 *
 * Deliberately apart from the market lane in `tastytrade.ts` (`laneClient`, `marketTokens`), which spends
 * the Worker's own market-data grant (`TASTYTRADE_CLIENT_SECRET` / `TASTYTRADE_REFRESH_TOKEN`),
 * which is reachable from exactly one line behind a non-account-path check. This module never
 * reads either binding and never writes credentials to durable storage. Minted short-lived access
 * tokens may be reused in isolate memory strictly under the SHA-256 digest of
 * `(apiBase, clientSecret, refreshToken)` (bounded LRU, evicted on revocation and 60s before expiry)
 * so repeated refreshes from one caller avoid hammering `/oauth/token` while remaining completely
 * isolated per credential.
 */

type CachedMemberAccess = {
  accessToken: string
  expiresAt: number
}

const accessTokenCache = new Map<string, CachedMemberAccess>()
const inFlightRefreshes = new Map<string, Promise<CachedMemberAccess>>()

export function clearMemberAccessTokenCache(): void {
  accessTokenCache.clear()
  inFlightRefreshes.clear()
}

function refreshCacheKey(env: AppEnv, clientSecret: string, refreshToken: string): Promise<string> {
  return sha256Base64Url(`${apiBase(env)}\0${clientSecret}\0${refreshToken}`)
}

function storeCachedAccess(key: string, entry: CachedMemberAccess, nowMs: number): void {
  accessTokenCache.delete(key)
  if (accessTokenCache.size >= MAX_MEMBER_ACCESS_TOKEN_CACHE_ENTRIES) {
    for (const [candidateKey, candidate] of accessTokenCache) {
      if (candidate.expiresAt - nowMs <= MEMBER_ACCESS_TOKEN_CACHE_MARGIN_MS) {
        accessTokenCache.delete(candidateKey)
      }
    }
  }
  while (accessTokenCache.size >= MAX_MEMBER_ACCESS_TOKEN_CACHE_ENTRIES) {
    const oldest = accessTokenCache.keys().next().value
    if (oldest === undefined) break
    accessTokenCache.delete(oldest)
  }
  accessTokenCache.set(key, entry)
}

const GRANT_FAILURE_NAMES = {
  'invalid-response': 'TastytradeMemberGrantInvalidResponse',
  refused: 'TastytradeMemberGrantRefused',
  unreachable: 'TastytradeMemberGrantUnreachable',
} as const

type TastytradeMemberGrantFailure = keyof typeof GRANT_FAILURE_NAMES

/**
 * A refused, unreachable, or unreadable token request. The name says which, because a failure
 * log records only the name; tastytrade's status, for a refusal, is kept for the caller's
 * response. Never the body: a token endpoint's body can echo credential material.
 */
export class TastytradeMemberGrantError extends Error {
  readonly reason: TastytradeMemberGrantFailure
  readonly status?: number

  constructor(reason: TastytradeMemberGrantFailure, status?: number) {
    super(`TastytradeMemberGrant:${reason}`)
    this.name = GRANT_FAILURE_NAMES[reason]
    this.reason = reason
    if (status !== undefined) this.status = status
  }
}

// Other fields (`id_token` under `openid`, `scope`) may accompany these; only these are relied on.
const AccessGrantSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
})

const CodeGrantSchema = AccessGrantSchema.extend({
  refresh_token: z.string().min(1),
  scope: z.string().optional(),
})

/** One token request, parsed at the boundary against the grant it is expected to return. */
async function tokenRequest<T>(env: AppEnv, body: Record<string, string>, schema: z.ZodType<T>): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${apiBase(env)}/oauth/token`, {
      body: JSON.stringify(body),
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
      },
      method: 'POST',
      signal: AbortSignal.timeout(TASTYTRADE_REQUEST_TIMEOUT_MS),
    })
  } catch {
    throw new TastytradeMemberGrantError('unreachable')
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new TastytradeMemberGrantError('refused', response.status)
  }
  let payload
  try {
    payload = await readBoundedJson(response, MAX_TASTYTRADE_AUTH_RESPONSE_BYTES, 'TastytradeMemberGrant')
  } catch {
    throw new TastytradeMemberGrantError('invalid-response')
  }
  const parsed = schema.safeParse(payload)
  if (!parsed.success) throw new TastytradeMemberGrantError('invalid-response')
  return parsed.data
}

/**
 * Redeem an authorization code for the member's refresh token. The access token that comes
 * with it is dropped: the member's `spicytrade mcp` mints its own on first use, and returning one here would
 * be a second credential in a response that already carries the permanent one.
 *
 * The encoding is assumed from the refresh grant, which tastytrade accepts as JSON; its
 * documentation does not show the code grant's body, so confirm this against the sandbox.
 */
export async function exchangeTastytradeAuthorizationCode(
  env: AppEnv,
  grant: { clientId: string; clientSecret: string; code: string; redirectUri: string },
): Promise<string> {
  const issued = await exchangeTastytradeAuthorizationCodeGrant(env, grant)
  return issued.refreshToken
}

export type TastytradeCodeGrant = {
  accessToken: string
  expiresIn: number
  refreshToken: string
  scope?: string
}

/**
 * Redeem an authorization code for both the initial 15-minute access token and the long-lived
 * refresh token, used by the stateless `/oauth/tastytrade/token` bridge so the caller receives
 * its first `at+jwt` immediately without a second round-trip. Nothing is persisted here.
 */
export async function exchangeTastytradeAuthorizationCodeGrant(
  env: AppEnv,
  grant: { clientId: string; clientSecret: string; code: string; redirectUri: string },
): Promise<TastytradeCodeGrant> {
  const issued = await tokenRequest(env, {
    client_id: grant.clientId,
    client_secret: grant.clientSecret,
    code: grant.code,
    grant_type: 'authorization_code',
    redirect_uri: grant.redirectUri,
  }, CodeGrantSchema)
  const result: TastytradeCodeGrant = {
    accessToken: issued.access_token,
    expiresIn: issued.expires_in,
    refreshToken: issued.refresh_token,
  }
  if (issued.scope !== undefined) result.scope = issued.scope
  return result
}

/**
 * Best-effort RFC 7009 revocation forwarded to tastytrade when a remote MCP client revokes its
 * encrypted refresh token. Evicts any isolate-cached access token for that refresh token and
 * never echoes provider bodies or credential material.
 */
export async function revokeTastytradeRefreshToken(
  env: AppEnv,
  grant: { clientId: string; clientSecret: string; refreshToken: string },
): Promise<void> {
  const key = await refreshCacheKey(env, grant.clientSecret, grant.refreshToken)
  accessTokenCache.delete(key)
  try {
    const response = await fetch(`${apiBase(env)}/oauth/revoke`, {
      body: JSON.stringify({
        client_id: grant.clientId,
        client_secret: grant.clientSecret,
        token: grant.refreshToken,
        token_type_hint: 'refresh_token',
      }),
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
      },
      method: 'POST',
      signal: AbortSignal.timeout(TASTYTRADE_REQUEST_TIMEOUT_MS),
    })
    await response.body?.cancel()
  } catch {
    // RFC 7009 §2.2: revocation endpoints answer 200 regardless of upstream state; errors are
    // swallowed here after cancelling any response stream.
  }
}

/**
 * Mint a 15-minute access token from a member's refresh token and the app's client secret.
 * Reuses a valid isolate-cached access token keyed by the SHA-256 digest of `(apiBase,
 * clientSecret, refreshToken)` until 60 seconds before expiry, keeping remaining `expiresIn`
 * honest while avoiding redundant `/oauth/token` calls and preserving downstream chain cache hits.
 */
export async function refreshTastytradeMemberAccess(
  env: AppEnv,
  grant: { clientSecret: string; refreshToken: string },
): Promise<{ accessToken: string; expiresIn: number }> {
  const key = await refreshCacheKey(env, grant.clientSecret, grant.refreshToken)
  const nowMs = Date.now()
  const cached = accessTokenCache.get(key)
  if (cached) {
    const remainingMs = cached.expiresAt - nowMs
    if (remainingMs > MEMBER_ACCESS_TOKEN_CACHE_MARGIN_MS) {
      accessTokenCache.delete(key)
      accessTokenCache.set(key, cached)
      return {
        accessToken: cached.accessToken,
        expiresIn: Math.max(1, Math.floor(remainingMs / 1_000)),
      }
    }
    accessTokenCache.delete(key)
  }

  const pending = inFlightRefreshes.get(key)
  if (pending) {
    const resolved = await pending
    return {
      accessToken: resolved.accessToken,
      expiresIn: Math.max(1, Math.floor((resolved.expiresAt - Date.now()) / 1_000)),
    }
  }

  const loading = (async (): Promise<CachedMemberAccess> => {
    const issued = await tokenRequest(env, {
      client_secret: grant.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: grant.refreshToken,
    }, AccessGrantSchema)
    const mintedAt = Date.now()
    const entry: CachedMemberAccess = {
      accessToken: issued.access_token,
      expiresAt: mintedAt + issued.expires_in * 1_000,
    }
    if (issued.expires_in * 1_000 > MEMBER_ACCESS_TOKEN_CACHE_MARGIN_MS) {
      storeCachedAccess(key, entry, mintedAt)
    }
    return entry
  })()
  inFlightRefreshes.set(key, loading)
  try {
    const entry = await loading
    return {
      accessToken: entry.accessToken,
      expiresIn: Math.max(1, Math.round((entry.expiresAt - Date.now()) / 1_000)),
    }
  } finally {
    if (inFlightRefreshes.get(key) === loading) inFlightRefreshes.delete(key)
  }
}
