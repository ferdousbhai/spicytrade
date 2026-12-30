import { slimPublicSnapshot, type MarketSnapshot } from '../domain/market'
import { SPICE_DEPLOYMENT_ID } from '../deployment'
import { SPICE_DEPLOYMENT_ID_HEADER } from '../domain/deployment'
import { errorName, toError } from '../domain/failure'
import { type AppEnv } from './env'
import { jsonNoStore, jsonPublic, matchesIfNoneMatch, PUBLIC_RESPONSE_CACHE_CONTROL } from './http'
import { brokerApi, TASTYTRADE_REQUEST_TIMEOUT_MS, type StoredPublicMarketSnapshot } from './tastytrade'

// How long one copy is served before the store is re-read: catalysts, the brief and searched-in
// symbols reach readers through it at any hour. Also the least time between session requests.
const SNAPSHOT_FRESH_MS = 60 * 1_000
// The waits before a symbol search that lost its claim reads the winner's answer.
export const SEARCH_RETRY_DELAYS_MS = [1_000, 2_000]
// A stale copy is served while the refresh behind it runs, so it must outlive its own fresh
// window by the longest that refresh may take: one provider request.
const SNAPSHOT_RETENTION_SECONDS = (SNAPSHOT_FRESH_MS + TASTYTRADE_REQUEST_TIMEOUT_MS) / 1_000
/** When this copy was built from the store; a copy's own age says when to read the store again. */
export const SNAPSHOT_CACHED_AT_HEADER = 'X-Snapshot-Cached-At'

/** How far before the named open an after-hours session is asked whether pre-market has begun. */
export const PRE_SESSION_REFRESH_MS = 6 * 60 * 60 * 1_000

/**
 * A weak validator over everything in the snapshot but the instant it was read, so the tag
 * changes exactly when the answer does. cyrb53 is a non-cryptographic 53-bit hash; a validator
 * needs only to tell two answers apart, and a collision costs one reader one stale revalidation.
 */
export function snapshotEtag({ syncedAt: _syncedAt, ...content }: MarketSnapshot): string {
  const text = JSON.stringify(content)
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    h1 = Math.imul(h1 ^ code, 2_654_435_761)
    h2 = Math.imul(h2 ^ code, 1_597_334_677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2_246_822_507) ^ Math.imul(h2 ^ (h2 >>> 13), 3_266_489_909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2_246_822_507) ^ Math.imul(h1 ^ (h1 >>> 13), 3_266_489_909)
  const hash = 4_294_967_296 * (2_097_151 & h2) + (h1 >>> 0)
  return `W/"${hash.toString(36)}"`
}

function notModified(request: Request, stored: Response): Response | undefined {
  const etag = stored.headers.get('ETag')
  if (!etag || !matchesIfNoneMatch(request, etag)) return undefined
  const headers = new Headers()
  headers.set('Cache-Control', PUBLIC_RESPONSE_CACHE_CONTROL)
  headers.set('ETag', etag)
  headers.set(SPICE_DEPLOYMENT_ID_HEADER, SPICE_DEPLOYMENT_ID)
  const cachedAt = stored.headers.get(SNAPSHOT_CACHED_AT_HEADER)
  if (cachedAt) headers.set(SNAPSHOT_CACHED_AT_HEADER, cachedAt)
  return new Response(null, { headers, status: 304 })
}

/** The only two Cache API methods this module needs, so tests can pass an in-memory copy. */
export type PublicSnapshotCache = Pick<Cache, 'match' | 'put'>

/** The Worker's edge cache, which every public read path shares. */
export function edgeCache(): Cache {
  // SAFETY: the Workers runtime exposes `caches.default`, which the standard `CacheStorage` type
  // does not declare.
  return (caches as CacheStorage & { default: Cache }).default
}

/**
 * Keeps a copy of `response` in the edge cache for `retentionSeconds` and returns the original.
 * The header governs only the cached copy; a put that fails is logged under the caller's event
 * name and the response is still served.
 */
export async function storeEdgeCopy(
  cache: PublicSnapshotCache,
  cacheKey: Request,
  response: Response,
  retentionSeconds: number,
  failureEvent: string,
): Promise<Response> {
  const stored = response.clone()
  stored.headers.set('Cache-Control', `public, max-age=${retentionSeconds}`)
  try {
    await cache.put(cacheKey, stored)
  } catch (error) {
    console.error(failureEvent, errorName(toError(error)))
  }
  return response
}

/**
 * Runs work past the end of the response, as `waitUntil` does. Passed in rather than imported
 * so a test can hold the refresh and assert on what it did.
 */
export type BackgroundScheduler = (task: Promise<unknown>) => void

function cacheKeyFor(request: Request): Request {
  const cacheUrl = new URL(request.url)
  cacheUrl.search = ''
  // Scope the private Cache API copy to the code that serialized it. The request's
  // query remains untrusted and is discarded, so visitors cannot create cache shards.
  cacheUrl.searchParams.set('schema', '8')
  cacheUrl.searchParams.set('deployment', SPICE_DEPLOYMENT_ID)
  cacheUrl.searchParams.set('copy', 'fresh')
  return new Request(cacheUrl, { method: 'GET' })
}

function copyAgeMs(stored: Response, now: number): number {
  const cachedAt = stored.headers.get(SNAPSHOT_CACHED_AT_HEADER)
  const cachedTime = cachedAt ? Date.parse(cachedAt) : Number.NaN
  // An unlabeled or unparseable copy counts as infinitely old, so it is rebuilt rather than served.
  if (Number.isNaN(cachedTime)) return Number.POSITIVE_INFINITY
  return now - cachedTime
}

/**
 * Whether the stored trading session is worth asking the provider about again. Nothing else in a
 * snapshot changes on the provider's clock, so between bells this costs no request at all.
 */
export function sessionRefreshDue(stored: StoredPublicMarketSnapshot, now: number): boolean {
  const { sessionObservedAt, snapshot } = stored
  if (!sessionObservedAt) return true
  if (now - Date.parse(sessionObservedAt) < SNAPSHOT_FRESH_MS) return false
  const { marketClosesAt, marketOpensAt, marketState } = snapshot
  if (marketState === 'unknown') return true
  // The bell the provider named has rung, or it named none and only asking again can move us on.
  if (marketState === 'open') return !marketClosesAt || now >= Date.parse(marketClosesAt)
  if (!marketOpensAt || now >= Date.parse(marketOpensAt)) return true
  // Overnight `after` becomes `pre` some hours before the bell, with no instant named for it.
  return marketState === 'after' && Date.parse(marketOpensAt) - now <= PRE_SESSION_REFRESH_MS
}

function responseForVisitor(stored: Response): Response {
  // Cache API headers are immutable, so the retention policy is swapped out on a fresh response.
  const response = new Response(stored.body, stored)
  response.headers.set('Cache-Control', PUBLIC_RESPONSE_CACHE_CONTROL)
  // The body contract is schema-versioned in the Cache API key, but this header describes
  // the Worker serving it now. Never leak the deployment id retained with an older copy.
  response.headers.set(SPICE_DEPLOYMENT_ID_HEADER, SPICE_DEPLOYMENT_ID)
  return response
}

async function retain(
  edgeCache: PublicSnapshotCache,
  cacheKey: Request,
  snapshot: MarketSnapshot,
  now: number,
): Promise<Response> {
  const headers = new Headers({
    ETag: snapshotEtag(snapshot),
    [SNAPSHOT_CACHED_AT_HEADER]: new Date(now).toISOString(),
  })
  // The retention header governs only the distinct Cache API copy. Visitor cache policy is
  // restored by responseForVisitor.
  return await storeEdgeCopy(
    edgeCache,
    cacheKey,
    jsonPublic(slimPublicSnapshot(snapshot), { headers }),
    SNAPSHOT_RETENTION_SECONDS,
    'PublicMarketSnapshotCacheWriteFailed',
  )
}

/**
 * One refresh at a time per isolate. Every reader of a stale copy schedules one, and letting
 * each run would re-read the store, and ask the provider, once per concurrent
 * reader for the same answer.
 */
let refreshInFlight: Promise<void> | undefined

function refreshRetainedCopy(
  env: AppEnv,
  edgeCache: PublicSnapshotCache,
  cacheKey: Request,
  now: number,
): Promise<void> | undefined {
  // The pending promise is never handed to a second request. It is a request-context I/O
  // object created in the first reader's context, and continuing it from another reader's
  // `waitUntil` is rejected by the runtime; it also pins that first caller's env, cache key
  // and instant. A reader that loses the race serves what it has and schedules nothing.
  if (refreshInFlight) return undefined
  refreshInFlight = (async () => {
    try {
      const stored = await brokerApi().loadStoredPublicMarketSnapshot(env)
      await brokerApi().refreshPublicMarket(env, { session: sessionRefreshDue(stored, now) })
        .catch((cause: unknown) => console.error('PublicMarketRefreshFailed', errorName(toError(cause))))
      const refreshed = await brokerApi().loadStoredPublicMarketSnapshot(env)
      await retain(edgeCache, cacheKey, refreshed.snapshot, now)
    } catch (error) {
      console.error('PublicMarketSnapshotRefreshFailed', errorName(toError(error)))
    } finally {
      refreshInFlight = undefined
    }
  })()
  return refreshInFlight
}

/**
 * A reader is answered from whatever is already in hand, and the refresh runs behind the
 * response, so no reader waits on a provider.
 */
export async function servePublicSnapshot(
  request: Request,
  env: AppEnv,
  edgeCache: PublicSnapshotCache,
  schedule: BackgroundScheduler,
  now = Date.now(),
): Promise<Response> {
  const cacheKey = cacheKeyFor(request)
  let retained: Response | undefined
  try {
    retained = await edgeCache.match(cacheKey)
  } catch (error) {
    console.error('PublicMarketSnapshotCacheReadFailed', errorName(toError(error)))
  }
  if (retained) {
    if (copyAgeMs(retained, now) >= SNAPSHOT_FRESH_MS) {
      const task = refreshRetainedCopy(env, edgeCache, cacheKey, now)
      if (task) schedule(task)
    }
    const visitor = responseForVisitor(retained)
    return notModified(request, visitor) ?? visitor
  }

  try {
    const stored = await brokerApi().loadStoredPublicMarketSnapshot(env)
    const task = refreshRetainedCopy(env, edgeCache, cacheKey, now)
    if (task) schedule(task)
    const visitor = await retain(edgeCache, cacheKey, stored.snapshot, now)
    return notModified(request, visitor) ?? visitor
  } catch (error) {
    console.error('PublicMarketSnapshotUnavailable', errorName(toError(error)))
    return jsonNoStore({ error: 'Public market sync is temporarily unavailable' }, { status: 502 })
  }
}
