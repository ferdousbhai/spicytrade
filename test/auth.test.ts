import { readdir } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { authClient } from '../src/data/auth-client'
import {
  MCP_CONSENT_PAGE,
  MCP_LOGIN_PAGE,
  configureAuth,
  getAuthenticatedIdentity,
  isOwnerEmail,
  mcpResourceIdentifier,
  parseTrustedProfileImage,
} from '../src/server/auth'
import { migrationStore, type SqliteD1Store } from './sqlite-d1'

describe('authorized app identity', () => {
  it('grants owner authority only to the exact Google account', () => {
    expect(isOwnerEmail('ferdousbd@gmail.com')).toBe(true)
    expect(isOwnerEmail('FERDOUSBD@GMAIL.COM')).toBe(true)
    expect(isOwnerEmail('another@example.com')).toBe(false)
    expect(isOwnerEmail('ferdousbd@gmail.com.example.com')).toBe(false)
  })

  it('answers a request with no session cookie without building the auth runtime', async () => {
    // No database and no secrets: building the runtime would throw, so resolving to null is
    // the proof that the anonymous path never reached it.
    await expect(getAuthenticatedIdentity(new Request('https://spicy.trade/api/viewer'), {})).resolves.toBeNull()
    await expect(getAuthenticatedIdentity(new Request('https://spicy.trade/api/viewer', {
      headers: { cookie: 'spice.purge=1' },
    }), {})).resolves.toBeNull()
  })

  it('names a configuration failure by its code, which is all a failure log records', async () => {
    await expect(getAuthenticatedIdentity(new Request('https://spicy.trade/api/viewer', {
      headers: { cookie: '__Secure-better-auth.session_token=abc' },
    }), {})).rejects.toMatchObject({ name: 'AuthDatabaseMissing' })
  })
})

describe('MCP authorization server', () => {
  /*
   * Adding the OAuth provider changes the auth surface the whole site signs in through, and the
   * discovery documents are the only thing standing between a client and an unusable 401. Both
   * are exercised against the real migration schema rather than a stub, because a missing table
   * is exactly the failure this would otherwise ship.
   */
  async function authFor(store: SqliteD1Store) {
    return configureAuth(
      store.database,
      'https://spicy.trade',
      'test-secret-that-is-long-enough-32',
      'google-client-id',
      'google-client-secret',
    )
  }

  it('publishes protected-resource metadata bound to the MCP endpoint', async () => {
    const store = await migrationStore()
    try {
      const auth = await authFor(store)
      // Served at the ORIGIN, not under the auth base path -- unlike the authorization-server
      // metadata, which is only under it. The two are asymmetric, a client fetches both from the
      // root, and a 404 on either reads as "this server has no OAuth", so both are pinned.
      const response = await auth.handler(new Request(
        'https://spicy.trade/.well-known/oauth-protected-resource/mcp',
      ))
      expect(response.status).toBe(200)
      const body = z.object({
        authorization_servers: z.array(z.string()).min(1),
        resource: z.string(),
      }).parse(await response.json())
      // The audience every issued token is bound to. It must be the endpoint, not the origin.
      expect(body.resource).toBe(mcpResourceIdentifier('https://spicy.trade'))
    } finally {
      store.close()
    }
  })

  it('advertises a registration endpoint, since MCP clients register themselves', async () => {
    const store = await migrationStore()
    try {
      const auth = await authFor(store)
      const response = await auth.handler(new Request(
        'https://spicy.trade/api/auth/.well-known/oauth-authorization-server',
      ))
      expect(response.status).toBe(200)
      const body = z.object({
        authorization_endpoint: z.string(),
        registration_endpoint: z.string(),
        token_endpoint: z.string(),
      }).parse(await response.json())
      // Without dynamic client registration a client cannot obtain credentials at all, and the
      // endpoint is only advertised when it is explicitly enabled.
      expect(body.registration_endpoint).toContain('/oauth2/register')
      expect(body.authorization_endpoint).toContain('/oauth2/authorize')
    } finally {
      store.close()
    }
  })

  it('still serves the Google sign-in the site depends on', async () => {
    const store = await migrationStore()
    try {
      const auth = await authFor(store)
      const response = await auth.handler(new Request('https://spicy.trade/api/auth/sign-in/social', {
        body: JSON.stringify({ callbackURL: '/', provider: 'google' }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      }))
      // A redirect URL back to Google is the whole point; anything else means the provider stack
      // broke the flow the site's own sign-in button uses.
      expect(response.status).toBe(200)
      const body = z.object({ url: z.string() }).parse(await response.json())
      expect(body.url).toContain('accounts.google.com')
    } finally {
      store.close()
    }
  })
})

describe('authorization pages', () => {
  // The provider redirects a browser to these mid-flow. A path with no route behind it is a 404
  // holding a live authorization request, which is how the first version of this shipped.
  it.each([MCP_LOGIN_PAGE, MCP_CONSENT_PAGE])('%s is a real route', async (page) => {
    const routes = await readdir(new URL('../src/routes/', import.meta.url))
    // Dots are path separators, and a path that also has children is served by its `.index`
    // sibling: `/authorize` is `authorize.index.tsx`, `/authorize/consent` is
    // `authorize.consent.tsx`. Either spelling counts as the route existing.
    const base = page.replace(/^\//, '').replaceAll('/', '.')
    expect(routes.filter((file) => file === `${base}.tsx` || file === `${base}.index.tsx`)).not.toEqual([])
  })
})

describe('Google profile image', () => {
  it('passes an https URL through unchanged and drops missing, non-https, or unparseable values', () => {
    const image = 'https://lh3.googleusercontent.com/a/ACg8ocJ=s96-c'
    expect(parseTrustedProfileImage(image)).toBe(image)
    for (const bad of [undefined, null, '', 'http://lh3.googleusercontent.com/a/x', 'javascript:alert(1)', 'data:image/png;base64,AAAA', 'lh3.googleusercontent.com/a/x']) {
      expect(parseTrustedProfileImage(bad)).toBeUndefined()
    }
  })
})

describe('browser auth client', () => {
  it('navigates only to safe redirect URLs on social sign-in and surfaces errors', async () => {
    const assign = vi.fn()
    vi.stubGlobal('window', { location: { assign } })
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ redirect: true, url: 'https://accounts.google.com/o/oauth2/auth' })))
    await expect(authClient.signIn.social({ callbackURL: '/watch', provider: 'google' })).resolves.toEqual({ error: null })
    expect(assign).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/auth')

    assign.mockClear()
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ redirect: true, url: 'javascript:alert(1)' })))
    await expect(authClient.signIn.social({ callbackURL: '/watch', provider: 'google' })).resolves.toEqual({ error: null })
    expect(assign).not.toHaveBeenCalled()

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ message: 'Sign-out failed' }, { status: 500 })))
    await expect(authClient.signOut()).resolves.toEqual({ error: { message: 'Sign-out failed' } })
  })
})
