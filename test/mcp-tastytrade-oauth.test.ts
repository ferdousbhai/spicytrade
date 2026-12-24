import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet, type JWTPayload } from 'jose'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { type JsonObject } from '../src/domain/json-payload'

import {
  handleWellKnownDiscovery,
  mcpTastytradeResourceIdentifier,
  tastytradeOAuthDiscoveryIssuer,
} from '../src/server/auth'
import { type BrokerCredential } from '../src/server/broker-credential'
import { type AppEnv } from '../src/server/env'
import { handleMcpRequest } from '../src/server/mcp'
import { resetBrokerApi, setBrokerApi } from '../src/server/tastytrade'
import {
  resetTastytradeJwksFetcher,
  setTastytradeJwksFetcher,
  TASTYTRADE_AUTHORIZATION_ENDPOINT,
  TASTYTRADE_JWKS_URL,
  TASTYTRADE_OAUTH_ISSUER,
  TASTYTRADE_REVOCATION_ENDPOINT,
  TASTYTRADE_TOKEN_ENDPOINT,
  TastytradeJwksUnavailableError,
  verifyTastytradeAccessToken,
} from '../src/server/tastytrade-oauth-verify'
import { stubBroker, tastytradeBalances } from './broker-stub'
import { executionContext, mcpPayload, TOOLS_LIST } from './mcp-harness'
import { migrationStore, type SqliteD1Store } from './sqlite-d1'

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

beforeAll(async () => {
  store = await migrationStore()
  env = {
    AUTH_BASE_URL: BASE_URL,
    BETTER_AUTH_SECRET: 'test-secret-that-is-long-enough-32',
    DB: store.database,
    GOOGLE_CLIENT_ID: 'google-client-id',
    GOOGLE_CLIENT_SECRET: { get: async () => 'google-client-secret' },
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
  it('publishes PRM and static RFC 8414 metadata pointing authorize and token endpoints straight at tastytrade', async () => {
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
        response_types_supported: z.array(z.string()),
        revocation_endpoint: z.string(),
        scopes_supported: z.array(z.string()),
        token_endpoint: z.string(),
        token_endpoint_auth_methods_supported: z.array(z.string()),
      }).parse(await asmResponse!.json())
      expect(asm).toEqual({
        authorization_endpoint: TASTYTRADE_AUTHORIZATION_ENDPOINT,
        code_challenge_methods_supported: ['S256'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        issuer: discoveryIssuer,
        jwks_uri: TASTYTRADE_JWKS_URL,
        response_modes_supported: ['query'],
        response_types_supported: ['code'],
        revocation_endpoint: TASTYTRADE_REVOCATION_ENDPOINT,
        scopes_supported: ['read', 'trade'],
        token_endpoint: TASTYTRADE_TOKEN_ENDPOINT,
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      })
      expect(asm).not.toHaveProperty('registration_endpoint')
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
    await expect(verifyTastytradeAccessToken(edToken, t0)).resolves.toEqual({ canTrade: true })
    expect(fetcher).toHaveBeenCalledTimes(1)

    // Second call uses the isolate cache; RS256 works against the same cached key set.
    const rsaReadOnly = await signTastytradeToken(rsaKey, { scope: 'read' }, nowSec)
    await expect(verifyTastytradeAccessToken(rsaReadOnly, t0 + 1_000)).resolves.toEqual({ canTrade: false })
    expect(fetcher).toHaveBeenCalledTimes(1)

    // Unknown kid inside the 60s rotation cooldown is refused without fetching JWKS again.
    const rotatedToken = await signTastytradeToken(edKey2, {}, nowSec)
    await expect(verifyTastytradeAccessToken(rotatedToken, t0 + 10_000)).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(1)

    // After the 60s cooldown, key rotation refreshes JWKS once and verifies the new kid.
    activeKeys = { keys: [edKey1.jwk, edKey2.jwk, rsaKey.jwk] }
    await expect(verifyTastytradeAccessToken(rotatedToken, t0 + 61_000)).resolves.toEqual({ canTrade: true })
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

  it('exposes full account + guarded order tools for read+trade tokens and omits order tools for read-only tokens', async () => {
    setTastytradeJwksFetcher(async () => ({ keys: [edKey1.jwk] }))
    setBrokerApi(stubBroker())

    const tradeToken = await signTastytradeToken(edKey1, { scope: 'read trade accounts:5WW00001:owner' })
    const tradeToolsPayload = await mcpPayload(await handleMcpRequest(tastytradeMcpRequest(TOOLS_LIST, tradeToken), env, executionContext))
    const tradeNames: string[] = tradeToolsPayload.result.tools.map((tool: { name: string }) => tool.name)
    for (const expected of [
      'read_account_snapshot', 'read_account_history', 'read_instrument_quotes',
      'read_market_metrics', 'find_option_contracts', 'read_option_greeks', 'search_symbols',
      'read_price_history', 'read_catalysts', 'read_daily_brief', 'read_watchlist',
      'preview_brokerage_order', 'place_brokerage_order', 'cancel_brokerage_order',
      'reconcile_brokerage_action',
    ]) {
      expect(tradeNames).toContain(expected)
    }
    for (const withheld of ['sign_in', 'remember_symbols', 'record_catalysts', 'record_evidence', 'manage_watchlist']) {
      expect(tradeNames).not.toContain(withheld)
    }
    // Watchlist remains the public source-neutral index, never the owner provenance tool.
    const watchlistTool = tradeToolsPayload.result.tools.find((tool: { name: string }) => tool.name === 'read_watchlist')
    expect(JSON.stringify(watchlistTool?.inputSchema)).not.toContain('symbol')

    const initTrade = await mcpPayload(await handleMcpRequest(tastytradeMcpRequest({
      id: 2,
      jsonrpc: '2.0',
      method: 'initialize',
      params: { capabilities: {}, clientInfo: { name: 'claude-mobile', version: '1' }, protocolVersion: '2025-06-18' },
    }, tradeToken), env, executionContext))
    expect(initTrade.result.instructions).toContain('connected directly via OAuth')
    expect(initTrade.result.instructions.length).toBeLessThanOrEqual(1_500)

    const readOnlyToken = await signTastytradeToken(edKey1, { scope: 'read accounts:5WW00001:owner' })
    const readToolsPayload = await mcpPayload(await handleMcpRequest(tastytradeMcpRequest(TOOLS_LIST, readOnlyToken), env, executionContext))
    const readNames: string[] = readToolsPayload.result.tools.map((tool: { name: string }) => tool.name)
    expect(readNames).toContain('read_account_snapshot')
    expect(readNames).toContain('read_account_history')
    expect(readNames).toContain('read_instrument_quotes')
    for (const withheld of [
      'preview_brokerage_order', 'place_brokerage_order', 'cancel_brokerage_order',
      'reconcile_brokerage_action', 'remember_symbols', 'record_catalysts', 'record_evidence',
      'manage_watchlist', 'sign_in',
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

    const verifiedToken = await signTastytradeToken(edKey1)
    const snapshotResponse = await handleMcpRequest(tastytradeMcpRequest(
      { id: 10, jsonrpc: '2.0', method: 'tools/call', params: { arguments: { include: ['balances'] }, name: 'read_account_snapshot' } },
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
