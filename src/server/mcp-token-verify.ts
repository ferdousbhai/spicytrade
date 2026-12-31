import { createLocalJWKSet, errors, jwtVerify, type JWTPayload } from 'jose'
import { z } from 'zod'

/** Isolate-local TTL for better-auth's signing JWKS; unknown `kid` triggers immediate refresh. */
export const JWKS_CACHE_TTL_MS = 5 * 60_000

/** Cooldown after an unknown-key refresh still misses, preventing invalid-`kid` D1 floods. */
export const JWKS_MISS_COOLDOWN_MS = 10_000

const JwksSchema = z.object({ keys: z.array(z.record(z.string(), z.unknown())).min(1) })

const ClaimsSchema = z.object({
  /** The OAuth client that owns this grant; verified against `oauthConsent` so revocation is immediate. */
  azp: z.string().min(1).optional(),
  /**
   * Proof-of-possession confirmation. spicytrade issues plain bearer tokens and implements no DPoP
   * check, so a token that carries one is refused rather than accepted as a bearer: honouring
   * half of a sender-constrained token is weaker than the constraint promised.
   */
  cnf: z.unknown().optional(),
  sub: z.string().min(1),
})

type McpAccessTokenClaims = z.infer<typeof ClaimsSchema>

class McpTokenVerificationError extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'McpTokenVerificationError'
  }
}

/**
 * Just the JWKS endpoint. Naming the slice keeps this independent of the rest of the auth
 * instance and lets a test hand in a key set without building one.
 */
type JwksReader = { api: { getJwks: () => Promise<{ keys: unknown[] }> } }

type LocalJwks = ReturnType<typeof createLocalJWKSet>

type CachedJwksState = {
  expiresAt: number
  inFlight?: Promise<LocalJwks>
  keys?: LocalJwks
  lastMissRefreshAt: number
}

const jwksStates = new WeakMap<JwksReader, CachedJwksState>()

function stateFor(auth: JwksReader): CachedJwksState {
  let state = jwksStates.get(auth)
  if (!state) {
    state = { expiresAt: 0, lastMissRefreshAt: 0 }
    jwksStates.set(auth, state)
  }
  return state
}

async function fetchLocalJwks(auth: JwksReader, state: CachedJwksState): Promise<LocalJwks> {
  if (state.inFlight) return state.inFlight
  const loading = (async () => {
    const jwks = JwksSchema.parse(await auth.api.getJwks())
    // SAFETY: `JwksSchema` has already established that this is an object with a non-empty `keys`
    // array, which is the shape `createLocalJWKSet` documents; jose validates each key itself.
    const keys = createLocalJWKSet(jwks as Parameters<typeof createLocalJWKSet>[0])
    state.keys = keys
    state.expiresAt = Date.now() + JWKS_CACHE_TTL_MS
    return keys
  })()
  state.inFlight = loading
  try {
    return await loading
  } finally {
    if (state.inFlight === loading) state.inFlight = undefined
  }
}

async function loadJwks(auth: JwksReader, forceRefresh: boolean): Promise<{ fromCache: boolean; keys: LocalJwks }> {
  const state = stateFor(auth)
  if (!forceRefresh && state.keys && state.expiresAt > Date.now()) {
    return { fromCache: true, keys: state.keys }
  }
  if (forceRefresh) {
    state.keys = undefined
    state.expiresAt = 0
  }
  return { fromCache: false, keys: await fetchLocalJwks(auth, state) }
}

/**
 * Verify an OAuth access token against this server's own signing keys, in process.
 *
 * `requireMcpAuth` verifies by fetching the published JWKS over HTTP. On Workers that URL is this
 * very Worker, and a Worker cannot reliably call itself: every verification failed with
 * `Jwks failed`, so a token the authorization flow had just issued authenticated nothing. The
 * whole point of the flow is the token, and it did not work.
 *
 * The keys are already here. `auth.api.getJwks()` is the same endpoint the published document
 * serves, called directly, so this verifies against exactly what a remote verifier would fetch
 * without leaving the isolate. The parsed key set is cached per auth runtime for 5 minutes and
 * refreshed immediately on an unknown `kid` so key rotation works without waiting for TTL expiry.
 * Issuer and audience are still checked, and the audience is the MCP resource, so a token minted
 * for something else that trusts the same issuer is refused.
 */
export async function verifyMcpAccessToken(
  auth: JwksReader,
  token: string,
  expected: { audience: readonly string[]; issuer: string },
): Promise<McpAccessTokenClaims> {
  const options = {
    audience: [...expected.audience],
    issuer: expected.issuer,
  }
  const loaded = await loadJwks(auth, false)
  let payload: JWTPayload
  try {
    ({ payload } = await jwtVerify(token, loaded.keys, options))
  } catch (error) {
    const state = stateFor(auth)
    const now = Date.now()
    if (!(error instanceof errors.JWKSNoMatchingKey)
      || !loaded.fromCache
      || (state.lastMissRefreshAt > 0 && now - state.lastMissRefreshAt < JWKS_MISS_COOLDOWN_MS)) {
      throw error
    }
    const refreshed = await loadJwks(auth, true)
    try {
      ({ payload } = await jwtVerify(token, refreshed.keys, options))
      state.lastMissRefreshAt = 0
    } catch (retryError) {
      if (retryError instanceof errors.JWKSNoMatchingKey) state.lastMissRefreshAt = Date.now()
      throw retryError
    }
  }
  const claims = ClaimsSchema.parse(payload)
  if (claims.cnf !== undefined) throw new McpTokenVerificationError('sender-constrained-token')
  return claims
}
