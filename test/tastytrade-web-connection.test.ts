import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { BROKER_CONSENT_TTL_MS } from '../src/domain/broker-consent'
import { tastytradeCallback } from '../src/server/broker-consents'
import { type AppEnv } from '../src/server/env'
import { quoteTokenFromRequest } from '../src/server/market-feed-contracts'
import {
  clearedConnectionCookies,
  endWebConnection,
  serveMemberQuotes,
  serveMemberStream,
  startWebConnection,
} from '../src/server/tastytrade-web-connection'
import { clearMemberAccessTokenCache } from '../src/server/tastytrade-member-grant'
import { resetBrokerApi, setBrokerApi } from '../src/server/tastytrade'
import { stubBroker } from './broker-stub'
import { memberQuotesFixture } from './fixtures/market'

const ORIGIN = 'https://spicy.trade'
const NOW = new Date('2026-12-30T15:00:00.000Z')
const later = (ms: number) => new Date(NOW.getTime() + ms)
const DAY_MS = 24 * 60 * 60 * 1_000
const REFRESH_TOKEN = 'refresh-token-of-member-a'
const ACCESS_TOKEN = 'access-token-of-member-a'

const as = (id: string) => async () => ({ email: `${id}@example.com`, id, name: 'Member' })
const nobody = async () => null
const broker = stubBroker()

/** A browser: it keeps what `Set-Cookie` says, drops what expires, and sends the rest back. */
class Browser {
  readonly jar = new Map<string, string>()
  readonly attributes = new Map<string, string>()

  keep(response: Response): Response {
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split('; ')
      const name = pair!.slice(0, pair!.indexOf('='))
      if (attributes.includes('Max-Age=0')) this.jar.delete(name)
      else this.jar.set(name, pair!.slice(name.length + 1))
      this.attributes.set(name, attributes.join('; '))
    }
    return response
  }

  request(path: string, init: RequestInit = {}): Request {
    const headers = new Headers(init.headers)
    if (!headers.has('Origin')) headers.set('Origin', ORIGIN)
    if (this.jar.size) headers.set('cookie', [...this.jar].map(([name, value]) => `${name}=${value}`).join('; '))
    return new Request(`${ORIGIN}${path}`, { ...init, headers })
  }
}

let env: AppEnv
let browser: Browser
let tokenRequests: Array<{ body: Record<string, string>; path: string }>
let answer: (path: string, body: Record<string, string>) => Response

beforeEach(() => {
  vi.clearAllMocks()
  clearMemberAccessTokenCache()
  resetBrokerApi()
  setBrokerApi(broker)
  broker.loadMemberQuotes.mockResolvedValue(memberQuotesFixture().slice(0, 1))
  env = {
    AUTH_BASE_URL: ORIGIN,
    BETTER_AUTH_SECRET: 'test-secret-that-is-long-enough-32',
    TASTYTRADE_API_BASE: 'https://tastytrade.test',
    TASTYTRADE_OAUTH_CLIENT_ID: 'app-id',
    TASTYTRADE_OAUTH_CLIENT_SECRET: { get: async () => 'app-secret' },
  }
  browser = new Browser()
  tokenRequests = []
  answer = () => Response.json({ access_token: ACCESS_TOKEN, expires_in: 900, refresh_token: REFRESH_TOKEN, scope: 'read' })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    const body = z.record(z.string(), z.string()).parse(JSON.parse(String(init?.body)))
    tokenRequests.push({ body, path })
    return answer(path, body)
  }))
})

/** Presses Connect and returns tastytrade's approval address. */
async function start(returnTo = '/watch', member = 'member-a'): Promise<URL> {
  const response = browser.keep(await startWebConnection(
    browser.request(`/api/brokers/tastytrade/web?returnTo=${encodeURIComponent(returnTo)}`, { method: 'POST' }), env, NOW, as(member),
  ))
  expect(response.status).toBe(200)
  return new URL(z.object({ url: z.string() }).parse(await response.json()).url)
}

async function comeBack(approval: URL, options: { at?: Date; member?: string; query?: Record<string, string>; via?: Browser } = {}): Promise<Response> {
  const query = new URLSearchParams({ ...(options.query ?? { code: 'one-time-code' }), state: approval.searchParams.get('state')! })
  const via = options.via ?? browser
  return via.keep(await tastytradeCallback(
    via.request(`/api/brokers/tastytrade/callback?${query}`), env, options.at ?? NOW, as(options.member ?? 'member-a'),
  ))
}

async function connect(): Promise<void> {
  expect((await comeBack(await start())).status).toBe(303)
  tokenRequests = []
}

const readQuotes = (at = NOW, member = 'member-a') => serveMemberQuotes(
  browser.request('/api/market-quotes?symbols=SPY,NVDA'), env, at, as(member),
)
const connected = () => [...browser.jar.keys()].sort()

describe('connecting tastytrade on the site', () => {
  it('asks for read access alone and returns to the page it started from', async () => {
    const approval = await start('/options/NVDA')
    expect(approval.searchParams.get('scope')).toBe('read')
    const response = await comeBack(approval)
    expect(response.status).toBe(303)
    expect(response.headers.get('Location')).toBe('/options/NVDA')
    expect(connected()).toEqual(['__Host-st_tt_access', '__Host-st_tt_refresh', 'st_tt_connected'])
  })

  it('keeps the login out of reach of page script, and unreadable in the cookie itself', async () => {
    await connect()
    for (const name of ['__Host-st_tt_access', '__Host-st_tt_refresh']) {
      expect(browser.attributes.get(name)).toContain('HttpOnly; SameSite=Strict; Secure; Path=/')
      expect(browser.jar.get(name)).not.toContain(ACCESS_TOKEN)
      expect(atob(browser.jar.get(name)!.split('.')[1]!.replaceAll('-', '+').replaceAll('_', '/'))).not.toContain('member-a')
    }
    // The one cookie script can read says only that a connection exists.
    expect(browser.attributes.get('st_tt_connected')).not.toContain('HttpOnly')
    expect(browser.jar.get('st_tt_connected')).toBe('1')
  })

  it.each(['//evil.test/x', 'https://evil.test/x', '/\\evil.test', '/..//evil.test', 'javascript:alert(1)'])(
    'never returns off the site for %s',
    async (returnTo) => {
      const location = (await comeBack(await start(returnTo))).headers.get('Location')!
      expect(new URL(location, ORIGIN).origin).toBe(ORIGIN)
      expect(location).toMatch(/^\/(?!\/)/)
    },
  )

  it('refuses an approval finished in another browser or another account', async () => {
    const approval = await start()
    expect((await comeBack(approval, { via: new Browser() })).status).toBe(403)
    expect((await comeBack(approval, { member: 'member-b' })).status).toBe(403)
    expect(tokenRequests).toEqual([])
    expect(connected()).toEqual([])
  })

  it('refuses an expired, altered or declined approval without spending the code', async () => {
    const approval = await start()
    expect((await comeBack(approval, { at: later(BROKER_CONSENT_TTL_MS) })).status).toBe(400)
    const altered = await start()
    // A whole character in the middle, always to a different one: the last one can carry unused bits.
    altered.searchParams.set('state', altered.searchParams.get('state')!.replace(/(.{40})(.)/, (_, head: string, char: string) => head + (char === 'A' ? 'B' : 'A')))
    expect((await comeBack(altered)).status).toBe(400)
    expect((await comeBack(await start(), { query: { error: 'access_denied' } })).status).toBe(400)
    expect(tokenRequests).toEqual([])
  })

  it('keeps nothing, and revokes, when tastytrade grants trading as well', async () => {
    answer = (path) => (path === '/oauth/token'
      ? Response.json({ access_token: ACCESS_TOKEN, expires_in: 900, refresh_token: REFRESH_TOKEN, scope: 'read trade' })
      : new Response(null, { status: 200 }))
    const response = await comeBack(await start())
    expect(response.status).toBe(502)
    expect(connected()).toEqual([])
    expect(tokenRequests.at(-1)).toMatchObject({ body: { token: REFRESH_TOKEN }, path: '/oauth/revoke' })
  })

  it('needs a signed-in member on this origin to start or end', async () => {
    const path = '/api/brokers/tastytrade/web'
    expect((await startWebConnection(browser.request(path, { method: 'POST' }), env, NOW, nobody)).status).toBe(401)
    const foreign = { headers: { Origin: 'https://evil.test' }, method: 'POST' }
    expect((await startWebConnection(browser.request(path, foreign), env, NOW, as('member-a'))).status).toBe(403)
    expect((await endWebConnection(browser.request(path, { ...foreign, method: 'DELETE' }), env, as('member-a'))).status).toBe(403)
  })
})

describe('a connected member\'s quotes', () => {
  it('are read on their own token and never cached', async () => {
    await connect()
    const response = await readQuotes()
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toContain('no-store')
    expect(broker.loadMemberQuotes).toHaveBeenCalledExactlyOnceWith(env, ['SPY', 'NVDA'], { accessToken: ACCESS_TOKEN, broker: 'tastytrade' })
    expect(tokenRequests).toEqual([])
  })

  it('are refused to a visitor, and to a member with no connection', async () => {
    expect((await serveMemberQuotes(browser.request('/api/market-quotes?symbols=SPY'), env, NOW, nobody)).status).toBe(401)
    expect((await readQuotes()).status).toBe(401)
    expect(broker.loadMemberQuotes).not.toHaveBeenCalled()
  })

  it('cannot be read with cookies copied from another member', async () => {
    await connect()
    expect((await readQuotes(NOW, 'member-b')).status).toBe(401)
    expect(broker.loadMemberQuotes).not.toHaveBeenCalled()
  })

  it.each(['', '?symbols=', '?symbols=SPY,../accounts'])('refuses the symbols %j before opening the login', async (query) => {
    await connect()
    expect((await serveMemberQuotes(browser.request(`/api/market-quotes${query}`), env, NOW, as('member-a'))).status).toBe(400)
  })

  it('renew an expiring token, and end 30 days after the last use', async () => {
    await connect()
    answer = () => Response.json({ access_token: 'second-access-token', expires_in: 900 })
    browser.keep(await readQuotes(later(15 * 60_000)))
    expect(tokenRequests).toMatchObject([{ body: { grant_type: 'refresh_token', refresh_token: REFRESH_TOKEN }, path: '/oauth/token' }])
    expect(broker.loadMemberQuotes.mock.lastCall?.[2]).toEqual({ accessToken: 'second-access-token', broker: 'tastytrade' })
    // The renewal restarted the clock, so the connection outlives its first 30 days.
    expect((await readQuotes(later(30 * DAY_MS + 60_000))).status).toBe(200)
    expect((await readQuotes(later(31 * DAY_MS))).status).toBe(401)
  })

  it('end the connection when tastytrade rejects the login, but not when it is merely down', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await connect()
    answer = () => new Response('', { status: 503 })
    expect(browser.keep(await readQuotes(later(DAY_MS))).status).toBe(502)
    expect(connected()).toContain('__Host-st_tt_refresh')
    answer = () => new Response('', { status: 401 })
    expect(browser.keep(await readQuotes(later(DAY_MS))).status).toBe(401)
    expect(connected()).toEqual([])
  })
})

describe('a connected member\'s live stream', () => {
  const upgrade = { headers: { Upgrade: 'websocket' } }

  it('hands their quote token to their own relay, never to the browser', async () => {
    await connect()
    const relayed: Request[] = []
    const getByName = vi.fn((_name: string) => ({
      fetch: async (request: Request) => { relayed.push(request); return new Response('relayed') },
      readOptionGreeks: vi.fn(),
    }))
    env.MARKET_FEED = { getByName }
    broker.loadQuoteToken.mockResolvedValue({ token: 'quote-token', url: 'wss://dxlink.test' })
    const response = await serveMemberStream(browser.request('/api/stream?symbols=SPY', upgrade), env, NOW, as('member-a'))
    expect(await response.text()).toBe('relayed')
    expect(quoteTokenFromRequest(relayed[0]!)).toEqual({ token: 'quote-token', url: 'wss://dxlink.test' })
    expect(relayed[0]!.headers.get('cookie')).toBeNull()
    expect(relayed[0]!.url).not.toContain('quote-token')
    // One relay per quote token, under a name that does not reveal it.
    expect(getByName.mock.calls[0]![0]).not.toContain('quote-token')
  })

  it('refuses a visitor, another origin and a member with no connection', async () => {
    const getByName = vi.fn()
    env.MARKET_FEED = { getByName }
    const stream = (init: RequestInit, identity: Parameters<typeof serveMemberStream>[3]) => (
      serveMemberStream(browser.request('/api/stream?symbols=SPY', init), env, NOW, identity)
    )
    expect((await stream(upgrade, nobody)).status).toBe(401)
    expect((await stream(upgrade, as('member-a'))).status).toBe(401)
    const crossOrigin = await stream({ headers: { Origin: 'https://evil.test' } }, as('member-a'))
    expect(crossOrigin.status).toBe(403)
    expect(crossOrigin.headers.get('Cache-Control')).toBe('no-store')
    expect(getByName).not.toHaveBeenCalled()
  })
})

describe('disconnecting', () => {
  it('revokes the login at tastytrade and forgets it here', async () => {
    await connect()
    answer = () => new Response(null, { status: 200 })
    const response = browser.keep(await endWebConnection(
      browser.request('/api/brokers/tastytrade/web', { method: 'DELETE' }), env, as('member-a'),
    ))
    expect(response.status).toBe(204)
    expect(tokenRequests).toMatchObject([{ body: { token: REFRESH_TOKEN }, path: '/oauth/revoke' }])
    expect(connected()).toEqual([])
  })

  it('leaves nothing behind after sign-out', async () => {
    await connect()
    const headers = new Headers()
    for (const line of clearedConnectionCookies()) headers.append('Set-Cookie', line)
    browser.keep(new Response(null, { headers }))
    expect(connected()).toEqual([])
  })
})
