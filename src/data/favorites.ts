import { z } from 'zod'

import {
  FavoriteMutationSchema,
  FavoriteSymbolsResponseSchema,
  MAX_FAVORITE_SYMBOLS,
  type FavoriteMutation,
} from '../domain/favorites'
import { EquitySymbolSchema, MAX_EQUITY_SYMBOL_LENGTH } from '../domain/instrument'
import { browserStorage } from './browser-storage'
import { preferenceCollection, type Preference } from './collections'
import { createReactiveCollection, type PersistedMutation } from './reactive-store'

const FavoriteRowSchema = z.strictObject({ symbol: EquitySymbolSchema })
type FavoriteRow = z.infer<typeof FavoriteRowSchema>

// The longest marker is the legacy JSON array of every valid favorite symbol.
const MAX_FAVORITE_STAGE_ID_LENGTH = 'legacy:'.length
  + 2
  + MAX_FAVORITE_SYMBOLS * (MAX_EQUITY_SYMBOL_LENGTH + 3)
const FavoriteStageMarkerSchema = z.strictObject({
  consumedStageId: z.string().max(MAX_FAVORITE_STAGE_ID_LENGTH),
  id: z.literal('primary'),
})

type FavoriteStageMarker = z.infer<typeof FavoriteStageMarkerSchema>

// Consumption lives under its own storage key. An authenticated response can
// therefore mark only the stage it sent without overwriting a newer preference
// row written by another tab while that request was in flight.
export const favoriteStageMarkerCollection = createReactiveCollection({
  getKey: (marker) => marker.id,
  schema: FavoriteStageMarkerSchema,
  storage: browserStorage,
  storageKey: 'spice.favorite-stage.v1',
})

type AnonymousFavoriteStage = {
  id: string
  symbols: string[]
}

function anonymousFavoriteStage(preference: Preference | undefined): AnonymousFavoriteStage | undefined {
  if (!preference) return
  const symbols = [...preference.pinnedSymbols]
  if (preference.favoriteStageVersion) {
    return { id: `version:${preference.favoriteStageVersion}`, symbols }
  }
  if (preference.favoriteUserId) return
  return { id: `legacy:${JSON.stringify([...symbols].sort())}`, symbols }
}

/** The anonymous stage still waiting to merge: none once the marker records it consumed. */
function pendingFavoriteStage(preference: Preference | undefined, marker: FavoriteStageMarker | undefined) {
  const stage = anonymousFavoriteStage(preference)
  return stage && stage.id !== marker?.consumedStageId ? stage : undefined
}

export function stagedFavoriteSymbols(
  preference: Preference | undefined,
  marker?: FavoriteStageMarker,
): string[] {
  return pendingFavoriteStage(preference, marker)?.symbols ?? []
}

async function requestFavoriteSymbols(
  mutation?: FavoriteMutation,
  signal?: AbortSignal,
): Promise<string[]> {
  const response = await fetch('/api/favorites', {
    method: mutation ? 'POST' : 'GET',
    credentials: 'same-origin',
    headers: mutation
      ? { Accept: 'application/json', 'Content-Type': 'application/json' }
      : { Accept: 'application/json' },
    body: mutation ? JSON.stringify(FavoriteMutationSchema.parse(mutation)) : undefined,
    signal,
  })
  if (!response.ok) throw new Error(`Favorite sync failed (${response.status})`)
  return FavoriteSymbolsResponseSchema.parse(await response.json()).symbols
}

async function markAnonymousStageConsumed(stageId: string): Promise<void> {
  const current = favoriteStageMarkerCollection.get('primary')
  if (current?.consumedStageId === stageId) return
  const mutation = current
    ? favoriteStageMarkerCollection.update('primary', (draft) => {
        draft.consumedStageId = stageId
      })
    : favoriteStageMarkerCollection.insert({ consumedStageId: stageId, id: 'primary' })
  await mutation.isPersisted.promise
}

async function toggleAnonymousFavorite(symbol: string): Promise<boolean> {
  const current = preferenceCollection.get('primary')
  if (!current) throw new Error('Favorite preferences are unavailable')
  const marker = favoriteStageMarkerCollection.get('primary')
  const pinnedSymbols = stagedFavoriteSymbols(current, marker)
  if (!pinnedSymbols.includes(symbol) && pinnedSymbols.length === MAX_FAVORITE_SYMBOLS) {
    throw new Error(`Favorites are limited to ${MAX_FAVORITE_SYMBOLS} symbols`)
  }
  const nextSymbols = pinnedSymbols.includes(symbol)
    ? pinnedSymbols.filter((candidate) => candidate !== symbol)
    : [...pinnedSymbols, symbol]
  const mutation = preferenceCollection.update('primary', (draft) => {
    draft.favoriteStageVersion = crypto.randomUUID()
    draft.favoriteUserId = undefined
    draft.pinnedSymbols = nextSymbols
  })
  await mutation.isPersisted.promise
  return nextSymbols.includes(symbol)
}

function favoriteRows(symbols: readonly string[]): FavoriteRow[] {
  return symbols.map((symbol) => FavoriteRowSchema.parse({ symbol }))
}

type FavoriteSync = {
  cleanup: () => void
  delete: (symbol: string) => PersistedMutation
  get: (symbol: string) => FavoriteRow | undefined
  insert: (row: FavoriteRow) => PersistedMutation
  readonly isError: boolean
  preload: () => Promise<void>
  snapshot: () => readonly FavoriteRow[]
  subscribe: (listener: () => void) => () => void
}

/**
 * One browser workspace owns one favorite sync instance. Keeping it out of module scope prevents
 * authenticated rows from ever being shared by Cloudflare SSR isolates.
 */
export function createFavoriteSync(_userId: string): FavoriteSync {
  let rows = new Map<string, FavoriteRow>()
  let cachedSnapshot: readonly FavoriteRow[] = []
  let isError = false
  let disposed = false
  let loaded = false
  let activeFetch: AbortController | undefined
  let inflightLoad: Promise<void> | undefined
  let mutationTail: Promise<void> = Promise.resolve()
  const listeners = new Set<() => void>()

  const notify = () => {
    cachedSnapshot = [...rows.values()]
    for (const listener of listeners) listener()
  }

  const replaceRows = (symbols: readonly string[]) => {
    const next = new Map<string, FavoriteRow>()
    for (const row of favoriteRows(symbols)) next.set(row.symbol, row)
    rows = next
    isError = false
    loaded = true
    notify()
  }

  const refresh = (): Promise<void> => {
    if (disposed) return Promise.resolve()
    activeFetch?.abort()
    const controller = new AbortController()
    activeFetch = controller
    const run = (async () => {
      try {
        const pendingStage = pendingFavoriteStage(
          preferenceCollection.get('primary'),
          favoriteStageMarkerCollection.get('primary'),
        )
        const symbols = pendingStage?.symbols.length
          ? await requestFavoriteSymbols({ kind: 'merge', symbols: pendingStage.symbols }, controller.signal)
          : await requestFavoriteSymbols(undefined, controller.signal)
        if (pendingStage && pendingStage.symbols.some((symbol) => !symbols.includes(symbol))) {
          throw new Error('Favorite merge returned an incomplete result')
        }
        if (controller.signal.aborted || disposed) return
        if (pendingStage) await markAnonymousStageConsumed(pendingStage.id)
        replaceRows(symbols)
      } catch {
        if (controller.signal.aborted || disposed) return
        isError = true
        notify()
      }
    })()
    inflightLoad = run
    return run
  }

  const enqueueMutation = (task: () => Promise<void>): Promise<void> => {
    const execution = mutationTail.then(task)
    mutationTail = execution.then(() => undefined, () => undefined)
    return execution
  }

  const onVisibleRefresh = () => {
    if (!disposed && globalThis.document?.visibilityState !== 'hidden') void refresh()
  }
  const onWindowRefresh = () => {
    if (!disposed) void refresh()
  }

  let listening = false
  const startListening = () => {
    if (listening || disposed) return
    listening = true
    void refresh()
    globalThis.window?.addEventListener('focus', onWindowRefresh)
    globalThis.window?.addEventListener('online', onWindowRefresh)
    globalThis.document?.addEventListener('visibilitychange', onVisibleRefresh)
  }

  const cleanup = () => {
    disposed = true
    activeFetch?.abort()
    if (!listening) return
    listening = false
    globalThis.window?.removeEventListener('focus', onWindowRefresh)
    globalThis.window?.removeEventListener('online', onWindowRefresh)
    globalThis.document?.removeEventListener('visibilitychange', onVisibleRefresh)
  }

  return {
    cleanup,
    delete: (symbol) => {
      const previous = rows.get(symbol)
      if (previous) {
        rows.delete(symbol)
        notify()
      }
      const promise = enqueueMutation(async () => {
        try {
          const retained = await requestFavoriteSymbols({ kind: 'remove', symbols: [symbol] })
          if (retained.includes(symbol)) throw new Error('Favorite removal returned an incomplete result')
          if (!disposed) replaceRows(retained)
        } catch (cause) {
          if (previous && !disposed) {
            rows.set(symbol, previous)
            notify()
          }
          throw cause
        }
      })
      return { isPersisted: { promise } }
    },
    get: (symbol) => rows.get(symbol),
    insert: (row) => {
      const valid = FavoriteRowSchema.parse(row)
      const had = rows.has(valid.symbol)
      rows.set(valid.symbol, valid)
      notify()
      const promise = enqueueMutation(async () => {
        try {
          const merged = await requestFavoriteSymbols({ kind: 'merge', symbols: [valid.symbol] })
          if (!merged.includes(valid.symbol)) throw new Error('Favorite merge returned an incomplete result')
          if (!disposed) replaceRows(merged)
        } catch (cause) {
          if (!had && !disposed) {
            rows.delete(valid.symbol)
            notify()
          }
          throw cause
        }
      })
      return { isPersisted: { promise } }
    },
    get isError() { return isError },
    preload: async () => {
      if (loaded) return
      await (inflightLoad ?? refresh())
    },
    snapshot: () => cachedSnapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      startListening()
      return () => { listeners.delete(listener) }
    },
  }
}

/** Reports whether the symbol is favorited now, which is what a caller acts on. */
export async function toggleFavoriteSymbol(
  symbol: string,
  favoriteSync: FavoriteSync | undefined,
): Promise<boolean> {
  const parsed = EquitySymbolSchema.parse(symbol)
  if (!favoriteSync) return toggleAnonymousFavorite(parsed)

  await favoriteSync.preload()
  const favorited = !favoriteSync.get(parsed)
  const transaction = favorited
    ? favoriteSync.insert({ symbol: parsed })
    : favoriteSync.delete(parsed)
  await transaction.isPersisted.promise
  return favorited
}
