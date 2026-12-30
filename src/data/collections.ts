import { z } from 'zod'

import { EquitySymbolSchema } from '../domain/instrument'
import { MarketSnapshotSchema, PublicSymbolLookupSchema, type MarketSnapshot, type PublicSymbolLookup } from '../domain/market'
import { MAX_FAVORITE_SYMBOLS } from '../domain/favorites'
import { MAX_LIVE_STREAM_SYMBOLS } from '../domain/watchlist'
import { PUBLIC_SNAPSHOT_URL } from '../deployment'
import { browserStorage, type EnumerableStorage } from './browser-storage'
import { clearDeploymentReload, DeploymentMismatchError, newerResponseDeployment } from './deployment'
import { createReactiveCollection } from './reactive-store'

// One versioned row commits the complete server snapshot.
// Earlier versions spread one snapshot across five independently persisted collections.
// 12: rows carry no prices, and the owner reads the same snapshot as everyone.
export const OFFLINE_SNAPSHOT_VERSION = 12 as const

const OFFLINE_SNAPSHOT_STORAGE_PREFIX = 'spice.snapshot.v'
export const OFFLINE_SNAPSHOT_STORAGE_KEY = `${OFFLINE_SNAPSHOT_STORAGE_PREFIX}${OFFLINE_SNAPSHOT_VERSION}`

type SnapshotStorage = Pick<EnumerableStorage, 'key' | 'length' | 'removeItem'>

/**
 * "Legacy" here is an older schema generation of this app, not an older brand: these are the
 * split-generation keys that predate the atomic snapshot, and the `.v` suffix is what dates
 * them. They travel with the storage namespace, so a rebrand renames them like any other key --
 * keys written under a previous brand lived on that brand's origin and are unreachable from
 * this one.
 */
const LEGACY_SNAPSHOT_STORAGE_PREFIXES = [
  'spice.catalysts.v',
  'spice.research.v',
  'spice.recommendations.v',
  'spice.sync-state.v',
  'spice.tickers.v',
  'spice.watchlists.v',
]

export function retireLegacySnapshotStorage(storage: SnapshotStorage): void {
  // Deployments keep the same offline row when its schema remains compatible. Only an
  // explicit schema bump retires it; split generations are always obsolete now that the
  // snapshot commits atomically. Preferences and favorite staging are user-authored.
  for (let index = storage.length - 1; index >= 0; index -= 1) {
    const key = storage.key(index)
    if (key === null) continue
    const obsoleteAtomicSnapshot = key.startsWith(OFFLINE_SNAPSHOT_STORAGE_PREFIX)
      && key !== OFFLINE_SNAPSHOT_STORAGE_KEY
    const obsoleteSplitSnapshot = LEGACY_SNAPSHOT_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix))
    if (obsoleteAtomicSnapshot || obsoleteSplitSnapshot) {
      storage.removeItem(key)
    }
  }
}

const PreferenceSchema = z.object({
  // New anonymous edits get an identity independent of their symbol set. The
  // user-id field remains read-compatible only for preferences written by v2.
  favoriteStageVersion: z.string().uuid().optional(),
  favoriteUserId: z.string().min(1).max(256).optional(),
  id: z.literal('primary'),
  pinnedSymbols: z.array(EquitySymbolSchema).max(MAX_FAVORITE_SYMBOLS),
  selectedByUser: z.boolean().optional(),
  // There is exactly one watchlist, so there is no choice of list to remember. A
  // `selectedWatchlistId` stored before that may linger in an old row; nothing reads it.
  selectedSymbol: z.string(),
})

export type Preference = z.infer<typeof PreferenceSchema>

const OfflineSnapshotSchema = z.object({
  id: z.literal('snapshot'),
  schemaVersion: z.literal(OFFLINE_SNAPSHOT_VERSION),
  snapshot: MarketSnapshotSchema,
})

export const offlineSnapshotCollection = createReactiveCollection({
  getKey: (record) => record.id,
  schema: OfflineSnapshotSchema,
  storage: browserStorage,
  storageKey: OFFLINE_SNAPSHOT_STORAGE_KEY,
})

export const preferenceCollection = createReactiveCollection({
  getKey: (preference) => preference.id,
  schema: PreferenceSchema,
  storage: browserStorage,
  storageKey: 'spice.preferences.v2',
})

export function selectLiveMarketSymbols(
  selectedSymbol: string | undefined,
  pinnedSymbols: readonly string[],
  quotedSymbols: readonly string[],
): string[] {
  const quoted = new Set(quotedSymbols)
  // The watchlist may hold more names than one browser should subscribe to, and it is stored
  // alphabetized, so its order says nothing about what this reader watches. The selected symbol
  // leads, then the reader's favorites -- the rows the table puts on top -- then the rest.
  return [...new Set([...(selectedSymbol ? [selectedSymbol] : []), ...pinnedSymbols, ...quotedSymbols])]
    .filter((symbol) => quoted.has(symbol))
    .slice(0, MAX_LIVE_STREAM_SYMBOLS)
}

/**
 * Obsolete keys are written only by an older bundle, so one walk of storage per page load
 * retires them. Walking every key on each snapshot poll bought nothing; a key another tab still
 * on an older bundle writes meanwhile is retired by the next load, which is also when that tab
 * stops writing it.
 */
let legacySnapshotStorageRetired = false

function retireLegacySnapshotStorageOnce(): void {
  if (legacySnapshotStorageRetired) return
  retireLegacySnapshotStorage(browserStorage)
  legacySnapshotStorageRetired = true
}

async function persistOfflineSnapshot(snapshot: MarketSnapshot): Promise<void> {
  const record = { id: 'snapshot' as const, schemaVersion: OFFLINE_SNAPSHOT_VERSION, snapshot }
  const mutation = offlineSnapshotCollection.get('snapshot')
    ? offlineSnapshotCollection.update('snapshot', (draft) => Object.assign(draft, record))
    : offlineSnapshotCollection.insert(record)
  await mutation.isPersisted.promise
}

/** What a reader who has chosen nothing sees first: the brief's first listed name. */
export function defaultMarketSymbol(snapshot: Pick<MarketSnapshot, 'brief' | 'tickers'>): string | undefined {
  const listed = new Set(snapshot.tickers.map((ticker) => ticker.symbol))
  return snapshot.brief?.recommendations.find(({ symbol }) => listed.has(symbol))?.symbol
    ?? snapshot.tickers[0]?.symbol
}

async function updateSnapshotPreference(snapshot: MarketSnapshot): Promise<void> {
  const defaultSymbol = defaultMarketSymbol(snapshot)
  const currentPreference = preferenceCollection.get('primary')
  if (!currentPreference && defaultSymbol) {
    const preference = preferenceCollection.insert({
      id: 'primary',
      pinnedSymbols: [],
      selectedByUser: false,
      selectedSymbol: defaultSymbol,
    })
    await preference.isPersisted.promise
    return
  }
  if (!currentPreference || !defaultSymbol) return

  const tickerSymbols = new Set(snapshot.tickers.map((ticker) => ticker.symbol))
  const keepsChoice = Boolean(currentPreference.selectedByUser)
    && tickerSymbols.has(currentPreference.selectedSymbol)
  const selectedSymbol = keepsChoice ? currentPreference.selectedSymbol : defaultSymbol
  if (selectedSymbol !== currentPreference.selectedSymbol
    || keepsChoice !== Boolean(currentPreference.selectedByUser)) {
    const preference = preferenceCollection.update('primary', (draft) => {
      draft.selectedByUser = keepsChoice
      draft.selectedSymbol = selectedSymbol
    })
    await preference.isPersisted.promise
  }
}

async function hydrateCollectionsImmediately(snapshot: MarketSnapshot): Promise<void> {
  retireLegacySnapshotStorageOnce()
  await persistOfflineSnapshot(snapshot)
  await updateSnapshotPreference(snapshot)
}

let snapshotOperationTail: Promise<void> = Promise.resolve()

function queueSnapshotOperation(operation: () => Promise<void>): Promise<void> {
  const result = snapshotOperationTail.then(operation)
  // The caller still receives this operation's rejection; only the private queue tail
  // recovers so a later operation is not permanently blocked by an earlier failure.
  snapshotOperationTail = result.catch(() => undefined)
  return result
}

export function hydrateCollections(snapshot: MarketSnapshot): Promise<void> {
  // Serialized so a poll cannot land between a search result being read and being kept.
  return queueSnapshotOperation(() => hydrateCollectionsImmediately(snapshot))
}

export function restoreOfflineSnapshot(): Promise<void> {
  return queueSnapshotOperation(async () => {
    retireLegacySnapshotStorageOnce()
    const record = offlineSnapshotCollection.get('snapshot')
    if (record) await updateSnapshotPreference(record.snapshot)
  })
}

let cloudSnapshotEtag: string | undefined

function requestSnapshot(
  etag: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Response> {
  // The root document preloads the public snapshot as a fetch. Any extra request header
  // here would miss that preload and refetch it, so the first public read sends none.
  // Later syncs send If-None-Match so an unchanged observation is a 304, not another body.
  const headers = new Headers()
  if (etag) headers.set('If-None-Match', etag)
  return fetch(PUBLIC_SNAPSHOT_URL, { headers, signal })
}

export async function syncFromCloud(signal?: AbortSignal): Promise<MarketSnapshot> {
  // The ETag is a claim that this browser holds the body it names, and that claim lapses
  // whenever the stored record does: another tab's newer bundle retires its key, or the browser
  // evicts it. Sending the tag anyway bought a 304 with nothing to answer from, every poll.
  const heldEtag = offlineSnapshotCollection.get('snapshot') ? cloudSnapshotEtag : undefined
  let response = await requestSnapshot(heldEtag, signal)
  if (response.status === 304) {
    const record = offlineSnapshotCollection.get('snapshot')
    // The ETag names the data, not the build that serves it, so an unchanged market answers
    // an old bundle with 304s for as long as it stays unchanged -- a whole weekend. The
    // deployment header still rides the 304, and it is the only chance this tab gets to learn
    // it is running retired code.
    const newerDeployment = newerResponseDeployment(response)
    if (record) {
      // The record on screen stays: it is readable data.
      if (newerDeployment) throw new DeploymentMismatchError(newerDeployment, true)
      clearDeploymentReload()
      return record.snapshot
    }
    // The record went away while the request was in flight. Forget the tag so no later poll
    // repeats the claim, and ask once more for a body -- even from a newer build, whose body
    // this bundle may well read: the body path below hydrates what it can before it reports
    // the newer build, and leaves the screen empty only for a payload it cannot parse.
    cloudSnapshotEtag = undefined
    response = await requestSnapshot(undefined, signal)
  }
  // A failed request is a failed request; reading a deployment header off one only disguised
  // the status that actually explains it.
  if (!response.ok) throw new Error(`Snapshot sync failed (${response.status})`)
  const etag = response.headers.get('ETag')
  const payload: unknown = await response.json()
  const newerDeployment = newerResponseDeployment(response)
  let snapshot: MarketSnapshot
  try {
    snapshot = MarketSnapshotSchema.parse(payload)
  } catch (cause) {
    // A payload this bundle cannot read is the only real incompatibility, and a newer
    // deployment is the reason worth naming for it.
    if (newerDeployment) throw new DeploymentMismatchError(newerDeployment)
    throw cause
  }
  if (signal?.aborted) throw new DOMException('Snapshot was superseded', 'AbortError')
  // Readable data is worth showing even when a newer build exists: the reader gets the market
  // while the page refreshes itself underneath them, instead of an empty screen and a notice.
  await hydrateCollections(snapshot)
  // The ETag is a claim that this browser holds the body it names, so it is only recorded once
  // that body is stored. Recording it earlier let a parse, abort, or hydration failure turn
  // every later poll into a 304 that answered with the older record as success indefinitely.
  // It is recorded before the deployment check because a mismatch here still hydrated.
  if (etag) cloudSnapshotEtag = etag
  if (newerDeployment) throw new DeploymentMismatchError(newerDeployment, true)
  clearDeploymentReload()
  return snapshot
}

async function retainSymbolLookupImmediately(lookup: PublicSymbolLookup): Promise<void> {
  const symbol = lookup.ticker.symbol
  const record = offlineSnapshotCollection.get('snapshot')
  if (!record) throw new Error('Market snapshot is unavailable')
  const { snapshot } = record
  if (snapshot.tickers.some((ticker) => ticker.symbol === symbol)) return
  // Persisted before it is selected, so reopening the app can resolve the same choice.
  await hydrateCollectionsImmediately({
    ...snapshot,
    catalysts: [
      ...snapshot.catalysts.filter((row) => !lookup.catalysts.some((next) => next.id === row.id)),
      ...lookup.catalysts,
    ],
    tickers: [...snapshot.tickers, lookup.ticker].sort((left, right) => (left.symbol < right.symbol ? -1 : 1)),
  })
}

export function retainSymbolLookup(lookup: PublicSymbolLookup): Promise<void> {
  const parsed = PublicSymbolLookupSchema.parse(lookup)
  return queueSnapshotOperation(() => retainSymbolLookupImmediately(parsed))
}

export function selectTicker(symbol: string, lookup?: PublicSymbolLookup): Promise<void> {
  return queueSnapshotOperation(async () => {
    if (lookup) {
      const parsed = PublicSymbolLookupSchema.parse(lookup)
      if (parsed.ticker.symbol !== symbol) throw new Error('Market selection does not match the search result')
      await retainSymbolLookupImmediately(parsed)
    }
    const listed = offlineSnapshotCollection.get('snapshot')?.snapshot.tickers
    if (!listed?.some((ticker) => ticker.symbol === symbol)) throw new Error('Selected market symbol is unavailable')
    const current = preferenceCollection.get('primary')
    if (!current) throw new Error('Market preference is unavailable')
    const mutation = preferenceCollection.update('primary', (draft) => {
      draft.selectedByUser = true
      draft.selectedSymbol = symbol
    })
    await mutation.isPersisted.promise
  })
}
