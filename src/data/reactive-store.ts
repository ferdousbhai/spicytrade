import { useSyncExternalStore } from 'react'
import { z } from 'zod'

import { jsonObject, type JsonValue } from '../domain/json-payload'
import { type EnumerableStorage } from './browser-storage'

export type PersistedMutation = {
  isPersisted: { promise: Promise<void> }
}

type Listener = () => void

type ReactiveCollection<T, K extends string> = {
  delete: (keys: K | readonly K[]) => PersistedMutation
  get: (key: K) => T | undefined
  has: (key: K) => boolean
  insert: (items: T | readonly T[]) => PersistedMutation
  readonly isError: boolean
  keys: () => IterableIterator<K>
  readonly size: number
  snapshot: () => readonly T[]
  subscribe: (listener: Listener) => () => void
  update: {
    (key: K, updater: (draft: T) => void): PersistedMutation
    (keys: readonly K[], updater: (drafts: T[]) => void): PersistedMutation
  }
  values: () => IterableIterator<T>
}

const RESOLVED_MUTATION: PersistedMutation = { isPersisted: { promise: Promise.resolve() } }
const EMPTY_ROWS: readonly never[] = []

function isReadonlyArray<Item>(value: Item | readonly Item[]): value is readonly Item[] {
  return Array.isArray(value)
}

function cloneRow<T>(row: T): T {
  return structuredClone(row)
}

/**
 * Decodes both plain `{ [key]: row }` entries and the `{ "s:<key>": { data: row } }` envelope
 * written by earlier builds so returning browsers keep their preferences and offline snapshots.
 */
function parseStoredEntries<T, K extends string>(
  raw: string,
  schema: z.ZodType<T>,
  getKey: (item: T) => K,
): Map<K, T> {
  const parsed: JsonValue = JSON.parse(raw)
  const record = jsonObject(parsed)
  if (!record) return new Map()
  const rows = new Map<K, T>()
  for (const entry of Object.values(record)) {
    const wrapped = jsonObject(entry)
    const candidate = wrapped && 'data' in wrapped ? wrapped.data : entry
    const valid = schema.safeParse(candidate)
    if (valid.success) rows.set(getKey(valid.data), valid.data)
  }
  return rows
}

function serializeEntries<T, K extends string>(rows: ReadonlyMap<K, T>): string {
  const payload = Object.fromEntries(rows.entries())
  return JSON.stringify(payload)
}

type CollectionOptions<T, K extends string> = {
  getKey: (item: T) => K
  schema: z.ZodType<T>
  storage?: EnumerableStorage
  storageKey?: string
}

/**
 * Lightweight reactive key-value store backed either in memory or by `localStorage`.
 * Keeps a referentially stable array snapshot for `useSyncExternalStore` and listens to
 * cross-tab `storage` events when persisted.
 */
export function createReactiveCollection<T, K extends string>({
  getKey,
  schema,
  storage,
  storageKey,
}: CollectionOptions<T, K>): ReactiveCollection<T, K> {
  let rows = new Map<K, T>()
  let cachedSnapshot: readonly T[] = []
  let isError = false
  const listeners = new Set<Listener>()

  const notify = () => {
    cachedSnapshot = [...rows.values()]
    for (const listener of listeners) listener()
  }

  const readFromStorage = () => {
    if (!storage || !storageKey) return
    try {
      const raw = storage.getItem(storageKey)
      rows = raw ? parseStoredEntries(raw, schema, getKey) : new Map()
      isError = false
    } catch {
      rows = new Map()
      isError = true
    }
    cachedSnapshot = [...rows.values()]
  }

  readFromStorage()

  if (storage && storageKey && globalThis.window?.addEventListener) {
    globalThis.window.addEventListener('storage', (event) => {
      if (event.key !== null && event.key !== storageKey) return
      readFromStorage()
      for (const listener of listeners) listener()
    })
  }

  const persist = (): PersistedMutation => {
    if (!storage || !storageKey) return RESOLVED_MUTATION
    try {
      if (rows.size === 0) storage.removeItem(storageKey)
      else storage.setItem(storageKey, serializeEntries(rows))
      isError = false
      return RESOLVED_MUTATION
    } catch (cause) {
      isError = true
      notify()
      return { isPersisted: { promise: Promise.reject(cause) } }
    }
  }

  const insert = (items: T | readonly T[]): PersistedMutation => {
    const list: readonly T[] = isReadonlyArray(items) ? items : [items]
    for (const item of list) {
      const valid = schema.parse(item)
      rows.set(getKey(valid), valid)
    }
    notify()
    return persist()
  }

  const update = (
    keyOrKeys: K | readonly K[],
    updater: ((draft: T) => void) | ((drafts: T[]) => void),
  ): PersistedMutation => {
    if (Array.isArray(keyOrKeys)) {
      const keys = keyOrKeys
      const drafts: T[] = []
      for (const key of keys) {
        const current = rows.get(key)
        if (!current) throw new Error(`Missing collection row: ${key}`)
        drafts.push(cloneRow(current))
      }
      // SAFETY: overload signature guarantees `updater` takes `T[]` when `keyOrKeys` is an array.
      const applyMany = updater as (items: T[]) => void
      applyMany(drafts)
      for (const draft of drafts) {
        const valid = schema.parse(draft)
        rows.set(getKey(valid), valid)
      }
    } else {
      // SAFETY: narrowed by `Array.isArray(keyOrKeys)` above; `K` is `string`.
      const key = keyOrKeys as K
      const current = rows.get(key)
      if (!current) throw new Error(`Missing collection row: ${key}`)
      const draft = cloneRow(current)
      // SAFETY: overload signature guarantees `updater` takes `T` when `keyOrKeys` is a single key.
      const applyOne = updater as (item: T) => void
      applyOne(draft)
      const valid = schema.parse(draft)
      rows.set(getKey(valid), valid)
    }
    notify()
    return persist()
  }

  const remove = (keyOrKeys: K | readonly K[]): PersistedMutation => {
    const keys: readonly K[] = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys]
    let changed = false
    for (const key of keys) {
      if (rows.delete(key)) changed = true
    }
    if (changed) notify()
    return persist()
  }

  return {
    delete: remove,
    get: (key) => rows.get(key),
    has: (key) => rows.has(key),
    insert,
    get isError() { return isError },
    keys: () => rows.keys(),
    get size() { return rows.size },
    snapshot: () => cachedSnapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    update,
    values: () => rows.values(),
  }
}

const NOOP_SUBSCRIBE = () => () => undefined
const EMPTY_SNAPSHOT = (): readonly never[] => EMPTY_ROWS

export function useCollection<T, K extends string>(
  collection: Pick<ReactiveCollection<T, K>, 'isError' | 'snapshot' | 'subscribe'> | undefined,
) {
  const data = useSyncExternalStore(
    collection ? collection.subscribe : NOOP_SUBSCRIBE,
    collection ? collection.snapshot : EMPTY_SNAPSHOT,
    EMPTY_SNAPSHOT,
  )
  return { data, isError: collection?.isError ?? false }
}
