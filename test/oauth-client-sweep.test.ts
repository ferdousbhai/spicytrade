import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { AUTHORIZATION_REQUEST_LIFETIME_SECONDS, configureAuth } from '../src/server/auth'
import { sweepUnconsentedOAuthClients } from '../src/server/oauth-client-sweep'
import {
  MAX_OAUTH_REGISTRATION_BYTES,
  OAuthRegistrationTooLargeError,
  prepareOAuthRegistration,
} from '../src/server/oauth-registration'
import { limitRequest } from '../src/server/request-limits'
import { migrationStore, seedMember, type SqliteD1Store } from './sqlite-d1'

const BASE_URL = 'https://spicy.trade'
const LIFETIME_MS = AUTHORIZATION_REQUEST_LIFETIME_SECONDS * 1000

/** A registration exactly as an anonymous caller makes one, through the real provider. */
async function register(store: SqliteD1Store): Promise<string> {
  const auth = configureAuth(store.database, BASE_URL, 'test-secret-that-is-long-enough-32', 'g', 'g-secret')
  const response = await auth.handler(new Request(`${BASE_URL}/api/auth/oauth2/register`, {
    body: JSON.stringify({ application_type: 'native', client_name: 'Probe', redirect_uris: ['http://127.0.0.1:43210/callback'], token_endpoint_auth_method: 'none' }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  }))
  if (response.status >= 300) throw new Error(await response.text())
  return z.object({ client_id: z.string() }).parse(await response.json()).client_id
}

const clientIds = (store: SqliteD1Store) => store.sqlite.prepare('SELECT "clientId" FROM "oauthClient"').all().map((row) => row.clientId)

describe('sweeping abandoned client registrations', () => {
  it('drops a self-registered client nobody approved once its first request has lapsed', async () => {
    const store = await migrationStore()
    try {
      const clientId = await register(store)
      // Read through the real provider, so the cutoff is compared against the format it writes.
      expect(await sweepUnconsentedOAuthClients({ DB: store.database }, new Date(Date.now() + LIFETIME_MS - 60_000))).toBe(0)
      expect(clientIds(store)).toEqual([clientId])
      expect(await sweepUnconsentedOAuthClients({ DB: store.database }, new Date(Date.now() + LIFETIME_MS + 60_000))).toBe(1)
      expect(clientIds(store)).toEqual([])
    } finally {
      store.close()
    }
  })

  it('keeps a client a member approved, and one holding a token', async () => {
    const store = await migrationStore()
    try {
      seedMember(store, 'member-a')
      const consented = await register(store)
      const tokened = await register(store)
      const at = new Date().toISOString()
      store.sqlite.prepare(
        `INSERT INTO "oauthConsent" ("id", "clientId", "userId", "scopes", "createdAt", "updatedAt") VALUES ('k', ?, 'member-a', '', ?, ?)`,
      ).run(consented, at, at)
      store.sqlite.prepare(
        `INSERT INTO "oauthRefreshToken" ("id", "token", "clientId", "userId", "expiresAt", "createdAt", "scopes") VALUES ('r', 't', ?, 'member-a', ?, ?, '')`,
      ).run(tokened, at, at)
      expect(await sweepUnconsentedOAuthClients({ DB: store.database }, new Date(Date.now() + LIFETIME_MS * 10))).toBe(0)
      expect(clientIds(store).sort()).toEqual([consented, tokened].sort())
    } finally {
      store.close()
    }
  })

  it('names a missing database rather than reporting nothing swept', async () => {
    await expect(sweepUnconsentedOAuthClients({})).rejects.toMatchObject({ name: 'BindingMissing' })
  })
})

describe('request limits', () => {
  const registration = () => new Request(`${BASE_URL}/api/auth/oauth2/register`, {
    headers: { 'CF-Connecting-IP': '203.0.113.7' },
    method: 'POST',
  })

  it('counts client registrations per address on their own limiter', async () => {
    const limit = vi.fn(async () => ({ success: false }))
    const publicLimit = vi.fn(async () => ({ success: true }))
    const refused = await limitRequest(registration(), { OAUTH_REGISTRATION_LIMITER: { limit }, PUBLIC_READ_LIMITER: { limit: publicLimit } })
    expect(refused?.status).toBe(429)
    expect(limit).toHaveBeenCalledWith({ key: '203.0.113.7' })
    expect(publicLimit).not.toHaveBeenCalled()
  })

  it('closes registration when its limiter is not bound', async () => {
    expect((await limitRequest(registration(), {}))?.status).toBe(503)
  })

  it('leaves other auth requests to the provider', async () => {
    const limit = vi.fn(async () => ({ success: false }))
    expect(await limitRequest(new Request(`${BASE_URL}/api/auth/oauth2/token`, { method: 'POST' }), { OAUTH_REGISTRATION_LIMITER: { limit } })).toBeNull()
    expect(await limitRequest(new Request(`${BASE_URL}/api/auth/oauth2/register`), { OAUTH_REGISTRATION_LIMITER: { limit } })).toBeNull()
    expect(limit).not.toHaveBeenCalled()
  })
})

describe('registering a stock MCP client', () => {
  // What every MCP SDK sends: no `application_type`, and a loopback callback.
  const stockRegistration = (extra: { application_type?: string; redirect_uris?: string[] } = {}) => new Request(`${BASE_URL}/api/auth/oauth2/register`, {
    body: JSON.stringify({ client_name: 'agent', redirect_uris: ['http://127.0.0.1:33418/callback'], token_endpoint_auth_method: 'none', ...extra }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  })

  async function registerThroughRoute(request: Request) {
    const store = await migrationStore()
    try {
      const auth = configureAuth(store.database, BASE_URL, 'test-secret-that-is-long-enough-32', 'g', 'g-secret')
      return await auth.handler(await prepareOAuthRegistration(request))
    } finally {
      store.close()
    }
  }

  it('is registered as the native app RFC 8252 says it is', async () => {
    const response = await registerThroughRoute(stockRegistration())
    expect(response.status).toBe(201)
    expect(z.object({ application_type: z.literal('native') }).parse(await response.json()).application_type).toBe('native')
  })

  it('leaves an explicit application_type for the provider to judge', async () => {
    const response = await registerThroughRoute(stockRegistration({ application_type: 'web' }))
    expect(response.status).toBe(400)
  })

  it('leaves a registration with a website redirect under the provider default', async () => {
    const prepared = await prepareOAuthRegistration(stockRegistration({ redirect_uris: ['http://127.0.0.1:1/cb', 'https://agent.example/cb'] }))
    expect(JSON.parse(await prepared.text())).not.toHaveProperty('application_type')
  })

  it('passes a body that is not JSON through for the provider to refuse', async () => {
    const prepared = await prepareOAuthRegistration(new Request(`${BASE_URL}/api/auth/oauth2/register`, { body: 'nope', method: 'POST' }))
    expect(await prepared.text()).toBe('nope')
  })

  it('refuses an oversized registration body before parsing or reaching D1', async () => {
    const oversized = JSON.stringify({
      client_name: 'x'.repeat(MAX_OAUTH_REGISTRATION_BYTES),
      redirect_uris: ['http://127.0.0.1:33418/callback'],
    })
    await expect(prepareOAuthRegistration(new Request(`${BASE_URL}/api/auth/oauth2/register`, {
      body: oversized,
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    }))).rejects.toBeInstanceOf(OAuthRegistrationTooLargeError)

    await expect(prepareOAuthRegistration(new Request(`${BASE_URL}/api/auth/oauth2/register`, {
      body: '{}',
      headers: { 'content-length': String(MAX_OAUTH_REGISTRATION_BYTES + 1), 'content-type': 'application/json' },
      method: 'POST',
    }))).rejects.toBeInstanceOf(OAuthRegistrationTooLargeError)
  })

  it.each([
    ['remote plain http', { redirect_uris: ['http://attacker.example/cb'] }],
    ['javascript redirect', { redirect_uris: ['javascript:alert(1)'] }],
    ['data redirect', { redirect_uris: ['data:text/html,hi'] }],
    ['skip_consent', { redirect_uris: ['https://agent.example/cb'], skip_consent: true }],
    ['unauthenticated client_credentials', { grant_types: ['client_credentials'], redirect_uris: ['https://agent.example/cb'] }],
  ])('refuses %s on unauthenticated dynamic client registration', async (_label, body) => {
    const response = await registerThroughRoute(new Request(`${BASE_URL}/api/auth/oauth2/register`, {
      body: JSON.stringify({ client_name: 'Probe', token_endpoint_auth_method: 'none', ...body }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    }))
    expect(response.status).toBe(400)
  })
})
