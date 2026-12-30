import { describe, expect, it } from 'vitest'

import { localStorageOrMemory } from '../src/data/browser-storage'
import {
  defaultMarketSymbol,
  hydrateCollections,
  offlineSnapshotCollection,
  OFFLINE_SNAPSHOT_STORAGE_KEY,
  OFFLINE_SNAPSHOT_VERSION,
  preferenceCollection,
  restoreOfflineSnapshot,
  retainSymbolLookup,
  retireLegacySnapshotStorage,
  selectLiveMarketSymbols,
  selectTicker,
} from '../src/data/collections'
import { type PublicSymbolLookup } from '../src/domain/market'
import { MAX_LIVE_STREAM_SYMBOLS, MAX_WATCHLIST_SYMBOLS } from '../src/domain/watchlist'
import { marketSnapshotFixture } from './fixtures/market'

const TQQQ: PublicSymbolLookup = {
  catalysts: [], ticker: { name: 'ProShares UltraPro QQQ', symbol: 'TQQQ' }, watchlisted: false,
}

function storedSymbols(): string[] {
  return offlineSnapshotCollection.get('snapshot')!.snapshot.tickers.map((ticker) => ticker.symbol)
}

describe('default market focus', () => {
  it('admits a discovered ticker before selecting it and restores it offline', async () => {
    await hydrateCollections(marketSnapshotFixture())
    await selectTicker('TQQQ', TQQQ)
    expect(storedSymbols()).toContain('TQQQ')
    expect(preferenceCollection.get('primary')?.selectedSymbol).toBe('TQQQ')
    await restoreOfflineSnapshot()
    expect(preferenceCollection.get('primary')?.selectedSymbol).toBe('TQQQ')
    await expect(selectTicker('MISSING')).rejects.toThrow('Selected market symbol is unavailable')
    await expect(selectTicker('META', TQQQ)).rejects.toThrow('does not match')
  })

  it('retains a starred search result without changing an explicit selection or duplicating rows', async () => {
    await hydrateCollections(marketSnapshotFixture())
    await selectTicker('META')
    await Promise.all([retainSymbolLookup(TQQQ), retainSymbolLookup(TQQQ)])
    expect(preferenceCollection.get('primary')?.selectedSymbol).toBe('META')
    expect(storedSymbols().filter((symbol) => symbol === 'TQQQ')).toHaveLength(1)
  })

  it('opens on the brief\'s first listed name, or the first row when the brief names none', () => {
    const snapshot = marketSnapshotFixture()
    const [recommendation] = snapshot.brief!.recommendations
    const unlisted = { ...recommendation!, symbol: 'ZZZ' }
    expect(defaultMarketSymbol(snapshot)).toBe('NVDA')
    expect(defaultMarketSymbol({ ...snapshot, brief: { ...snapshot.brief!, recommendations: [unlisted, recommendation!] } })).toBe('NVDA')
    expect(defaultMarketSymbol({ ...snapshot, brief: { ...snapshot.brief!, recommendations: [unlisted] } })).toBe('SPY')
    expect(defaultMarketSymbol({ ...snapshot, brief: undefined })).toBe('SPY')
    expect(defaultMarketSymbol({ tickers: [] })).toBeUndefined()
  })
})

describe('offline snapshot boundary', () => {
  it('retires legacy snapshot storage without deleting user-authored browser state', () => {
    const rows = new Map([
      ['spice.snapshot.v9', 'old schema'],
      ['spice.snapshot.v10.previous-build', 'old deployment'],
      ['spice.tickers.v6', 'old split snapshot'],
      [OFFLINE_SNAPSHOT_STORAGE_KEY, 'current schema'],
      ['spice.preferences.v2', 'preferences'],
      ['spice.favorite-stage.v1', 'favorite staging'],
    ])
    const storage = {
      get length() { return rows.size },
      key: (index: number) => [...rows.keys()][index] ?? null,
      removeItem: (key: string) => { rows.delete(key) },
    }

    retireLegacySnapshotStorage(storage)

    expect([...rows.keys()]).toEqual([
      OFFLINE_SNAPSHOT_STORAGE_KEY,
      'spice.preferences.v2',
      'spice.favorite-stage.v1',
    ])
  })

  it('persists the full server snapshot as one versioned record', async () => {
    const snapshot = marketSnapshotFixture()
    await hydrateCollections(snapshot)
    expect(offlineSnapshotCollection.get('snapshot')).toEqual({
      id: 'snapshot', schemaVersion: OFFLINE_SNAPSHOT_VERSION, snapshot,
    })
  })

  it('serializes overlapping replacements so the last requested snapshot wins', async () => {
    const snapshot = marketSnapshotFixture()
    await Promise.all([
      hydrateCollections({ ...snapshot, tickers: snapshot.tickers.slice(0, 1) }),
      hydrateCollections({ ...snapshot, tickers: snapshot.tickers.slice(1, 2) }),
    ])
    expect(storedSymbols()).toEqual([snapshot.tickers[1]!.symbol])
  })
})

describe('live market subscriptions', () => {
  it('puts the selected symbol and favorites first, drops names without a quote, and deduplicates', () => {
    const loaded = Array.from({ length: MAX_LIVE_STREAM_SYMBOLS }, (_, index) => `S${index}`)
    const symbols = selectLiveMarketSymbols('S10', ['S1', 'MISSING', 'S10'], loaded)

    expect(symbols).toHaveLength(MAX_LIVE_STREAM_SYMBOLS)
    expect(symbols.slice(0, 3)).toEqual(['S10', 'S1', 'S0'])
    expect(symbols).not.toContain('MISSING')
  })

  it('subscribes to the selected symbol first when the watchlist outgrows the stream limit', () => {
    const loaded = Array.from({ length: MAX_WATCHLIST_SYMBOLS }, (_, index) => `S${index}`)
    const symbols = selectLiveMarketSymbols('S499', [], loaded)

    expect(symbols).toHaveLength(MAX_LIVE_STREAM_SYMBOLS)
    expect(symbols[0]).toBe('S499')
    expect(symbols).toContain('S0')
  })

  it('streams the reader\'s favorites ahead of the alphabetized rest of an oversized watchlist', () => {
    const loaded = Array.from({ length: MAX_WATCHLIST_SYMBOLS }, (_, index) => `S${index}`)
    const symbols = selectLiveMarketSymbols('S499', ['S498', 'S497', 'UNLOADED'], loaded)

    expect(symbols).toHaveLength(MAX_LIVE_STREAM_SYMBOLS)
    expect(symbols.slice(0, 3)).toEqual(['S499', 'S498', 'S497'])
    expect(symbols).not.toContain('UNLOADED')
  })
})

describe('the reader\'s chosen symbol', () => {
  it('survives a refresh that still lists it and yields to the default once it is gone', async () => {
    const snapshot = marketSnapshotFixture()
    await hydrateCollections(snapshot)
    await selectTicker('INTC')
    await hydrateCollections(snapshot)
    expect(preferenceCollection.get('primary')).toMatchObject({ selectedByUser: true, selectedSymbol: 'INTC' })

    await hydrateCollections({ ...snapshot, tickers: snapshot.tickers.filter((ticker) => ticker.symbol !== 'INTC') })
    expect(preferenceCollection.get('primary')).toMatchObject({ selectedByUser: false, selectedSymbol: 'NVDA' })
  })
})

describe('browser collection storage', () => {
  it('falls back to memory when the browser blocks local storage access', () => {
    class BlockedStorageHost {
      get localStorage(): Storage {
        throw new DOMException('Storage is blocked', 'SecurityError')
      }
    }
    const storage = localStorageOrMemory(new BlockedStorageHost())

    storage.setItem('snapshot', 'saved')

    expect(storage.getItem('snapshot')).toBe('saved')
    expect(storage.key(0)).toBe('snapshot')
    expect(storage.length).toBe(1)
  })
})
