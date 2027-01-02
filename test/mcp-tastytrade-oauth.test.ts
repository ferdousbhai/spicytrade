import { createHash } from 'node:crypto'
import { makeSignature } from 'better-auth/crypto'
import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet, type JWTPayload } from 'jose'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { type JsonObject } from '../src/domain/json-payload'

import {
  getAuthRuntime,
  handleWellKnownDiscovery,
  mcpTastytradeResourceIdentifier,
  tastytradeOAuthDiscoveryIssuer,
} from '../src/server/auth'
import {
  TASTYTRADE_OAUTH_AUTHORIZE_PATH,
  TASTYTRADE_OAUTH_REGISTER_PATH,
  TASTYTRADE_OAUTH_REVOKE_PATH,
  TASTYTRADE_OAUTH_TOKEN_PATH,
} from '../src/server/auth-constants'
import { tastytradeCallback } from '../src/server/broker-consents'
import { linkBrokerSubject } from '../src/server/broker-subject-links'
import { type BrokerCredential } from '../src/server/broker-credential'
import { type AppEnv } from '../src/server/env'
import { handleMcpRequest } from '../src/server/mcp'
import { resetBrokerApi, setBrokerApi } from '../src/server/tastytrade'
import { handleTastytradeOAuthRequest, TASTYTRADE_MCP_STATE_PREFIX } from '../src/server/tastytrade-oauth-bridge'
import {
  resetTastytradeJwksFetcher,
  setTastytradeJwksFetcher,
  TASTYTRADE_AUTHORIZATION_ENDPOINT,
  TASTYTRADE_JWKS_URL,
  TASTYTRADE_OAUTH_ISSUER,
  TastytradeJwksUnavailableError,
  verifyTastytradeAccessToken,
} from '../src/server/tastytrade-oauth-verify'
import { stubBroker, tastytradeBalances } from './broker-stub'
import { executionContext, mcpPayload, TOOLS_LIST } from './mcp-harness'
import { migrationStore, seedMember, type SqliteD1Store } from './sqlite-d1'

const BASE_URL = 'https://spicy.trade'
const TASTYTRADE_URL = `${BASE_URL}/mcp/tastytrade`
const TASTYTRADE_PRM_URL = `${BASE_URL}/.well-known/oauth-protected-resource/mcp/tastytrade`

type SigningMaterial = {
  alg: 'EdDSA' | 'RS256'
  jwk: JSONWebKeySet['keys'][number]
  kid: string
  privateKey: CryptoKey
}

async function createSigningMaterial(alg: 'EdDSA' | 'RS256', kid: string): Promise<SigningMaterial> {
  const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true })
  const exported = await exportJWK(publicKey)
  return {
    alg,
    jwk: { ...exported, alg, kid, use: 'sig' },
    kid,
    privateKey,
  }
}

type TokenOverrides = {
  aud?: string | null
  cnf?: Record<string, string>
  exp?: number | null
  iss?: string
  scope?: string | null
  sub?: string | null
  typ?: string
}

async function signTastytradeToken(
  material: SigningMaterial,
  overrides: TokenOverrides = {},
  nowSec = Math.floor(Date.now() / 1_000),
): Promise<string> {
  const claims: JWTPayload = {}
  if (overrides.aud !== null) claims.aud = overrides.aud ?? 'user-personal-client-id'
  if (overrides.scope !== null) claims.scope = overrides.scope ?? 'read trade accounts:5WW00001:owner'
  if (overrides.sub !== null) claims.sub = overrides.sub ?? 'tt-user-42'
  if (overrides.cnf !== undefined) claims.cnf = overrides.cnf

  const builder = new SignJWT(claims)
    .setProtectedHeader({ alg: material.alg, kid: material.kid, typ: overrides.typ ?? 'at+jwt' })
    .setIssuer(overrides.iss ?? TASTYTRADE_OAUTH_ISSUER)
    .setIssuedAt(nowSec)
  if (overrides.exp !== null) {
    builder.setExpirationTime(overrides.exp ?? nowSec + 900)
  }
  return builder.sign(material.privateKey)
}

function tastytradeMcpRequest(
  body: JsonObject,
  token?: string,
  extraHeaders?: Record<string, string>,
): Request {
  const headers = new Headers({
    Accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    ...extraHeaders,
  })
  if (token !== undefined) headers.set('Authorization', `Bearer ${token}`)
  return new Request(TASTYTRADE_URL, {
    body: JSON.stringify(body),
    headers,
    method: 'POST',
  })
}

let store: SqliteD1Store
let env: AppEnv
let edKey1: SigningMaterial
let edKey2: SigningMaterial
let rsaKey: SigningMaterial

async function signedSessionCookie(userId: string): Promise<string> {
  const { auth } = await getAuthRuntime(env)
  const ctx = await auth.$context
  const session = await ctx.internalAdapter.createSession(userId)
  const signature = await makeSignature(session.token, String(env.BETTER_AUTH_SECRET))
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${session.token}.${signature}`)}`
}

beforeAll(async () => {
  store = await migrationStore()
  env = {
    AUTH_BASE_URL: BASE_URL,
    BETTER_AUTH_SECRET: 'test-secret-that-is-long-enough-32',
    DB: store.database,
    GOOGLE_CLIENT_ID: 'google-client-id',
    GOOGLE_CLIENT_SECRET: { get: async () => 'google-client-secret' },
    TASTYTRADE_OAUTH_CLIENT_ID: '4053389c-831d-47b1-9001-b21c6ad9e2f0',
    TASTYTRADE_OAUTH_CLIENT_SECRET: { get: async () => 'spice-oauth-app-secret' },
  }
  ;[edKey1, edKey2, rsaKey] = await Promise.all([
    createSigningMaterial('EdDSA', 'tt-ed-1'),
    createSigningMaterial('EdDSA', 'tt-ed-2'),
    createSigningMaterial('RS256', 'tt-rsa-1'),
  ])
})

afterAll(() => store.close())

afterEach(() => {
  resetTastytradeJwksFetcher()
  resetBrokerApi()
  vi.restoreAllMocks()
})

describe('Direct tastytrade OAuth discovery (RFC 9728 + RFC 8414)', () => {
  it('publishes PRM and RFC 8414 metadata advertising spicytrade\'s 1-click OAuth 2.1 bridge endpoints', async () => {
    const discoveryIssuer = tastytradeOAuthDiscoveryIssuer(BASE_URL)
    const response = await handleWellKnownDiscovery(new Request(TASTYTRADE_PRM_URL), { AUTH_BASE_URL: BASE_URL })
    expect(response?.status).toBe(200)
    expect(response?.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(response?.headers.get('Cache-Control')).toBe('no-store')
    const metadata = z.object({
      authorization_servers: z.array(z.string()),
      bearer_methods_supported: z.array(z.string()),
      resource: z.string(),
      scopes_supported: z.array(z.string()),
    }).parse(await response!.json())
    expect(metadata).toEqual({
      authorization_servers: [discoveryIssuer],
      bearer_methods_supported: ['header'],
      resource: mcpTastytradeResourceIdentifier(BASE_URL),
      scopes_supported: ['read', 'trade'],
    })

    for (const asmPath of [
      '/.well-known/oauth-authorization-server/oauth/tastytrade',
      '/.well-known/openid-configuration/oauth/tastytrade',
      '/oauth/tastytrade/.well-known/oauth-authorization-server',
      '/oauth/tastytrade/.well-known/openid-configuration',
    ]) {
      const asmResponse = await handleWellKnownDiscovery(new Request(`${BASE_URL}${asmPath}`), { AUTH_BASE_URL: BASE_URL })
      expect(asmResponse?.status).toBe(200)
      expect(asmResponse?.headers.get('Access-Control-Allow-Origin')).toBe('*')
      const asm = z.looseObject({
        authorization_endpoint: z.string(),
        code_challenge_methods_supported: z.array(z.string()),
        grant_types_supported: z.array(z.string()),
        issuer: z.string(),
        jwks_uri: z.string(),
        registration_endpoint: z.string(),
        response_types_supported: z.array(z.string()),
        revocation_endpoint: z.string(),
        scopes_supported: z.array(z.string()),
        token_endpoint: z.string(),
        token_endpoint_auth_methods_supported: z.array(z.string()),
      }).parse(await asmResponse!.json())
      expect(asm).toEqual({
        authorization_endpoint: `${BASE_URL}${TASTYTRADE_OAUTH_AUTHORIZE_PATH}`,
        code_challenge_methods_supported: ['S256'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        issuer: discoveryIssuer,
        jwks_uri: TASTYTRADE_JWKS_URL,
        registration_endpoint: `${BASE_URL}${TASTYTRADE_OAUTH_REGISTER_PATH}`,
        response_modes_supported: ['query'],
        response_types_supported: ['code'],
        revocation_endpoint: `${BASE_URL}${TASTYTRADE_OAUTH_REVOKE_PATH}`,
        scopes_supported: ['read', 'trade'],
        token_endpoint: `${BASE_URL}${TASTYTRADE_OAUTH_TOKEN_PATH}`,
        token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
      })
      expect(asm).not.toHaveProperty('dpop_signing_alg_values_supported')
    }

    const head = await handleWellKnownDiscovery(new Request(TASTYTRADE_PRM_URL, { method: 'HEAD' }), { AUTH_BASE_URL: BASE_URL })
    expect(head?.status).toBe(200)
    expect(head?.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(await head?.text()).toBe('')

    const preflight = await handleWellKnownDiscovery(new Request(TASTYTRADE_PRM_URL, { method: 'OPTIONS' }), { AUTH_BASE_URL: BASE_URL })
    expect(preflight?.status).toBe(204)
    expect(preflight?.headers.get('Access-Control-Allow-Origin')).toBe('*')

    const post = await handleWellKnownDiscovery(new Request(TASTYTRADE_PRM_URL, { method: 'POST' }), { AUTH_BASE_URL: BASE_URL })
    expect(post?.status).toBe(405)
  })

  it('fails closed with 503 when AUTH_BASE_URL is missing', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const response = await handleWellKnownDiscovery(new Request(TASTYTRADE_PRM_URL), {})
    expect(response?.status).toBe(503)
    expect(logged).toHaveBeenCalledWith('AuthDiscoveryUnavailable', 'AuthBaseUrlMissing')
  })
})

describe('Tastytrade at+jwt verification and JWKS caching', () => {
  it('verifies EdDSA and RS256 at+jwt tokens, caches JWKS, and handles key rotation with cooldown', async () => {
    let activeKeys: JSONWebKeySet = { keys: [edKey1.jwk, rsaKey.jwk] }
    const fetcher = vi.fn(async () => activeKeys)
    setTastytradeJwksFetcher(fetcher)

    const t0 = 1_800_000_000_000
    const nowSec = Math.floor(t0 / 1_000)

    const edToken = await signTastytradeToken(edKey1, {}, nowSec)
    await expect(verifyTastytradeAccessToken(edToken, t0)).resolves.toEqual({ canTrade: true, subject: 'tt-user-42' })
    expect(fetcher).toHaveBeenCalledTimes(1)

    // Second call uses the isolate cache; RS256 works against the same cached key set.
    const rsaReadOnly = await signTastytradeToken(rsaKey, { scope: 'read' }, nowSec)
    await expect(verifyTastytradeAccessToken(rsaReadOnly, t0 + 1_000)).resolves.toEqual({ canTrade: false, subject: 'tt-user-42' })
    expect(fetcher).toHaveBeenCalledTimes(1)

    // Unknown kid inside the 60s rotation cooldown is refused without fetching JWKS again.
    const rotatedToken = await signTastytradeToken(edKey2, {}, nowSec)
    await expect(verifyTastytradeAccessToken(rotatedToken, t0 + 10_000)).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(1)

    // After the 60s cooldown, key rotation refreshes JWKS once and verifies the new kid.
    activeKeys = { keys: [edKey1.jwk, edKey2.jwk, rsaKey.jwk] }
    await expect(verifyTastytradeAccessToken(rotatedToken, t0 + 61_000)).resolves.toEqual({ canTrade: true, subject: 'tt-user-42' })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('rejects non-access tokens before touching JWKS, and enforces issuer, expiry, scope, and cnf', async () => {
    const fetcher = vi.fn(async (): Promise<JSONWebKeySet> => ({ keys: [edKey1.jwk] }))
    setTastytradeJwksFetcher(fetcher)
    const nowMs = 1_800_000_000_000
    const nowSec = Math.floor(nowMs / 1_000)

    // Malformed strings, minted tokens, and OIDC id_tokens (`typ: "JWT"`) fail before JWKS fetch.
    await expect(verifyTastytradeAccessToken('spice_0000000000000000_secret', nowMs)).rejects.toThrow('malformed-jwt')
    const idToken = await signTastytradeToken(edKey1, { typ: 'JWT' }, nowSec)
    await expect(verifyTastytradeAccessToken(idToken, nowMs)).rejects.toThrow('invalid-header')
    expect(fetcher).not.toHaveBeenCalled()

    // Expired, wrong issuer, missing read scope, missing exp, missing aud, and DPoP cnf are rejected.
    const expired = await signTastytradeToken(edKey1, { exp: nowSec - 10 }, nowSec - 910)
    await expect(verifyTastytradeAccessToken(expired, nowMs)).rejects.toThrow()

    const wrongIssuer = await signTastytradeToken(edKey1, { iss: 'https://evil.example' }, nowSec)
    await expect(verifyTastytradeAccessToken(wrongIssuer, nowMs)).rejects.toThrow()

    const openidOnly = await signTastytradeToken(edKey1, { scope: 'openid' }, nowSec)
    await expect(verifyTastytradeAccessToken(openidOnly, nowMs)).rejects.toThrow('missing-read-scope')

    const noExp = await signTastytradeToken(edKey1, { exp: null }, nowSec)
    await expect(verifyTastytradeAccessToken(noExp, nowMs)).rejects.toThrow('invalid-claims')

    const noAud = await signTastytradeToken(edKey1, { aud: null }, nowSec)
    await expect(verifyTastytradeAccessToken(noAud, nowMs)).rejects.toThrow('invalid-claims')

    const dpopBound = await signTastytradeToken(edKey1, { cnf: { jkt: 'thumbprint' } }, nowSec)
    await expect(verifyTastytradeAccessToken(dpopBound, nowMs)).rejects.toThrow('sender-constrained-token')
  })
})

describe('/mcp/tastytrade endpoint behavior and isolation', () => {
  it('challenges unauthenticated callers and faulty JWKS lookups with RFC 9728 metadata, never leaking token material', async () => {
    const unauth = await handleMcpRequest(tastytradeMcpRequest(TOOLS_LIST), env, executionContext)
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get('Cache-Control')).toBe('no-store')
    expect(unauth.headers.get('WWW-Authenticate')).toContain(`resource_metadata="${TASTYTRADE_PRM_URL}"`)

    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    setTastytradeJwksFetcher(async () => {
      throw new TastytradeJwksUnavailableError('unreachable')
    })
    const accessToken = await signTastytradeToken(edKey1, { scope: 'read trade accounts:SECRET999:owner', sub: 'secret-sub-999' })
    const unavailable = await handleMcpRequest(tastytradeMcpRequest(TOOLS_LIST, accessToken), env, executionContext)
    expect(unavailable.status).toBe(401)
    expect(unavailable.headers.get('WWW-Authenticate')).toContain('spicytrade could not verify this request.')
    expect(unavailable.headers.get('WWW-Authenticate')).toContain(`resource_metadata="${TASTYTRADE_PRM_URL}"`)
    expect(logged.mock.calls).toEqual([['McpTastytradeJwksUnavailable', 'TastytradeJwksUnavailableError']])
    expect(JSON.stringify(logged.mock.calls)).not.toContain('SECRET999')
    expect(JSON.stringify(logged.mock.calls)).not.toContain('secret-sub-999')
    expect(JSON.stringify(logged.mock.calls)).not.toContain(accessToken)
  })

  it('enforces Pro on /mcp/tastytrade (403 for unlinked or lapsed members), gives Pro trade callers order tools, and withholds orders from read-only grants', async () => {
    setTastytradeJwksFetcher(async () => ({ keys: [edKey1.jwk] }))
    const broker = stubBroker()
    setBrokerApi(broker)

    // 1. Unlinked direct tastytrade caller is rejected with 403 pro_required naming /pricing + 30-day free trial.
    const unlinkedTradeToken = await signTastytradeToken(edKey1, { scope: 'read trade accounts:5WW00001:owner', sub: 'tt-free-unlinked' })
    const unlinkedRes = await handleMcpRequest(tastytradeMcpRequest(TOOLS_LIST, unlinkedTradeToken), env, executionContext)
    expect(unlinkedRes.status).toBe(403)
    expect(unlinkedRes.headers.get('Cache-Control')).toBe('no-store')
    expect(await unlinkedRes.json()).toMatchObject({
      error: 'pro_required',
      message: expect.stringContaining('https://spicy.trade/pricing'),
    })
    expect(broker.resolveAccountNumber).not.toHaveBeenCalled()

    // 1b. Linked Free / canceled subscriber is also refused with 403 pro_required.
    seedMember(store, 'free-tt-member', 'free-tt@example.com')
    await store.database.prepare(
      `INSERT INTO member_subscriptions (user_id, plan, interval, status, trial_used, created_at, updated_at)
       VALUES ('free-tt-member', 'pro', 'month', 'canceled', 1, '2026-12-01T00:00:00Z', '2026-12-15T00:00:00Z')`,
    ).run()
    expect(await linkBrokerSubject(env, 'tastytrade', 'tt-lapsed-linked', 'free-tt-member')).toBe(true)
    const lapsedToken = await signTastytradeToken(edKey1, { scope: 'read trade accounts:5WW00001:owner', sub: 'tt-lapsed-linked' })
    const lapsedRes = await handleMcpRequest(tastytradeMcpRequest(TOOLS_LIST, lapsedToken), env, executionContext)
    expect(lapsedRes.status).toBe(403)
    const lapsedBody = z.object({ error: z.string(), message: z.string() }).parse(await lapsedRes.json())
    expect(lapsedBody.error).toBe('pro_required')
    expect(lapsedBody.message).toContain('30-day free trial')

    // 2. Linked Pro member with `read trade` scope gets all 9 tools including guarded order execution.
    seedMember(store, 'pro-tt-member', 'pro-tt@example.com')
    await store.database.prepare(
      `INSERT INTO member_subscriptions (user_id, plan, interval, status, trial_used, created_at, updated_at)
       VALUES ('pro-tt-member', 'pro', 'month', 'active', 1, '2026-12-25T00:00:00Z', '2026-12-25T00:00:00Z')`,
    ).run()
    expect(await linkBrokerSubject(env, 'tastytrade', 'tt-pro-linked', 'pro-tt-member')).toBe(true)

    const tradeToken = await signTastytradeToken(edKey1, { scope: 'read trade accounts:5WW00001:owner', sub: 'tt-pro-linked' })
    const tradeToolsPayload = await mcpPayload(await handleMcpRequest(tastytradeMcpRequest(TOOLS_LIST, tradeToken), env, executionContext))
    const tradeNames: string[] = tradeToolsPayload.result.tools.map((tool: { name: string }) => tool.name)
    expect([...tradeNames].sort()).toEqual([
      'manage_order', 'place_order', 'preview_order',
      'read_account', 'read_brief', 'read_market', 'read_options', 'research_symbol', 'search_symbols',
    ])
    for (const withheld of ['remember_symbols', 'record_catalysts', 'record_evidence', 'manage_watchlist']) {
      expect(tradeNames).not.toContain(withheld)
    }
    // Watchlist remains the public source-neutral index, never the owner provenance tool.
    const briefTool = tradeToolsPayload.result.tools.find((tool: { name: string }) => tool.name === 'read_brief')
    expect(JSON.stringify(briefTool?.description)).not.toContain('provenance')

    const initTrade = await mcpPayload(await handleMcpRequest(tastytradeMcpRequest({
      id: 2,
      jsonrpc: '2.0',
      method: 'initialize',
      params: { capabilities: {}, clientInfo: { name: 'claude-mobile', version: '1' }, protocolVersion: '2025-06-18' },
    }, tradeToken), env, executionContext))
    expect(initTrade.result.instructions).toContain('connected directly via OAuth')
    expect(initTrade.result.instructions.length).toBeLessThanOrEqual(1_500)

    // 3. Even on Pro, a read-only tastytrade grant (`scope: 'read'`) withholds order placement tools.
    const readOnlyToken = await signTastytradeToken(edKey1, { scope: 'read accounts:5WW00001:owner', sub: 'tt-pro-linked' })
    const readToolsPayload = await mcpPayload(await handleMcpRequest(tastytradeMcpRequest(TOOLS_LIST, readOnlyToken), env, executionContext))
    const readNames: string[] = readToolsPayload.result.tools.map((tool: { name: string }) => tool.name)
    expect([...readNames].sort()).toEqual([
      'read_account', 'read_brief', 'read_market', 'read_options', 'research_symbol', 'search_symbols',
    ])
    for (const withheld of [
      'preview_order', 'place_order', 'manage_order',
      'remember_symbols', 'record_catalysts', 'record_evidence', 'manage_watchlist',
    ]) {
      expect(readNames).not.toContain(withheld)
    }

    const readPrompt = await mcpPayload(await handleMcpRequest(tastytradeMcpRequest({
      id: 3,
      jsonrpc: '2.0',
      method: 'prompts/get',
      params: { arguments: { symbol: 'NVDA', thesis: 'Earnings IV' }, name: 'evaluate_trade_idea' },
    }, readOnlyToken), env, executionContext))
    expect(JSON.stringify(readPrompt)).not.toContain('The server opens only a debit position')
  })

  it('passes only the verified bearer JWT to account calls, ignores X-Spicy-Trade-Broker headers, and blocks cross-endpoint replay', async () => {
    setTastytradeJwksFetcher(async () => ({ keys: [edKey1.jwk] }))
    const observedCredentials: Array<BrokerCredential | undefined> = []
    const broker = stubBroker()
    broker.resolveAccountNumber.mockImplementation(async (_env, credential) => {
      observedCredentials.push(credential)
      return '5WW00001'
    })
    broker.tastyRequest.mockImplementation(async (_env, path, _init, credential) => {
      observedCredentials.push(credential)
      if (path.endsWith('/balances')) {
        return { data: { 'account-number': '5WW00001', ...tastytradeBalances } }
      }
      return { data: { items: [] } }
    })
    setBrokerApi(broker)

    const verifiedToken = await signTastytradeToken(edKey1, { sub: 'tt-pro-linked' })
    const snapshotResponse = await handleMcpRequest(tastytradeMcpRequest(
      { id: 10, jsonrpc: '2.0', method: 'tools/call', params: { arguments: { include: ['balances'] }, name: 'read_account' } },
      verifiedToken,
      {
        'X-Spicy-Trade-Broker': 'tastytrade',
        'X-Spicy-Trade-Broker-Token': 'spoofed-header-token',
      },
    ), env, executionContext)
    expect(snapshotResponse.status).toBe(200)
    const snapshotPayload = await mcpPayload(snapshotResponse)
    expect(snapshotPayload.result.isError).not.toBe(true)
    expect(observedCredentials.length).toBeGreaterThan(0)
    for (const credential of observedCredentials) {
      expect(credential).toEqual({ accessToken: verifiedToken, broker: 'tastytrade' })
    }

    // A tastytrade at+jwt is refused on `/mcp` and `/mcp/member`.
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    for (const otherPath of ['/mcp', '/mcp/member']) {
      const rejected = await handleMcpRequest(new Request(`${BASE_URL}${otherPath}`, {
        body: JSON.stringify(TOOLS_LIST),
        headers: {
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${verifiedToken}`,
          'content-type': 'application/json',
        },
        method: 'POST',
      }), env, executionContext)
      expect(rejected.status).toBe(401)
    }

    // Cross-origin browser pages are still refused with 403 even with a valid tastytrade token.
    const crossOrigin = await handleMcpRequest(
      tastytradeMcpRequest(TOOLS_LIST, verifiedToken, { Origin: 'https://evil.example' }),
      env,
      executionContext,
    )
    expect(crossOrigin.status).toBe(403)
  })
})

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

function cookiePairFrom(response: Response): string {
  const header = response.headers.get('set-cookie')
  expect(header).toBeTruthy()
  return header!.split(';')[0]!
}

function hiddenInputValue(html: string, name: string): string {
  const match = html.match(new RegExp(`name="${name}" value="([^"]+)"`))
  expect(match?.[1]).toBeTruthy()
  return match![1]!
}

describe('Stateless 1-click tastytrade OAuth 2.1 bridge (/oauth/tastytrade/*)', () => {
  it('completes DCR (Claude confidential + Gemini 6-URI + public PKCE), consent, callback, PKCE token, refresh, revoke, and Pro /mcp/tastytrade call with zero token storage', async () => {
    seedMember(store, 'oauth-pro-tt', 'oauth-pro-tt@example.com')
    await store.database.prepare(
      `INSERT INTO member_subscriptions (user_id, plan, interval, status, trial_used, created_at, updated_at)
       VALUES ('oauth-pro-tt', 'pro', 'month', 'active', 1, '2026-12-25T00:00:00Z', '2026-12-25T00:00:00Z')`,
    ).run()
    const proSessionCookie = await signedSessionCookie('oauth-pro-tt')

    // Use live wall-clock time because step 6 verifies the signed JWT inside handleMcpRequest against Date.now().
    const now = new Date()
    const nowSec = Math.floor(now.getTime() / 1_000)
    const issuedAccessToken = await signTastytradeToken(
      edKey1,
      { aud: env.TASTYTRADE_OAUTH_CLIENT_ID!, scope: 'read trade accounts:5WW99999:owner' },
      nowSec,
    )
    const refreshedAccessToken = await signTastytradeToken(
      edKey1,
      { aud: env.TASTYTRADE_OAUTH_CLIENT_ID!, scope: 'read trade accounts:5WW99999:owner' },
      nowSec + 60,
    )

    const upstreamCalls: Array<{ body: Record<string, string>; url: string }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const body = z.record(z.string(), z.string()).parse(JSON.parse(String(init?.body ?? '{}')))
      upstreamCalls.push({ body, url })
      if (url.endsWith('/oauth/token') && body.grant_type === 'authorization_code') {
        return Response.json({
          access_token: issuedAccessToken,
          expires_in: 900,
          refresh_token: 'tt-refresh-secret-abc',
          scope: 'read trade accounts:5WW99999:owner',
        })
      }
      if (url.endsWith('/oauth/token') && body.grant_type === 'refresh_token') {
        return Response.json({
          access_token: refreshedAccessToken,
          expires_in: 900,
        })
      }
      if (url.endsWith('/oauth/revoke')) {
        return new Response(null, { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    }))

    // 1a. Claude-style confidential DCR (`client_secret_post`).
    const claudeRedirect = 'https://claude.ai/api/mcp/auth_callback'
    const claudeReg = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_REGISTER_PATH}`, {
      body: JSON.stringify({
        client_name: 'Claude',
        grant_types: ['authorization_code', 'refresh_token'],
        redirect_uris: [claudeRedirect],
        response_types: ['code'],
        token_endpoint_auth_method: 'client_secret_post',
      }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    }), env, now)
    expect(claudeReg?.status).toBe(201)
    const claudeClient = z.object({
      client_id: z.string().startsWith('st_cid.'),
      client_secret: z.string().startsWith('st_cs.'),
      client_secret_expires_at: z.literal(0),
      token_endpoint_auth_method: z.literal('client_secret_post'),
    }).parse(await claudeReg!.json())

    // 1b. Gemini-style 6-URI DCR omitting `token_endpoint_auth_method` (defaults to `client_secret_basic`).
    const geminiRedirects = Array.from({ length: 6 }, (_, i) => `https://oauth-redirect.googleusercontent.com/r/user-${i}`)
    const geminiReg = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_REGISTER_PATH}`, {
      body: JSON.stringify({ client_name: 'Gemini', redirect_uris: geminiRedirects }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    }), env, now)
    expect(geminiReg?.status).toBe(201)
    const geminiClient = z.object({
      client_id: z.string().startsWith('st_cid.'),
      client_secret: z.string().startsWith('st_cs.'),
      token_endpoint_auth_method: z.literal('client_secret_basic'),
    }).parse(await geminiReg!.json())

    // 1c. Gemini-length (1,200-char) OAuth `state` stays sealed inside the browser cookie so
    // tastytrade's redirect URL stays compact while Gemini gets its full state back on callback.
    const geminiState = 'G'.repeat(1_200)
    const geminiVerifier = 'gemini-pkce-verifier-that-is-at-least-43-characters-long'
    const geminiAuthzUrl = new URL(`${BASE_URL}${TASTYTRADE_OAUTH_AUTHORIZE_PATH}`)
    geminiAuthzUrl.searchParams.set('client_id', geminiClient.client_id)
    geminiAuthzUrl.searchParams.set('redirect_uri', geminiRedirects[0]!)
    geminiAuthzUrl.searchParams.set('response_type', 'code')
    geminiAuthzUrl.searchParams.set('code_challenge', pkceChallenge(geminiVerifier))
    geminiAuthzUrl.searchParams.set('code_challenge_method', 'S256')
    geminiAuthzUrl.searchParams.set('state', geminiState)
    geminiAuthzUrl.searchParams.set('resource', TASTYTRADE_URL)
    const geminiConsent = await handleTastytradeOAuthRequest(new Request(geminiAuthzUrl, {
      headers: { cookie: proSessionCookie },
    }), env, now)
    expect(geminiConsent?.status).toBe(200)
    const geminiCookie = cookiePairFrom(geminiConsent!)
    expect(geminiCookie.length).toBeLessThan(3_000)
    const geminiApproved = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_AUTHORIZE_PATH}`, {
      body: new URLSearchParams({ decision: 'approve', tx: hiddenInputValue(await geminiConsent!.text(), 'tx') }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `${proSessionCookie}; ${geminiCookie}` },
      method: 'POST',
    }), env, now)
    expect(geminiApproved?.status).toBe(302)
    const geminiTastyState = new URL(geminiApproved!.headers.get('location')!).searchParams.get('state') ?? ''
    expect(geminiTastyState.length).toBeLessThan(512)
    const geminiCb = await tastytradeCallback(
      new Request(`${BASE_URL}/api/brokers/tastytrade/callback?code=tt-gemini-code&state=${encodeURIComponent(geminiTastyState)}`, {
        headers: { cookie: geminiCookie },
      }),
      env,
      now,
    )
    expect(geminiCb.status).toBe(302)
    expect(new URL(geminiCb.headers.get('location')!).searchParams.get('state')).toBe(geminiState)

    // 2. Signed-out & Free callers are gated at /oauth/tastytrade/authorize (403, no Approve button);
    // Pro member gets destination-verified HTML + tight CSP + HttpOnly CSRF cookie.
    const verifier = 'claude-pkce-verifier-that-is-at-least-43-characters-long'
    const authzUrl = new URL(`${BASE_URL}${TASTYTRADE_OAUTH_AUTHORIZE_PATH}`)
    authzUrl.searchParams.set('client_id', claudeClient.client_id)
    authzUrl.searchParams.set('redirect_uri', claudeRedirect)
    authzUrl.searchParams.set('response_type', 'code')
    authzUrl.searchParams.set('code_challenge', pkceChallenge(verifier))
    authzUrl.searchParams.set('code_challenge_method', 'S256')
    authzUrl.searchParams.set('state', 'claude-state-123')
    authzUrl.searchParams.set('resource', TASTYTRADE_URL)

    const signedOutGate = await handleTastytradeOAuthRequest(new Request(authzUrl), env, now)
    expect(signedOutGate?.status).toBe(403)
    const gateHtml = await signedOutGate!.text()
    expect(gateHtml).toContain('SpicyTrade Pro required')
    expect(gateHtml).toContain('30-day free trial')
    expect(gateHtml).toContain('https://spicy.trade/pricing')
    expect(gateHtml).not.toContain('value="approve"')
    const gateCsrfCookie = cookiePairFrom(signedOutGate!)
    const gateTx = hiddenInputValue(gateHtml, 'tx')
    const forgedApprove = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_AUTHORIZE_PATH}`, {
      body: new URLSearchParams({ decision: 'approve', tx: gateTx }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: gateCsrfCookie },
      method: 'POST',
    }), env, now)
    expect(forgedApprove?.status).toBe(403)

    const consentPage = await handleTastytradeOAuthRequest(new Request(authzUrl, {
      headers: { cookie: proSessionCookie },
    }), env, now)
    expect(consentPage?.status).toBe(200)
    expect(consentPage?.headers.get('X-Robots-Tag')).toBe('noindex')
    expect(consentPage?.headers.get('Cache-Control')).toBe('no-store')
    const csp = consentPage?.headers.get('content-security-policy') ?? ''
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).not.toContain('form-action')
    const csrfCookie = cookiePairFrom(consentPage!)
    expect(csrfCookie).toMatch(/^__Host-st_tt_oauth=/)
    const html = await consentPage!.text()
    expect(html).toContain('<meta name="robots" content="noindex" />')
    expect(html).toContain('claude.ai')
    const tx = hiddenInputValue(html, 'tx')

    // 3. POST /oauth/tastytrade/authorize with approve forwards to my.tastytrade.com with `mcp.` state.
    const approved = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_AUTHORIZE_PATH}`, {
      body: new URLSearchParams({ decision: 'approve', tx }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `${proSessionCookie}; ${csrfCookie}` },
      method: 'POST',
    }), env, now)
    expect(approved?.status).toBe(302)
    const tastyUrl = new URL(approved!.headers.get('location')!)
    expect(`${tastyUrl.origin}${tastyUrl.pathname}`).toBe(TASTYTRADE_AUTHORIZATION_ENDPOINT)
    expect(tastyUrl.searchParams.get('client_id')).toBe(env.TASTYTRADE_OAUTH_CLIENT_ID)
    expect(tastyUrl.searchParams.get('redirect_uri')).toBe(`${BASE_URL}/api/brokers/tastytrade/callback`)
    expect(tastyUrl.searchParams.get('scope')).toBe('read trade')
    const mcpState = tastyUrl.searchParams.get('state') ?? ''
    expect(mcpState.startsWith(TASTYTRADE_MCP_STATE_PREFIX)).toBe(true)

    // 4. GET /api/brokers/tastytrade/callback (no member session!) validates CSRF cookie and redirects with `st_code.*`.
    const callbackResponse = await tastytradeCallback(
      new Request(`${BASE_URL}/api/brokers/tastytrade/callback?code=tt-one-time-code&state=${encodeURIComponent(mcpState)}`, {
        headers: { cookie: csrfCookie },
      }),
      env,
      now,
    )
    expect(callbackResponse.status).toBe(302)
    expect(callbackResponse.headers.get('set-cookie')).toContain('Max-Age=0')
    const clientCallback = new URL(callbackResponse.headers.get('location')!)
    expect(`${clientCallback.origin}${clientCallback.pathname}`).toBe(claudeRedirect)
    expect(clientCallback.searchParams.get('state')).toBe('claude-state-123')
    const mcpCode = clientCallback.searchParams.get('code') ?? ''
    expect(mcpCode.startsWith('st_code.')).toBe(true)

    // 5. POST /oauth/tastytrade/token verifies client_secret + PKCE S256, exchanges at tastytrade, strips account number from scope.
    const tokenResponse = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_TOKEN_PATH}`, {
      body: new URLSearchParams({
        client_id: claudeClient.client_id,
        client_secret: claudeClient.client_secret,
        code: mcpCode,
        code_verifier: verifier,
        grant_type: 'authorization_code',
        redirect_uri: claudeRedirect,
      }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    }), env, now)
    expect(tokenResponse?.status).toBe(200)
    const tokenBody = z.object({
      access_token: z.string(),
      expires_in: z.number(),
      refresh_token: z.string().startsWith('st_rt.'),
      scope: z.literal('read trade'),
      token_type: z.literal('Bearer'),
    }).parse(await tokenResponse!.json())
    expect(tokenBody.access_token).toBe(issuedAccessToken)
    expect(JSON.stringify(tokenBody)).not.toContain('5WW99999')
    expect(JSON.stringify(tokenBody)).not.toContain('tt-refresh-secret-abc')

    // 6. Access token works directly on /mcp/tastytrade with zero broker rows in D1.
    setTastytradeJwksFetcher(async () => ({ keys: [edKey1.jwk] }))
    const broker = stubBroker()
    broker.resolveAccountNumber.mockResolvedValue('5WW99999')
    broker.tastyRequest.mockImplementation(async (_env, path) => (
      path.endsWith('/balances')
        ? { data: { 'account-number': '5WW99999', ...tastytradeBalances } }
        : { data: { items: [] } }
    ))
    setBrokerApi(broker)
    const snapshot = await handleMcpRequest(tastytradeMcpRequest(
      { id: 20, jsonrpc: '2.0', method: 'tools/call', params: { arguments: { include: ['balances'] }, name: 'read_account' } },
      tokenBody.access_token,
    ), env, executionContext)
    expect(snapshot.status).toBe(200)
    expect((await mcpPayload(snapshot)).result.isError).not.toBe(true)

    // 7. Refresh token exchanges cleanly for the same client and fails for another client (Gemini).
    const crossClientRefresh = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_TOKEN_PATH}`, {
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokenBody.refresh_token,
      }).toString(),
      headers: {
        Authorization: `Basic ${btoa(`${encodeURIComponent(geminiClient.client_id)}:${encodeURIComponent(geminiClient.client_secret)}`)}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      method: 'POST',
    }), env, now)
    expect(crossClientRefresh?.status).toBe(400)

    const refreshed = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_TOKEN_PATH}`, {
      body: new URLSearchParams({
        client_id: claudeClient.client_id,
        client_secret: claudeClient.client_secret,
        grant_type: 'refresh_token',
        refresh_token: tokenBody.refresh_token,
      }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    }), env, now)
    expect(refreshed?.status).toBe(200)
    const refreshedBody = z.object({
      access_token: z.string(),
      expires_in: z.number(),
      refresh_token: z.string().startsWith('st_rt.'),
      token_type: z.literal('Bearer'),
    }).parse(await refreshed!.json())
    expect(refreshedBody.access_token).toBe(refreshedAccessToken)
    expect(refreshedBody.refresh_token).not.toBe(tokenBody.refresh_token)

    // 8. Revoke forwards decrypted refresh token to tastytrade.
    const revoked = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_REVOKE_PATH}`, {
      body: new URLSearchParams({
        client_id: claudeClient.client_id,
        client_secret: claudeClient.client_secret,
        token: refreshedBody.refresh_token,
      }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    }), env, now)
    expect(revoked?.status).toBe(200)
    expect(upstreamCalls.at(-1)?.url).toContain('/oauth/revoke')
    expect(upstreamCalls.at(-1)?.body.token).toBe('tt-refresh-secret-abc')
  })

  it('enforces DCR validation, CSRF binding, deny flow, client_secret/PKCE checks, and upstream error mapping', async () => {
    const now = new Date('2026-12-24T12:00:00Z')
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const proSessionCookie = await signedSessionCookie('oauth-pro-tt')

    // Invalid DCR inputs fail visibly.
    for (const badBody of [
      { redirect_uris: [] },
      { redirect_uris: ['javascript:alert(1)'] },
      { redirect_uris: ['https://claude.ai/cb#frag'] },
      { redirect_uris: ['http://evil.example/cb'] },
      { redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a.example/${i}`) },
      { redirect_uris: ['https://claude.ai/cb'], token_endpoint_auth_method: 'private_key_jwt' },
      { grant_types: ['client_credentials'], redirect_uris: ['https://claude.ai/cb'] },
    ]) {
      const res = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_REGISTER_PATH}`, {
        body: JSON.stringify(badBody),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      }), env, now)
      expect(res?.status).toBe(400)
    }

    const oversized = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_REGISTER_PATH}`, {
      body: 'x'.repeat(20_000),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    }), env, now)
    expect(oversized?.status).toBe(413)

    // Unconfigured bridge fails closed with 503.
    const unconfigured = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_REGISTER_PATH}`, {
      body: JSON.stringify({ redirect_uris: ['https://claude.ai/cb'], token_endpoint_auth_method: 'none' }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    }), { ...env, TASTYTRADE_OAUTH_CLIENT_SECRET: undefined }, now)
    expect(unconfigured?.status).toBe(503)

    // Register a public PKCE client (`none`) and verify authorize/deny/CSRF/PKCE/error paths.
    const pubRedirect = 'http://localhost:8765/callback'
    const pubReg = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_REGISTER_PATH}`, {
      body: JSON.stringify({ redirect_uris: [pubRedirect], token_endpoint_auth_method: 'none' }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    }), env, now)
    expect(pubReg?.status).toBe(201)
    const pubBody = z.looseObject({ client_id: z.string() }).parse(await pubReg!.json())
    expect(pubBody).not.toHaveProperty('client_secret')

    // Unregistered redirect_uri refuses without redirecting.
    const badRedirect = await handleTastytradeOAuthRequest(new Request(
      `${BASE_URL}${TASTYTRADE_OAUTH_AUTHORIZE_PATH}?client_id=${encodeURIComponent(pubBody.client_id)}&redirect_uri=https://evil.example/cb&response_type=code&code_challenge=${pkceChallenge('a'.repeat(43))}&code_challenge_method=S256`,
    ), env, now)
    expect(badRedirect?.status).toBe(400)
    expect(badRedirect?.headers.get('X-Robots-Tag')).toBe('noindex')
    expect(await badRedirect?.text()).toContain('<meta name="robots" content="noindex" />')

    // Bad resource and bad scope redirect with standard OAuth error codes.
    const badResource = await handleTastytradeOAuthRequest(new Request(
      `${BASE_URL}${TASTYTRADE_OAUTH_AUTHORIZE_PATH}?client_id=${encodeURIComponent(pubBody.client_id)}&redirect_uri=${encodeURIComponent(pubRedirect)}&response_type=code&code_challenge=${pkceChallenge('a'.repeat(43))}&code_challenge_method=S256&resource=https://evil.example/mcp&state=s1`,
    ), env, now)
    expect(badResource?.status).toBe(302)
    expect(new URL(badResource!.headers.get('location')!).searchParams.get('error')).toBe('invalid_target')

    const badScope = await handleTastytradeOAuthRequest(new Request(
      `${BASE_URL}${TASTYTRADE_OAUTH_AUTHORIZE_PATH}?client_id=${encodeURIComponent(pubBody.client_id)}&redirect_uri=${encodeURIComponent(pubRedirect)}&response_type=code&code_challenge=${pkceChallenge('a'.repeat(43))}&code_challenge_method=S256&scope=admin&state=s2`,
    ), env, now)
    expect(badScope?.status).toBe(302)
    expect(new URL(badScope!.headers.get('location')!).searchParams.get('error')).toBe('invalid_scope')

    // Valid GET authorize -> POST missing CSRF fails 400 -> POST deny returns access_denied.
    const verifier = 'public-pkce-verifier-that-is-at-least-43-characters-long'
    const getConsent = await handleTastytradeOAuthRequest(new Request(
      `${BASE_URL}${TASTYTRADE_OAUTH_AUTHORIZE_PATH}?client_id=${encodeURIComponent(pubBody.client_id)}&redirect_uri=${encodeURIComponent(pubRedirect)}&response_type=code&code_challenge=${pkceChallenge(verifier)}&code_challenge_method=S256&scope=read&state=s3`,
      { headers: { cookie: proSessionCookie } },
    ), env, now)
    expect(getConsent?.status).toBe(200)
    const csrfCookie = cookiePairFrom(getConsent!)
    const tx = hiddenInputValue(await getConsent!.text(), 'tx')

    const missingCsrf = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_AUTHORIZE_PATH}`, {
      body: new URLSearchParams({ decision: 'approve', tx }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: proSessionCookie },
      method: 'POST',
    }), env, now)
    expect(missingCsrf?.status).toBe(400)

    const denied = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_AUTHORIZE_PATH}`, {
      body: new URLSearchParams({ decision: 'deny', tx }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `${proSessionCookie}; ${csrfCookie}` },
      method: 'POST',
    }), env, now)
    expect(denied?.status).toBe(302)
    const deniedTarget = new URL(denied!.headers.get('location')!)
    expect(deniedTarget.searchParams.get('error')).toBe('access_denied')
    expect(deniedTarget.searchParams.get('state')).toBe('s3')

    // Approve -> callback without CSRF cookie returns 403; callback with error=access_denied propagates.
    const approved = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_AUTHORIZE_PATH}`, {
      body: new URLSearchParams({ decision: 'approve', tx }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `${proSessionCookie}; ${csrfCookie}` },
      method: 'POST',
    }), env, now)
    const mcpState = new URL(approved!.headers.get('location')!).searchParams.get('state')!

    const wrongBrowser = await tastytradeCallback(
      new Request(`${BASE_URL}/api/brokers/tastytrade/callback?code=tt-code&state=${encodeURIComponent(mcpState)}`),
      env,
      now,
    )
    expect(wrongBrowser.status).toBe(403)

    const tastyDenied = await tastytradeCallback(
      new Request(`${BASE_URL}/api/brokers/tastytrade/callback?error=access_denied&state=${encodeURIComponent(mcpState)}`, {
        headers: { cookie: csrfCookie },
      }),
      env,
      now,
    )
    expect(tastyDenied.status).toBe(302)
    expect(new URL(tastyDenied.headers.get('location')!).searchParams.get('error')).toBe('access_denied')

    // Callback success -> wrong PKCE verifier fails 400; upstream 400 maps to invalid_grant; 503 maps to temporarily_unavailable.
    const cbOk = await tastytradeCallback(
      new Request(`${BASE_URL}/api/brokers/tastytrade/callback?code=tt-code-2&state=${encodeURIComponent(mcpState)}`, {
        headers: { cookie: csrfCookie },
      }),
      env,
      now,
    )
    const mcpCode = new URL(cbOk.headers.get('location')!).searchParams.get('code')!

    const badPkce = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_TOKEN_PATH}`, {
      body: new URLSearchParams({
        client_id: pubBody.client_id,
        code: mcpCode,
        code_verifier: 'wrong-verifier-that-is-still-at-least-43-characters-long',
        grant_type: 'authorization_code',
        redirect_uri: pubRedirect,
      }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    }), env, now)
    expect(badPkce?.status).toBe(400)

    vi.stubGlobal('fetch', vi.fn(async () => new Response('bad grant', { status: 400 })))
    const upstreamRefused = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_TOKEN_PATH}`, {
      body: new URLSearchParams({
        client_id: pubBody.client_id,
        code: mcpCode,
        code_verifier: verifier,
        grant_type: 'authorization_code',
        redirect_uri: pubRedirect,
      }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    }), env, now)
    expect(upstreamRefused?.status).toBe(400)
    expect(await upstreamRefused!.json()).toMatchObject({ error: 'invalid_grant' })

    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 502 })))
    const upstreamDown = await handleTastytradeOAuthRequest(new Request(`${BASE_URL}${TASTYTRADE_OAUTH_TOKEN_PATH}`, {
      body: new URLSearchParams({
        client_id: pubBody.client_id,
        code: mcpCode,
        code_verifier: verifier,
        grant_type: 'authorization_code',
        redirect_uri: pubRedirect,
      }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    }), env, now)
    expect(upstreamDown?.status).toBe(503)
    expect(await upstreamDown!.json()).toMatchObject({ error: 'temporarily_unavailable' })
  })
})
