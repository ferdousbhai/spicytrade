import { createHash } from 'node:crypto'
import { makeSignature } from 'better-auth/crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import {
  authIssuerFor,
  getAuthRuntime,
  handleWellKnownDiscovery,
  mcpMemberResourceIdentifier,
  mcpResourceIdentifier,
} from '../src/server/auth'
import { type AppEnv } from '../src/server/env'
import { handleMcpRequest } from '../src/server/mcp'
import { issueMcpToken, revokeMcpToken } from '../src/server/mcp-tokens'
import { listOAuthApps, revokeOAuthApp } from '../src/server/oauth-apps'
import { prepareOAuthAuthorize, prepareOAuthRegistration } from '../src/server/oauth-registration'
import { resetBrokerApi, setBrokerApi } from '../src/server/tastytrade'
import { stubBroker } from './broker-stub'
import { executionContext, listToolNames, mcpRequest, TOOLS_LIST } from './mcp-harness'
import { migrationStore, seedMember, type SqliteD1Store } from './sqlite-d1'

/*
 * The OAuth way in, end to end: the real auth runtime over the migration schema, and an access
 * token it signed itself with the same issuer and audience a real authorization would carry.
 * The runtime is cached per isolate, so the file shares one store.
 */
const BASE_URL = 'https://spicy.trade'

let store: SqliteD1Store
let env: AppEnv

beforeAll(async () => {
  store = await migrationStore()
  env = {
    AUTH_BASE_URL: BASE_URL,
    BETTER_AUTH_SECRET: 'test-secret-that-is-long-enough-32',
    DB: store.database,
    GOOGLE_CLIENT_ID: 'google-client-id',
    GOOGLE_CLIENT_SECRET: { get: async () => 'google-client-secret' },
  }
})

afterAll(() => store.close())

afterEach(() => {
  resetBrokerApi()
})

async function accessTokenFor(sub: string): Promise<string> {
  const { auth } = await getAuthRuntime(env)
  const { token } = await auth.api.signJWT({
    body: { payload: { aud: mcpResourceIdentifier(BASE_URL), iss: authIssuerFor(BASE_URL), sub } },
  })
  return token
}

describe('MCP OAuth callers', () => {
  it('serves a verified subject who is a member', async () => {
    seedMember(store, 'oauth-member')
    setBrokerApi(stubBroker())
    const response = await handleMcpRequest(mcpRequest(TOOLS_LIST, await accessTokenFor('oauth-member')), env, executionContext)
    expect(response.status).toBe(200)
  })

  it('refuses a validly signed token whose user has been deleted', async () => {
    seedMember(store, 'deleted-member')
    // Signed while the account existed; the signature, issuer, audience and expiry all still hold.
    const token = await accessTokenFor('deleted-member')
    store.sqlite.prepare('DELETE FROM "user" WHERE id = ?').run('deleted-member')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const response = await handleMcpRequest(mcpRequest(TOOLS_LIST, token), env, executionContext)
    expect(response.status).toBe(401)
    expect(response.headers.get('WWW-Authenticate')).toContain('invalid_token')
    expect(response.headers.get('WWW-Authenticate'))
      .toContain(`resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource/mcp"`)
    expect(logged).toHaveBeenCalledWith('McpAuthRejected')
  })

  it('answers a failing member lookup with a challenge and a named log, never an escaped throw', async () => {
    seedMember(store, 'lookup-member')
    const token = await accessTokenFor('lookup-member')
    const prepare = store.database.prepare.bind(store.database)
    vi.spyOn(store.database, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('FROM "user"')) {
        const error = new Error('D1_ERROR: read failed')
        error.name = 'D1Error'
        throw error
      }
      return prepare(sql)
    })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const response = await handleMcpRequest(mcpRequest(TOOLS_LIST, token), env, executionContext)
    expect(response.status).toBe(401)
    expect(response.headers.get('WWW-Authenticate')).toContain('spicytrade could not verify this request.')
    expect(logged.mock.calls).toEqual([['McpCallerLookupFailed', 'D1Error']])
  })

  it('decides a minted token by its own table, whatever case the scheme is in, and never as a JWT', async () => {
    seedMember(store, 'minted-member')
    setBrokerApi(stubBroker())
    const issued = await issueMcpToken(store.database, 'minted-member', 'laptop')
    const live = await handleMcpRequest(mcpRequest(TOOLS_LIST, issued.token, 'bearer'), env, executionContext)
    expect(live.status).toBe(200)

    await revokeMcpToken(store.database, 'minted-member', issued.tokenMetadata.tokenId)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    for (const scheme of ['Bearer', 'bearer', 'BEARER']) {
      const revoked = await handleMcpRequest(mcpRequest(TOOLS_LIST, issued.token, scheme), env, executionContext)
      expect(revoked.status).toBe(401)
      expect(revoked.headers.get('WWW-Authenticate')).toContain('invalid_token')
    }
    // Refused as the token it is, not as a JWT that failed to verify.
    const events = logged.mock.calls.map(([event]) => event)
    expect(events).toEqual(['McpTokenRejected', 'McpTokenRejected', 'McpTokenRejected'])
  })
})

const TEST_SECRET = 'test-secret-that-is-long-enough-32'

async function signedSessionCookie(userId: string): Promise<string> {
  const { auth } = await getAuthRuntime(env)
  const ctx = await auth.$context
  const session = await ctx.internalAdapter.createSession(userId)
  const signature = await makeSignature(session.token, TEST_SECRET)
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${session.token}.${signature}`)}`
}

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

describe('OAuth 2.1 discovery and remote connector flow', () => {
  it('serves RFC 9728 and RFC 8414 discovery (including issuer-path insertion) with CORS and honest DPoP metadata', async () => {
    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
    ]) {
      const response = await handleWellKnownDiscovery(new Request(`${BASE_URL}${path}`), env)
      expect(response?.status).toBe(200)
      expect(response?.headers.get('Access-Control-Allow-Origin')).toBe('*')
      const body = z.looseObject({
        authorization_servers: z.array(z.string()),
        resource: z.string(),
      }).parse(await response!.json())
      expect(body.resource).toBe(mcpResourceIdentifier(BASE_URL))
      expect(body.authorization_servers).toEqual([authIssuerFor(BASE_URL)])
      expect(body).not.toHaveProperty('dpop_signing_alg_values_supported')
    }

    const memberMetadata = await handleWellKnownDiscovery(
      new Request(`${BASE_URL}/.well-known/oauth-protected-resource/mcp/member`),
      env,
    )
    expect(memberMetadata?.status).toBe(200)
    expect(memberMetadata?.headers.get('Access-Control-Allow-Origin')).toBe('*')
    const memberBody = z.looseObject({
      authorization_servers: z.array(z.string()),
      resource: z.string(),
    }).parse(await memberMetadata!.json())
    expect(memberBody.resource).toBe(mcpMemberResourceIdentifier(BASE_URL))
    expect(memberBody.authorization_servers).toEqual([authIssuerFor(BASE_URL)])
    expect(memberBody).not.toHaveProperty('dpop_signing_alg_values_supported')

    for (const path of [
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-authorization-server/api/auth',
      '/.well-known/openid-configuration',
      '/.well-known/openid-configuration/api/auth',
    ]) {
      const response = await handleWellKnownDiscovery(new Request(`${BASE_URL}${path}`), env)
      expect(response?.status).toBe(200)
      expect(response?.headers.get('Access-Control-Allow-Origin')).toBe('*')
      const body = z.looseObject({
        authorization_endpoint: z.string(),
        code_challenge_methods_supported: z.array(z.string()),
        grant_types_supported: z.array(z.string()),
        issuer: z.string(),
        registration_endpoint: z.string(),
        token_endpoint: z.string(),
      }).parse(await response!.json())
      expect(body.issuer).toBe(authIssuerFor(BASE_URL))
      expect(body.code_challenge_methods_supported).toContain('S256')
      expect(body.grant_types_supported).toContain('authorization_code')
      expect(body.grant_types_supported).toContain('refresh_token')
      expect(body).not.toHaveProperty('dpop_signing_alg_values_supported')

      const head = await handleWellKnownDiscovery(new Request(`${BASE_URL}${path}`, { method: 'HEAD' }), env)
      expect(head?.status).toBe(200)
      expect(head?.headers.get('Access-Control-Allow-Origin')).toBe('*')
      expect(await head?.text()).toBe('')
    }

    const preflight = await handleWellKnownDiscovery(
      new Request(`${BASE_URL}/.well-known/oauth-authorization-server/api/auth`, { method: 'OPTIONS' }),
      env,
    )
    expect(preflight?.status).toBe(204)
    expect(preflight?.headers.get('Access-Control-Allow-Origin')).toBe('*')

    const post = await handleWellKnownDiscovery(
      new Request(`${BASE_URL}/.well-known/oauth-protected-resource/mcp`, { method: 'POST' }),
      env,
    )
    expect(post?.status).toBe(405)
    expect(await handleWellKnownDiscovery(new Request(`${BASE_URL}/.well-known/unknown`), env)).toBeUndefined()
  })

  it('completes DCR, PKCE S256 authorize (even without resource), consent, token exchange, MCP call, and refresh rotation', async () => {
    seedMember(store, 'gemini-member', 'gemini-member@example.com')
    setBrokerApi(stubBroker())
    const { auth, mcpResource } = await getAuthRuntime(env)
    const cookie = await signedSessionCookie('gemini-member')
    const redirectUri = 'https://gemini.google.com/oauth/callback'

    // 1. Dynamic client registration omitting grant_types and application_type (remote web connector).
    const registered = await auth.handler(await prepareOAuthRegistration(new Request(`${BASE_URL}/api/auth/oauth2/register`, {
      body: JSON.stringify({
        client_name: 'Gemini',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
      }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })))
    expect(registered.status).toBe(201)
    const client = z.object({
      client_id: z.string().min(1),
      grant_types: z.array(z.string()),
    }).parse(await registered.json())
    expect(client.grant_types).toEqual(['authorization_code', 'refresh_token'])

    // 2. Initial /oauth2/authorize with PKCE S256 and NO resource param.
    const verifier = 'gemini-pkce-verifier-that-is-at-least-43-characters-long'
    const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`)
    authorizeUrl.searchParams.set('client_id', client.client_id)
    authorizeUrl.searchParams.set('redirect_uri', redirectUri)
    authorizeUrl.searchParams.set('response_type', 'code')
    authorizeUrl.searchParams.set('code_challenge', pkceChallenge(verifier))
    authorizeUrl.searchParams.set('code_challenge_method', 'S256')
    authorizeUrl.searchParams.set('state', 'gemini-state-1')

    const authzResponse = await auth.handler(await prepareOAuthAuthorize(
      new Request(authorizeUrl, { headers: { cookie } }),
      mcpResource,
    ))
    expect(authzResponse.status).toBe(302)
    const consentLocation = new URL(authzResponse.headers.get('location')!, BASE_URL)
    expect(consentLocation.pathname).toBe('/authorize/consent')
    expect(consentLocation.searchParams.get('resource')).toBe(mcpResource)

    // 3. Explicit user consent.
    const consentResponse = await auth.handler(new Request(`${BASE_URL}/api/auth/oauth2/consent`, {
      body: JSON.stringify({ accept: true, oauth_query: consentLocation.search }),
      headers: { 'content-type': 'application/json', cookie },
      method: 'POST',
    }))
    expect(consentResponse.status).toBe(200)
    const consented = z.object({ redirect: z.literal(true), url: z.string() }).parse(await consentResponse.json())
    const callbackUrl = new URL(consented.url)
    expect(`${callbackUrl.origin}${callbackUrl.pathname}`).toBe(redirectUri)
    expect(callbackUrl.searchParams.get('state')).toBe('gemini-state-1')
    const code = callbackUrl.searchParams.get('code')
    expect(code).toBeTruthy()

    // 4. Token exchange (omitting resource; inherits resource authorized on code).
    const tokenForm = new URLSearchParams({
      client_id: client.client_id,
      code: code!,
      code_verifier: verifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    })
    const tokenResponse = await auth.handler(new Request(`${BASE_URL}/api/auth/oauth2/token`, {
      body: tokenForm.toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    }))
    expect(tokenResponse.status).toBe(200)
    const issued = z.object({
      access_token: z.string().min(1),
      refresh_token: z.string().min(1),
      token_type: z.literal('Bearer'),
    }).parse(await tokenResponse.json())
    // Signed JWT (three dot-separated parts), not an opaque token.
    expect(issued.access_token.split('.')).toHaveLength(3)

    // 5. Access token unlocks the member MCP tool surface.
    const tools = await listToolNames(env, issued.access_token)
    expect(tools).toContain('find_option_contracts')
    expect(tools).toContain('read_option_greeks')
    expect(tools).not.toContain('sign_in')

    // 6. Refresh token rotation mints a new verified JWT access token and new refresh token.
    const refreshForm = new URLSearchParams({
      client_id: client.client_id,
      grant_type: 'refresh_token',
      refresh_token: issued.refresh_token,
    })
    const refreshResponse = await auth.handler(new Request(`${BASE_URL}/api/auth/oauth2/token`, {
      body: refreshForm.toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    }))
    expect(refreshResponse.status).toBe(200)
    const rotated = z.object({
      access_token: z.string().min(1),
      refresh_token: z.string().min(1),
      token_type: z.literal('Bearer'),
    }).parse(await refreshResponse.json())
    expect(rotated.refresh_token).not.toBe(issued.refresh_token)
    expect(rotated.access_token.split('.')).toHaveLength(3)

    const refreshedTools = await listToolNames(env, rotated.access_token)
    expect(refreshedTools).toContain('find_option_contracts')
  })

  it('never alters an explicit invalid resource or a provider-signed authorize roundtrip', async () => {
    seedMember(store, 'strict-resource-member', 'strict-resource@example.com')
    const { auth, mcpResource } = await getAuthRuntime(env)
    const cookie = await signedSessionCookie('strict-resource-member')
    const redirectUri = 'https://claude.ai/api/mcp/auth_callback'

    const registered = await auth.handler(await prepareOAuthRegistration(new Request(`${BASE_URL}/api/auth/oauth2/register`, {
      body: JSON.stringify({
        client_name: 'Claude',
        grant_types: ['authorization_code', 'refresh_token'],
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
      }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })))
    const { client_id } = z.object({ client_id: z.string() }).parse(await registered.json())

    const badResource = new URL(`${BASE_URL}/api/auth/oauth2/authorize`)
    badResource.searchParams.set('client_id', client_id)
    badResource.searchParams.set('redirect_uri', redirectUri)
    badResource.searchParams.set('response_type', 'code')
    badResource.searchParams.set('code_challenge', pkceChallenge('verifier-for-invalid-resource-test-at-least-43-chars'))
    badResource.searchParams.set('code_challenge_method', 'S256')
    badResource.searchParams.set('resource', 'https://evil.example/mcp')

    const refused = await auth.handler(await prepareOAuthAuthorize(
      new Request(badResource, { headers: { cookie } }),
      mcpResource,
    ))
    expect(refused.status).toBe(302)
    expect(new URL(refused.headers.get('location')!).searchParams.get('error')).toBe('invalid_target')

    // Signed roundtrip query (from `/authorize`) must stay untouched so its HMAC stays valid.
    const signedRoundtrip = new Request(`${BASE_URL}/api/auth/oauth2/authorize?client_id=${client_id}&sig=provider-hmac`)
    const untouched = await prepareOAuthAuthorize(signedRoundtrip, mcpResource)
    expect(new URL(untouched.url).searchParams.has('resource')).toBe(false)
  })

  it('challenges unauthenticated /mcp/member calls, serves RFC 8707 member tokens, and revokes live grants immediately', async () => {
    seedMember(store, 'claude-member', 'claude-member@example.com')
    seedMember(store, 'other-member', 'other-member@example.com')
    setBrokerApi(stubBroker())
    const { auth, mcpMemberResource } = await getAuthRuntime(env)
    const cookie = await signedSessionCookie('claude-member')
    const redirectUri = 'https://claude.ai/api/mcp/auth_callback'

    // 1. Unauthenticated /mcp/member always challenges with 401 naming its RFC 9728 metadata.
    const unauth = await handleMcpRequest(new Request(`${BASE_URL}/mcp/member`, {
      body: JSON.stringify(TOOLS_LIST),
      headers: { Accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      method: 'POST',
    }), env, executionContext)
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get('WWW-Authenticate'))
      .toContain(`resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource/mcp/member"`)

    // 2. Register, authorize with resource=https://spicy.trade/mcp/member, consent, and exchange.
    const registered = await auth.handler(await prepareOAuthRegistration(new Request(`${BASE_URL}/api/auth/oauth2/register`, {
      body: JSON.stringify({
        client_name: 'Claude',
        grant_types: ['authorization_code', 'refresh_token'],
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
      }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })))
    expect(registered.status).toBe(201)
    const { client_id } = z.object({ client_id: z.string() }).parse(await registered.json())

    const verifier = 'claude-pkce-verifier-that-is-at-least-43-characters-long'
    const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`)
    authorizeUrl.searchParams.set('client_id', client_id)
    authorizeUrl.searchParams.set('redirect_uri', redirectUri)
    authorizeUrl.searchParams.set('response_type', 'code')
    authorizeUrl.searchParams.set('code_challenge', pkceChallenge(verifier))
    authorizeUrl.searchParams.set('code_challenge_method', 'S256')
    authorizeUrl.searchParams.set('resource', mcpMemberResource)

    const authzResponse = await auth.handler(await prepareOAuthAuthorize(
      new Request(authorizeUrl, { headers: { cookie } }),
      mcpResourceIdentifier(BASE_URL),
    ))
    expect(authzResponse.status).toBe(302)
    const consentLocation = new URL(authzResponse.headers.get('location')!, BASE_URL)
    expect(consentLocation.searchParams.get('resource')).toBe(mcpMemberResource)

    const consentResponse = await auth.handler(new Request(`${BASE_URL}/api/auth/oauth2/consent`, {
      body: JSON.stringify({ accept: true, oauth_query: consentLocation.search }),
      headers: { 'content-type': 'application/json', cookie },
      method: 'POST',
    }))
    const { url } = z.object({ redirect: z.literal(true), url: z.string() }).parse(await consentResponse.json())
    const code = new URL(url).searchParams.get('code')!

    const tokenResponse = await auth.handler(new Request(`${BASE_URL}/api/auth/oauth2/token`, {
      body: new URLSearchParams({
        client_id,
        code,
        code_verifier: verifier,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
        resource: mcpMemberResource,
      }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    }))
    expect(tokenResponse.status).toBe(200)
    const issued = z.object({
      access_token: z.string().min(1),
      refresh_token: z.string().min(1),
    }).parse(await tokenResponse.json())

    // 3. Token works on /mcp/member and appears under Connected apps with no secret material.
    const authed = await handleMcpRequest(new Request(`${BASE_URL}/mcp/member`, {
      body: JSON.stringify(TOOLS_LIST),
      headers: {
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${issued.access_token}`,
        'content-type': 'application/json',
      },
      method: 'POST',
    }), env, executionContext)
    expect(authed.status).toBe(200)

    const apps = await listOAuthApps(store.database, 'claude-member')
    expect(apps).toEqual([expect.objectContaining({
      clientId: client_id,
      destination: 'claude.ai',
      name: 'Claude',
    })])
    expect(JSON.stringify(apps)).not.toContain(issued.refresh_token)

    // 4. Another member cannot revoke this grant.
    await expect(revokeOAuthApp(store.database, 'other-member', client_id)).resolves.toBe(false)

    // 5. Revoking immediately rejects both the unexpired JWT and the refresh token.
    await expect(revokeOAuthApp(store.database, 'claude-member', client_id)).resolves.toBe(true)
    await expect(listOAuthApps(store.database, 'claude-member')).resolves.toEqual([])

    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const revokedMcp = await handleMcpRequest(new Request(`${BASE_URL}/mcp/member`, {
      body: JSON.stringify(TOOLS_LIST),
      headers: {
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${issued.access_token}`,
        'content-type': 'application/json',
      },
      method: 'POST',
    }), env, executionContext)
    expect(revokedMcp.status).toBe(401)
    expect(logged).toHaveBeenCalledWith('McpAuthRejected')

    const revokedRefresh = await auth.handler(new Request(`${BASE_URL}/api/auth/oauth2/token`, {
      body: new URLSearchParams({
        client_id,
        grant_type: 'refresh_token',
        refresh_token: issued.refresh_token,
      }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    }))
    expect(revokedRefresh.status).toBe(400)
  })
})
