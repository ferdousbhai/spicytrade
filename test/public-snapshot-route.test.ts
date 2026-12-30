import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { type MarketSnapshot } from '../src/domain/market'
import { SPICE_DEPLOYMENT_ID_HEADER } from '../src/domain/deployment'
import { PUBLIC_RESPONSE_CACHE_CONTROL } from '../src/server/http'
import {
  type PublicSnapshotCache,
  PRE_SESSION_REFRESH_MS,
  servePublicSnapshot,
  sessionRefreshDue,
  SNAPSHOT_CACHED_AT_HEADER,
  snapshotEtag,
} from '../src/server/public-snapshot-cache'
import { resetBrokerApi, setBrokerApi, type StoredPublicMarketSnapshot } from '../src/server/tastytrade'
import { stubBroker } from './broker-stub'
import { marketSnapshotFixture } from './fixtures/market'

const NOW = Date.parse('2026-08-28T12:00:00.000Z')
const SNAPSHOT_URL = 'https://spicy.trade/api/public-snapshot'
const broker = stubBroker()

class MemoryPublicSnapshotCache implements PublicSnapshotCache {
  matchedUrls: string[] = []
  putCalls = 0

  constructor(private response?: Response) {}

  async match(request: Request): Promise<Response | undefined> {
    this.matchedUrls.push(request.url)
    return this.response?.clone()
  }

  async put(_request: Request, response: Response): Promise<void> {
    this.putCalls += 1
    this.response = response.clone()
  }

  current(): Response | undefined {
    return this.response?.clone()
  }
}

/** Collects what the route scheduled past the response, so a test can wait for it. */
class Background {
  tasks: Promise<unknown>[] = []
  schedule = (task: Promise<unknown>): void => { this.tasks.push(task) }
  async settle(): Promise<void> { await Promise.all(this.tasks) }
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE

function publicSnapshot(overrides: Partial<MarketSnapshot> = {}): MarketSnapshot {
  return { ...marketSnapshotFixture(), syncedAt: new Date(NOW).toISOString(), ...overrides }
}

function retainedCopy(age: number, label: string): Response {
  return Response.json({ label }, {
    headers: {
      'Cache-Control': 'public, max-age=80',
      [SPICE_DEPLOYMENT_ID_HEADER]: 'previous-deployment',
      [SNAPSHOT_CACHED_AT_HEADER]: new Date(NOW - age).toISOString(),
    },
  })
}

/** A snapshot as the store returns it, whose session was last asked for this long ago. */
function stored(sessionAgeMs: number, overrides: Partial<MarketSnapshot> = {}): StoredPublicMarketSnapshot {
  return { sessionObservedAt: new Date(NOW - sessionAgeMs).toISOString(), snapshot: publicSnapshot(overrides) }
}

/** An open session whose bell is still ahead: nothing about it is worth asking for again. */
const OPEN = { marketClosesAt: new Date(NOW + HOUR).toISOString(), marketState: 'open' as const }

function serve(cache: PublicSnapshotCache, background = new Background()): Promise<Response> {
  return servePublicSnapshot(new Request(SNAPSHOT_URL), {}, cache, background.schedule, NOW)
}

beforeEach(() => {
  vi.clearAllMocks()
  // clearAllMocks drops recorded calls but keeps implementations, so each case restores the
  // defaults it depends on rather than inheriting whatever the previous one installed.
  broker.loadStoredPublicMarketSnapshot.mockResolvedValue(stored(MINUTE, OPEN))
  broker.refreshPublicMarket.mockResolvedValue(undefined)
  setBrokerApi(broker)
})

afterEach(() => resetBrokerApi())

describe('public snapshot route cache', () => {
  it('serves a fresh retained copy without reading the store', async () => {
    const cache = new MemoryPublicSnapshotCache(retainedCopy(30_000, 'fresh'))
    const background = new Background()

    const response = await serve(cache, background)

    await expect(response.json()).resolves.toEqual({ label: 'fresh' })
    expect(response.headers.get('Cache-Control')).toBe(PUBLIC_RESPONSE_CACHE_CONTROL)
    expect(response.headers.get(SPICE_DEPLOYMENT_ID_HEADER)).toBe('test')
    expect(background.tasks).toHaveLength(0)
    expect(broker.loadStoredPublicMarketSnapshot).not.toHaveBeenCalled()
    expect(cache.putCalls).toBe(0)
    expect(cache.matchedUrls).toEqual([
      'https://spicy.trade/api/public-snapshot?schema=7&deployment=test&copy=fresh',
    ])
  })

  it('ignores a query it does not define, so a visitor cannot create cache shards', async () => {
    const cache = new MemoryPublicSnapshotCache(retainedCopy(30_000, 'whole'))
    const response = await servePublicSnapshot(new Request(`${SNAPSHOT_URL}?fields=session`), {}, cache, () => undefined, NOW)
    await expect(response.json()).resolves.toEqual({ label: 'whole' })
    expect(cache.matchedUrls).toEqual([
      'https://spicy.trade/api/public-snapshot?schema=7&deployment=test&copy=fresh',
    ])
  })

  it('answers 304 when nothing but the reading instant changed', async () => {
    const etag = snapshotEtag(publicSnapshot({ ...OPEN, syncedAt: new Date(NOW - HOUR).toISOString() }))
    const response = await servePublicSnapshot(
      new Request(SNAPSHOT_URL, { headers: { 'If-None-Match': etag } }),
      {},
      new MemoryPublicSnapshotCache(),
      new Background().schedule,
      NOW,
    )
    expect(response.status).toBe(304)
    expect(await response.text()).toBe('')
    expect(response.headers.get(SNAPSHOT_CACHED_AT_HEADER)).toBe(new Date(NOW).toISOString())
  })

  it('serves a stale retained copy at once and rebuilds it behind the response', async () => {
    // The store answers only once released, which is what proves the reader never waited on it.
    let release!: (answer: StoredPublicMarketSnapshot) => void
    broker.loadStoredPublicMarketSnapshot.mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    const cache = new MemoryPublicSnapshotCache(retainedCopy(61_000, 'stale'))
    const background = new Background()

    const response = await serve(cache, background)
    await expect(response.json()).resolves.toEqual({ label: 'stale' })
    expect(cache.putCalls).toBe(0)

    release(stored(MINUTE, OPEN))
    await background.settle()

    expect(cache.putCalls).toBe(1)
    await expect(cache.current()?.json()).resolves.toMatchObject({ marketState: 'open' })
    expect(cache.current()?.headers.get(SNAPSHOT_CACHED_AT_HEADER)).toBe(new Date(NOW).toISOString())
  })

  it('answers from the store on a cache miss and never makes the reader wait for the provider', async () => {
    let finish!: () => void
    broker.refreshPublicMarket.mockReturnValue(new Promise((resolve) => { finish = () => resolve(undefined) }))
    const cache = new MemoryPublicSnapshotCache()
    const background = new Background()

    const response = await serve(cache, background)

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe(PUBLIC_RESPONSE_CACHE_CONTROL)
    // The copy outlives its fresh minute by one provider request, so a stale one is there to serve.
    expect(cache.current()?.headers.get('Cache-Control')).toBe('public, max-age=80')
    finish()
    await background.settle()
  })

  it('carries what the refresh wrote into the retained copy', async () => {
    broker.loadStoredPublicMarketSnapshot
      .mockResolvedValueOnce(stored(12 * HOUR, { marketState: 'closed', marketOpensAt: new Date(NOW - 1).toISOString() }))
      .mockResolvedValueOnce(stored(12 * HOUR, { marketState: 'closed', marketOpensAt: new Date(NOW - 1).toISOString() }))
      .mockResolvedValue(stored(0, OPEN))
    const cache = new MemoryPublicSnapshotCache()
    const background = new Background()

    await expect((await serve(cache, background)).json()).resolves.toMatchObject({ marketState: 'closed' })
    await background.settle()

    expect(broker.refreshPublicMarket).toHaveBeenCalledExactlyOnceWith({}, { session: true })
    await expect(cache.current()?.json()).resolves.toMatchObject({ marketState: 'open' })
  })

  it('runs one refresh for a burst of stale readers', async () => {
    const cache = new MemoryPublicSnapshotCache()
    const background = new Background()

    const responses = await Promise.all([serve(cache, background), serve(cache, background), serve(cache, background)])
    await background.settle()

    for (const response of responses) expect(response.status).toBe(200)
    expect(broker.refreshPublicMarket).toHaveBeenCalledTimes(1)
    // And the readers that lost the race schedule nothing at all. The winner's pending promise
    // is a request-context I/O object; continuing it from another request's waitUntil is
    // rejected by the runtime, which no test that runs every request in one context can show.
    expect(background.tasks).toHaveLength(1)
  })

  it('keeps serving the store, and says so, when the provider refresh fails', async () => {
    const failed = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    broker.refreshPublicMarket.mockRejectedValue(new Error('TastytradeApi:503'))
    const cache = new MemoryPublicSnapshotCache()
    const background = new Background()

    const response = await serve(cache, background)
    await background.settle()

    expect(response.status).toBe(200)
    expect(failed).toHaveBeenCalledWith('PublicMarketRefreshFailed', expect.any(String))
    await expect(cache.current()?.json()).resolves.toMatchObject({ marketState: 'open' })
  })

  it('reports unavailability, uncached, when the store cannot answer', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    broker.loadStoredPublicMarketSnapshot.mockRejectedValue(new Error('PublicMarketUniverse:not-found'))
    const response = await serve(new MemoryPublicSnapshotCache())
    expect(response.status).toBe(502)
    expect(response.headers.get('Cache-Control')).toContain('no-store')
  })
})

describe('snapshot validator', () => {
  it('changes with the answer and not with the instant it was read', () => {
    const before = publicSnapshot()
    expect(snapshotEtag({ ...before, syncedAt: new Date(NOW + HOUR).toISOString() })).toBe(snapshotEtag(before))
    expect(snapshotEtag({ ...before, tickers: before.tickers.slice(1) })).not.toBe(snapshotEtag(before))
    expect(snapshotEtag({ ...before, marketState: 'closed' })).not.toBe(snapshotEtag(before))
  })
})

describe('session refresh policy', () => {
  const opensIn = (ms: number) => new Date(NOW + ms).toISOString()

  it('asks when no session is stored, and never twice within a minute', () => {
    expect(sessionRefreshDue({ snapshot: publicSnapshot() }, NOW)).toBe(true)
    expect(sessionRefreshDue(stored(MINUTE - 1, { marketState: 'unknown' }), NOW)).toBe(false)
    expect(sessionRefreshDue(stored(MINUTE, { marketState: 'unknown' }), NOW)).toBe(true)
  })

  it.each([
    ['an open session before its named close', OPEN, false],
    ['an open session past its named close', { ...OPEN, marketClosesAt: opensIn(-1) }, true],
    ['an open session that named no close', { marketState: 'open' as const }, true],
    ['a closed session before the next bell', { marketOpensAt: opensIn(HOUR), marketState: 'closed' as const }, false],
    ['a closed session past the next bell', { marketOpensAt: opensIn(-1), marketState: 'closed' as const }, true],
    ['a closed session that named no bell', { marketState: 'closed' as const }, true],
    ['pre-market before the bell', { marketOpensAt: opensIn(HOUR), marketState: 'pre' as const }, false],
    ['after-hours long before the bell', { marketOpensAt: opensIn(PRE_SESSION_REFRESH_MS + MINUTE), marketState: 'after' as const }, false],
    // Overnight `after` turns into `pre` with no instant named for it.
    ['after-hours nearing the bell', { marketOpensAt: opensIn(PRE_SESSION_REFRESH_MS), marketState: 'after' as const }, true],
  ])('%s', (_label, session, due) => {
    const snapshot = { marketClosesAt: undefined, marketOpensAt: undefined, ...session }
    expect(sessionRefreshDue(stored(12 * HOUR, snapshot), NOW)).toBe(due)
  })
})
