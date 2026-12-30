import { describe, expect, it } from 'vitest'

import {
  authenticateRequest,
  finalizeDocumentResponse,
  jsonPublic,
} from '../src/server/http'
import { SPICE_DEPLOYMENT_ID_HEADER } from '../src/domain/deployment'
import { STORAGE_PURGE_COOKIE } from '../src/domain/storage-purge'

describe('document response', () => {
  const html = () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
  const nonce = 'test-nonce'

  it('asks a browser without the receipt to purge its storage, and leaves it a receipt', () => {
    const response = finalizeDocumentResponse(new Request('https://spicy.trade/'), html(), nonce)
    expect(response.headers.get('cache-control')).toBe('no-cache')
    expect(response.headers.get(SPICE_DEPLOYMENT_ID_HEADER)).toBe('test')
    expect(response.headers.get('clear-site-data')).toBe('"cache", "storage"')
    expect(response.headers.get('set-cookie')).toBe(`${STORAGE_PURGE_COOKIE}=1; Max-Age=31536000; Path=/; SameSite=Lax; Secure`)
  })

  it('does not purge a browser that carries the current receipt', () => {
    const response = finalizeDocumentResponse(
      new Request('https://spicy.trade/', { headers: { cookie: `session=abc; ${STORAGE_PURGE_COOKIE}=1` } }),
      html(),
      nonce,
    )
    expect(response.headers.get('cache-control')).toBe('no-cache')
    expect(response.headers.has('clear-site-data')).toBe(false)
    expect(response.headers.has('set-cookie')).toBe(false)
  })

  it('purges again when the receipt is from an older generation', () => {
    const response = finalizeDocumentResponse(
      new Request('https://spicy.trade/', { headers: { cookie: `${STORAGE_PURGE_COOKIE}=0` } }),
      html(),
      nonce,
    )
    expect(response.headers.get('clear-site-data')).toBe('"cache", "storage"')
  })

  it('leaves the Secure attribute off the receipt where the local dev server could not set it', () => {
    const response = finalizeDocumentResponse(new Request('http://localhost:3000/'), html(), nonce)
    expect(response.headers.get('set-cookie')).toBe(`${STORAGE_PURGE_COOKIE}=1; Max-Age=31536000; Path=/; SameSite=Lax`)
  })

  it('adds security headers to 3xx document redirects without setting purge cookies', () => {
    const redirect = new Response(null, { headers: { location: '/dd' }, status: 301 })
    const response = finalizeDocumentResponse(new Request('https://spicy.trade/'), redirect, nonce)
    expect(response.status).toBe(301)
    expect(response.headers.get('location')).toBe('/dd')
    expect(response.headers.get('strict-transport-security')).toBe('max-age=31536000')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('permissions-policy')).toBeTruthy()
    expect(response.headers.has('clear-site-data')).toBe(false)
    expect(response.headers.has('set-cookie')).toBe(false)
  })

  it('touches nothing but documents', () => {
    const json = new Response('{}', { headers: { 'content-type': 'application/json' } })
    const response = finalizeDocumentResponse(new Request('https://spicy.trade/api/viewer'), json, nonce)
    expect(response).toBe(json)
    expect(response.headers.has('clear-site-data')).toBe(false)
  })
})

describe('personal API authorization', () => {
  it('reports runtime authentication failure as temporary unavailability', async () => {
    // A session cookie is what reaches the runtime at all; without one the answer is a plain 401.
    const answer = await authenticateRequest(new Request('https://spice.test/api/favorites', {
      headers: { cookie: '__Secure-better-auth.session_token=abc' },
    }), {})
    const response = 'response' in answer ? answer.response : undefined
    expect(response?.status).toBe(503)
    await expect(response?.json()).resolves.toEqual({ error: 'Authentication is temporarily unavailable' })
  })

  it('allows a signed-in member only through the same-origin authenticated boundary', async () => {
    const identity = async () => ({ email: 'member@example.com', id: 'member-1', name: 'Member' })
    const accepted = await authenticateRequest(new Request('https://spice.test/api/favorites', {
      method: 'POST',
      headers: { Origin: 'https://spice.test' },
    }), {}, true, identity)
    expect(accepted).toEqual({ identity: await identity() })

    const rejected = await authenticateRequest(new Request('https://spice.test/api/favorites', {
      method: 'POST',
      headers: { Origin: 'https://attacker.test' },
    }), {}, true, identity)
    expect('response' in rejected ? rejected.response.status : undefined).toBe(403)
  })
})

describe('public responses', () => {
  it('allows only a short shared cache window for account-free market data', () => {
    const response = jsonPublic({ status: 'ok' })
    expect(response.headers.get('cache-control')).toBe('public, max-age=30, s-maxage=60')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get(SPICE_DEPLOYMENT_ID_HEADER)).toBe('test')
  })
})
