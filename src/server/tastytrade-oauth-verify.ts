import {
  createLocalJWKSet,
  decodeProtectedHeader,
  errors as joseErrors,
  jwtVerify,
  type JSONWebKeySet,
} from 'jose'
import { z } from 'zod'

import { readBoundedJson } from './bounded-response'
import { defineSeam } from './seam'
import { TASTYTRADE_REQUEST_TIMEOUT_MS, USER_AGENT } from './tastytrade'

/**
 * Direct verification of tastytrade OAuth 2.0 JWT access tokens (`at+jwt`) on `/mcp/tastytrade`.
 *
 * tastytrade publishes standard OpenID Connect discovery at
 * `https://api.tastytrade.com/.well-known/openid-configuration` (with PKCE `S256`,
 * `client_secret_basic`/`client_secret_post`, and `https://api.tastytrade.com/oauth/jwks`), and
 * signs its 15-minute access tokens with `typ: "at+jwt"`, `iss: "https://api.tastytrade.com"`,
 * and `aud: <client_id>` using the keys published at `jwks_uri`.
 *
 * Pointing RFC 9728 Protected Resource Metadata directly at `TASTYTRADE_OAUTH_ISSUER` lets a
 * remote MCP connector (Claude, Gemini) run OAuth directly against tastytrade with the user's
 * own personal OAuth app, so spicytrade never touches the OAuth callback, authorization code,
 * client secret, or refresh token. Only the verified 15-minute bearer access token crosses this
 * Worker per request, matching the per-request credential boundary of the local CLI.
 */
export const TASTYTRADE_OAUTH_ISSUER = 'https://api.tastytrade.com'
export const TASTYTRADE_AUTHORIZATION_ENDPOINT = 'https://my.tastytrade.com/auth.html'
export const TASTYTRADE_TOKEN_ENDPOINT = `${TASTYTRADE_OAUTH_ISSUER}/oauth/token`
export const TASTYTRADE_REVOCATION_ENDPOINT = `${TASTYTRADE_OAUTH_ISSUER}/oauth/revoke`
export const TASTYTRADE_JWKS_URL = `${TASTYTRADE_OAUTH_ISSUER}/oauth/jwks`

/**
 * Advertised in RFC 9728 metadata so remote clients request only the trading/read scopes a
 * personal tastytrade OAuth app supports rather than falling back to tastytrade's full OIDC
 * scope list (which includes `fdx` and `offline_access`).
 */
export const TASTYTRADE_OAUTH_SCOPES = ['read', 'trade'] as const

/** Algorithms advertised in tastytrade's `/.well-known/openid-configuration` and JWKS. */
const TASTYTRADE_TOKEN_ALGORITHMS = ['EdDSA', 'RS256'] as const

/**
 * Bounded parse budget for tastytrade's JWKS document. The live document holds two public keys
 * (~550 bytes); 64 KiB leaves roughly hundredfold headroom for key rotations while refusing a
 * runaway upstream body before buffering.
 */
const MAX_TASTYTRADE_JWKS_BYTES = 64_000

/**
 * Isolate JWKS cache lifetime: derived from tastytrade's 15-minute access token lifetime (900s),
 * balancing freshness against avoiding a remote JWKS fetch on every MCP tool call.
 */
const JWKS_CACHE_TTL_MS = 15 * 60_000

/**
 * Minimum spacing between forced key-rotation refetches on `ERR_JWKS_NO_MATCHING_KEY`. Matching
 * the one-minute rate-limit window ensures an unauthenticated caller flooding random `kid` values
 * cannot trigger more than one upstream JWKS fetch per minute per isolate.
 */
const JWKS_ROTATION_REFETCH_COOLDOWN_MS = 60_000

const JwksSchema = z.object({
  keys: z.array(z.looseObject({ kty: z.string().min(1) })).min(1),
})

const ProtectedHeaderSchema = z.looseObject({
  alg: z.enum(TASTYTRADE_TOKEN_ALGORITHMS),
  // RFC 9068 access-token type header: prevents an OIDC `id_token` (`typ: "JWT"`) from passing
  // as an access token even though both are signed by the same JWKS.
  typ: z.literal('at+jwt'),
})

const TastytradeClaimsSchema = z.looseObject({
  /** The user's own tastytrade OAuth client id; varies per user app so only presence is enforced. */
  aud: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  exp: z.number().int().positive(),
  scope: z.string().min(1),
  sub: z.string().min(1),
})

export type VerifiedTastytradeAccess = {
  /** Whether the verified token carries the `trade` scope; read-only grants omit order tools. */
  canTrade: boolean
}

export class TastytradeJwksUnavailableError extends Error {
  constructor(reason: string) {
    super(`TastytradeJwks:${reason}`)
    this.name = 'TastytradeJwksUnavailableError'
  }
}

export class TastytradeTokenVerificationError extends Error {
  constructor(reason: string) {
    super(`TastytradeToken:${reason}`)
    this.name = 'TastytradeTokenVerificationError'
  }
}

type JwksFetcher = () => Promise<JSONWebKeySet>

async function fetchTastytradeJwks(): Promise<JSONWebKeySet> {
  let response: Response
  try {
    response = await fetch(TASTYTRADE_JWKS_URL, {
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
      method: 'GET',
      signal: AbortSignal.timeout(TASTYTRADE_REQUEST_TIMEOUT_MS),
    })
  } catch {
    throw new TastytradeJwksUnavailableError('unreachable')
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new TastytradeJwksUnavailableError(`http-${response.status}`)
  }
  let payload
  try {
    payload = await readBoundedJson(response, MAX_TASTYTRADE_JWKS_BYTES, 'TastytradeJwks')
  } catch {
    throw new TastytradeJwksUnavailableError('invalid-json')
  }
  const parsed = JwksSchema.safeParse(payload)
  if (!parsed.success) throw new TastytradeJwksUnavailableError('invalid-jwks')
  // SAFETY: `JwksSchema` verified a non-empty `keys` array of JWK-shaped objects with string `kty`;
  // `jose`'s `createLocalJWKSet` validates each key's cryptographic parameters on use.
  return parsed.data as JSONWebKeySet
}

const jwksFetcherSeam = defineSeam<JwksFetcher>(() => fetchTastytradeJwks)

type CachedJwks = {
  fetchedAt: number
  keys: ReturnType<typeof createLocalJWKSet>
}

let cachedJwks: CachedJwks | undefined
let pendingJwksFetch: Promise<CachedJwks> | undefined

function loadJwks(nowMs: number, forceRefresh: boolean): Promise<CachedJwks> {
  if (!forceRefresh && cachedJwks && nowMs - cachedJwks.fetchedAt < JWKS_CACHE_TTL_MS) {
    return Promise.resolve(cachedJwks)
  }
  if (!pendingJwksFetch) {
    pendingJwksFetch = jwksFetcherSeam.current()()
      .then((jwks) => {
        const parsed = JwksSchema.safeParse(jwks)
        if (!parsed.success) throw new TastytradeJwksUnavailableError('invalid-jwks')
        // SAFETY: validated above to carry a non-empty `keys` array for `createLocalJWKSet`.
        const next: CachedJwks = { fetchedAt: nowMs, keys: createLocalJWKSet(parsed.data as JSONWebKeySet) }
        cachedJwks = next
        return next
      })
      .finally(() => {
        pendingJwksFetch = undefined
      })
  }
  return pendingJwksFetch
}

/** Test seam: replace the upstream JWKS fetch and drop any isolate-cached keys. */
export function setTastytradeJwksFetcher(fetcher: JwksFetcher): void {
  cachedJwks = undefined
  pendingJwksFetch = undefined
  jwksFetcherSeam.set(fetcher)
}

/** Test seam: restore the production JWKS fetch and drop any isolate-cached keys. */
export function resetTastytradeJwksFetcher(): void {
  cachedJwks = undefined
  pendingJwksFetch = undefined
  jwksFetcherSeam.reset()
}

/**
 * Pre-validates the JWT protected header before touching the JWKS cache so malformed strings,
 * minted `spice_` tokens, better-auth JWTs (`typ: "JWT"`), or wrong-algorithm tokens fail closed
 * locally without triggering an upstream JWKS fetch.
 */
function assertTastytradeAccessHeader(token: string): void {
  let header
  try {
    header = decodeProtectedHeader(token)
  } catch {
    throw new TastytradeTokenVerificationError('malformed-jwt')
  }
  if (!ProtectedHeaderSchema.safeParse(header).success) {
    throw new TastytradeTokenVerificationError('invalid-header')
  }
}

async function verifyWithKeySet(token: string, keys: ReturnType<typeof createLocalJWKSet>, nowMs: number) {
  return jwtVerify(token, keys, {
    algorithms: [...TASTYTRADE_TOKEN_ALGORITHMS],
    currentDate: new Date(nowMs),
    issuer: TASTYTRADE_OAUTH_ISSUER,
    typ: 'at+jwt',
  })
}

/**
 * Verifies a tastytrade OAuth 2.0 `at+jwt` access token against tastytrade's published JWKS.
 * Never logs or returns raw claims (`sub`, `aud`, or `scope` — which includes account identifiers).
 */
export async function verifyTastytradeAccessToken(
  token: string,
  nowMs = Date.now(),
): Promise<VerifiedTastytradeAccess> {
  assertTastytradeAccessHeader(token)
  const initial = await loadJwks(nowMs, false)
  let payload
  try {
    ({ payload } = await verifyWithKeySet(token, initial.keys, nowMs))
  } catch (error) {
    if (error instanceof joseErrors.JWKSNoMatchingKey && nowMs - initial.fetchedAt >= JWKS_ROTATION_REFETCH_COOLDOWN_MS) {
      const refreshed = await loadJwks(nowMs, true)
      ;({ payload } = await verifyWithKeySet(token, refreshed.keys, nowMs))
    } else {
      throw error
    }
  }
  // Explicit sender-constraint check so `cnf` is refused with a dedicated error even if present.
  if (payload.cnf !== undefined) throw new TastytradeTokenVerificationError('sender-constrained-token')
  const parsed = TastytradeClaimsSchema.safeParse(payload)
  if (!parsed.success) throw new TastytradeTokenVerificationError('invalid-claims')
  const scopes = new Set(parsed.data.scope.trim().split(/\s+/).filter(Boolean))
  if (!scopes.has('read')) throw new TastytradeTokenVerificationError('missing-read-scope')
  return { canTrade: scopes.has('trade') }
}

/** RFC 9728 Protected Resource Metadata document for `/mcp/tastytrade`. */
export function tastytradeProtectedResourceMetadata(resource: string, authorizationServer: string) {
  return {
    authorization_servers: [authorizationServer],
    bearer_methods_supported: ['header'],
    resource,
    scopes_supported: [...TASTYTRADE_OAUTH_SCOPES],
  } as const
}

/**
 * Static RFC 8414 Authorization Server Metadata for `/mcp/tastytrade`.
 *
 * Supplies the RFC 8414 document and `grant_types_supported` that `https://api.tastytrade.com`
 * omits, while pointing every interactive and token endpoint directly at tastytrade. Omitting
 * `registration_endpoint` signals static client credentials ("Your own OAuth client" in Claude,
 * Additional settings Client ID/Secret in Gemini).
 */
export function tastytradeAuthorizationServerMetadata(issuer: string) {
  return {
    authorization_endpoint: TASTYTRADE_AUTHORIZATION_ENDPOINT,
    code_challenge_methods_supported: ['S256'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    issuer,
    jwks_uri: TASTYTRADE_JWKS_URL,
    response_modes_supported: ['query'],
    response_types_supported: ['code'],
    revocation_endpoint: TASTYTRADE_REVOCATION_ENDPOINT,
    scopes_supported: [...TASTYTRADE_OAUTH_SCOPES],
    token_endpoint: TASTYTRADE_TOKEN_ENDPOINT,
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
  } as const
}
