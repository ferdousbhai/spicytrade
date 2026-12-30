import { afterEach, describe, expect, it, vi } from 'vitest'
import { stubBrokerGate } from './broker-stub'
import { migrationStore, seededItems, seedWatchlist, type SqliteD1Store } from './sqlite-d1'
import { symbolAt } from './symbols'
import { MAX_WATCHLIST_SYMBOLS } from '../src/domain/watchlist'
import { type JsonObject } from '../src/domain/json-payload'
import { catalystUpsertStatements } from '../src/server/catalysts'
import {
  instrumentCatalogFromPayload,
  persistInstrumentCatalog,
  unresolvedInstrumentCatalogItem,
} from '../src/server/instrument-catalog'
import {
  loadStoredPublicMarketUniverse,
  publishInternalWatchlistUniverse,
} from '../src/server/public-market-universe'
import { BROKER_SYMBOL_CHUNK_SIZE } from '../src/server/tastytrade'

afterEach(() => {
  vi.resetModules()
})

const secret: SecretsStoreSecret = { get: async () => 'secret' }

const NOW = new Date('2026-08-26T13:32:00.000Z')

function marketEnv(store: SqliteD1Store) {
  return {
    BROKER_GATE: stubBrokerGate().namespace,
    DB: store.database,
    TASTYTRADE_CLIENT_SECRET: secret,
    TASTYTRADE_REFRESH_TOKEN: secret,
  }
}

/** The provider as the Worker's own login may use it: names, metrics and the session. */
function workerProvider(options: { metrics?: (symbols: string[]) => JsonObject[] } = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/oauth/token')) return Response.json({ access_token: 'worker-token', expires_in: 900 })
    if (url.pathname.endsWith('/market-time/equities/sessions/current')) {
      return Response.json({ data: { state: 'Open', 'open-at': '2026-08-26T13:30:00.000Z', 'close-at': '2026-08-26T20:00:00.000Z' } })
    }
    if (url.pathname.endsWith('/instruments/equities')) {
      return Response.json({ data: { items: url.searchParams.getAll('symbol[]').map((symbol) => ({
        active: true, description: `${symbol} Inc.`, 'instrument-type': 'Equity', 'is-etf': false, 'is-index': false, symbol,
      })) } })
    }
    if (url.pathname.endsWith('/market-metrics')) {
      const symbols = (url.searchParams.get('symbols') ?? '').split(',')
      return Response.json({ data: { items: options.metrics?.(symbols) ?? symbols.map((symbol) => ({ symbol })) } })
    }
    throw new Error(`Unexpected Worker request: ${url.pathname}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  const requests = (path: string) => fetchMock.mock.calls
    .map(([input]) => new URL(String(input)))
    .filter((url) => url.pathname.endsWith(path))
  return { fetchMock, requests }
}

describe('public market boundary', () => {
  it('rejects missing, malformed, and oversized stored universes', async () => {
    const store = await migrationStore()
    await expect(loadStoredPublicMarketUniverse({ DB: store.database })).rejects.toThrow('not-found')
    store.sqlite.prepare(
      `INSERT INTO public_market_universe (id, payload_json, updated_at) VALUES ('primary', ?, ?)`,
    ).run(JSON.stringify({ symbols: ['not a ticker'] }), '2026-08-26T12:00:00.000Z')
    await expect(loadStoredPublicMarketUniverse({ DB: store.database })).rejects.toThrow()

    store.sqlite.prepare(`DELETE FROM public_market_universe WHERE id = 'primary'`).run()
    const symbols = Array.from(
      { length: MAX_WATCHLIST_SYMBOLS + 1 },
      (_, index) => symbolAt(index),
    )
    const insert = store.sqlite.prepare(
      `INSERT INTO internal_watchlist_items
        (symbol, instrument_type, origin, metadata_json, created_at, updated_at)
       VALUES (?, 'Equity', 'owner', '{}', ?, ?)`,
    )
    for (const symbol of symbols) insert.run(symbol, '2026-08-26T12:00:00.000Z', '2026-08-26T12:00:00.000Z')
    await expect(publishInternalWatchlistUniverse({ DB: store.database }))
      .rejects.toThrow('PublicMarketUniverse:too-many-symbols')
    expect(store.sqlite.prepare(`SELECT id FROM public_market_universe WHERE id = 'primary'`).get()).toBeUndefined()
    store.close()
  })

  it('stores exactly the alphabetized watchlist projection in one statement', async () => {
    const store = await migrationStore()
    const env = { DB: store.database }
    await publishInternalWatchlistUniverse(env)
    expect(store.sqlite.prepare(`SELECT payload_json FROM public_market_universe WHERE id = 'primary'`).get())
      .toEqual({ payload_json: JSON.stringify({ symbols: [] }) })

    const insert = store.sqlite.prepare(
      `INSERT INTO internal_watchlist_items
        (symbol, instrument_type, origin, metadata_json, created_at, updated_at)
       VALUES (?, 'Equity', ?, '{}', ?, ?)`,
    )
    for (const [symbol, origin] of [['MSFT', 'owner'], ['AAPL', 'scheduled-research'], ['BRK/B', 'owner']]) {
      insert.run(symbol, origin, '2026-08-26T12:00:00.000Z', '2026-08-26T12:00:00.000Z')
    }
    // Two publishes racing over a changing watchlist leave the copy of the list as it now is.
    await Promise.all([publishInternalWatchlistUniverse(env), publishInternalWatchlistUniverse(env)])
    store.sqlite.prepare(`DELETE FROM internal_watchlist_items WHERE symbol = 'MSFT'`).run()
    await publishInternalWatchlistUniverse(env, new Date('2026-08-27T12:00:00.000Z'))

    const watchlist = store.sqlite.prepare(`SELECT symbol FROM internal_watchlist_items ORDER BY symbol`).all()
      .map((row) => String(row.symbol))
    expect(store.sqlite.prepare(`SELECT payload_json, updated_at FROM public_market_universe WHERE id = 'primary'`).get())
      .toEqual({
        // Byte-for-byte the shape `JSON.stringify` of the schema object produced before.
        payload_json: JSON.stringify({ symbols: watchlist }),
        updated_at: '2026-08-27T12:00:00.000Z',
      })
    await expect(loadStoredPublicMarketUniverse(env)).resolves.toEqual({ symbols: ['AAPL', 'BRK/B'] })
    store.close()
  })

  it('does not hide a missing bulk symbol behind an individual-endpoint retry', async () => {
    const store = await migrationStore()
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'catalog-token', expires_in: 900 })
      if (url.includes('/instruments/equities?')) return Response.json({ data: { items: [] } })
      if (url.includes('/instruments/equities/SPCX')) throw new Error('Unexpected individual fallback')
      return new Response('', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { refreshTastytradeInstrumentCatalog } = await import('../src/server/tastytrade')

    await expect(refreshTastytradeInstrumentCatalog({
      BROKER_GATE: stubBrokerGate().namespace,
      DB: store.database,
      TASTYTRADE_CLIENT_SECRET: secret,
      TASTYTRADE_REFRESH_TOKEN: secret,
    }, ['SPCX'])).resolves.toMatchObject({ missingSymbols: ['SPCX'], receivedCount: 0 })
    expect(store.sqlite.prepare('SELECT resolution_status FROM instrument_catalog WHERE symbol = ?').get('SPCX'))
      .toEqual({ resolution_status: 'unresolved' })
    store.close()
  })

  it('publishes names, never a price, and asks the provider only for the session and missing names', async () => {
    const store = await migrationStore()
    seedWatchlist(store, seededItems(['NVDA']))
    await publishInternalWatchlistUniverse({ DB: store.database })
    const { requests } = workerProvider()
    const { brokerApi } = await import('../src/server/tastytrade')
    const env = marketEnv(store)

    await brokerApi().refreshPublicMarket(env, { session: true })
    const { sessionObservedAt, snapshot } = await brokerApi().loadStoredPublicMarketSnapshot(env, NOW)

    expect(snapshot.tickers).toEqual([{ assetType: 'stock', name: 'NVDA Inc.', symbol: 'NVDA' }])
    expect(snapshot).toMatchObject({ marketState: 'open', syncedAt: NOW.toISOString() })
    expect(sessionObservedAt).toBeDefined()
    expect(requests('/market-time/equities/sessions/current')).toHaveLength(1)
    expect(requests('/market-metrics')).toHaveLength(0)

    // Every name resolved and the session not due: the next refresh costs the provider nothing.
    const { fetchMock } = workerProvider()
    await brokerApi().refreshPublicMarket(env, { session: false })
    await brokerApi().loadStoredPublicMarketSnapshot(env, NOW)
    expect(fetchMock).not.toHaveBeenCalled()
    store.close()
  })

  it('leaves out a listed symbol the catalog could not resolve or no longer trades', async () => {
    const store = await migrationStore()
    const env = marketEnv(store)
    await persistInstrumentCatalog(env, [
      ...instrumentCatalogFromPayload([
        { active: true, description: 'Bloom Energy', 'instrument-type': 'Equity', symbol: 'BE' },
        { active: false, description: 'Delisted', 'instrument-type': 'Equity', symbol: 'DEAD' },
      ], ['BE', 'DEAD']),
      unresolvedInstrumentCatalogItem('GONE'),
    ])
    store.sqlite.prepare(`INSERT INTO public_market_universe (id, payload_json, updated_at) VALUES ('primary', ?, ?)`)
      .run(JSON.stringify({ symbols: ['BE', 'DEAD', 'GONE'] }), NOW.toISOString())
    const { brokerApi } = await import('../src/server/tastytrade')
    const { snapshot } = await brokerApi().loadStoredPublicMarketSnapshot(env, NOW)
    expect(snapshot.tickers).toEqual([{ name: 'Bloom Energy', symbol: 'BE' }])
    store.close()
  })

  it('carries only the snapshot\'s own catalysts', async () => {
    // The catalyst table holds rows for names no snapshot lists: a member's agent researching
    // anything it likes, a symbol since removed. The snapshot may not carry them.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const store = await migrationStore()
    seedWatchlist(store, [{ symbol: 'NVDA', origin: 'owner' }])
    await publishInternalWatchlistUniverse({ DB: store.database })
    const researched = (symbol: string) => ({
      confidence: 'estimated' as const,
      date: '2026-09-15',
      id: `member-research:${symbol}:investor-event:2026-09-15`,
      kind: 'investor-event' as const,
      source: 'Member research · investors.example.com',
      sourceUrl: 'https://investors.example.com/events',
      symbol,
      timing: 'unknown' as const,
      title: `${symbol} investor day`,
      updatedAt: '2026-08-26T12:00:00.000Z',
    })
    await store.database.batch(catalystUpsertStatements(
      store.database, 'member-research', [researched('NVDA'), researched('META')], '2026-08-26T12:00:00.000Z',
    ))
    workerProvider()
    const { brokerApi } = await import('../src/server/tastytrade')
    const env = marketEnv(store)
    try {
      await brokerApi().refreshPublicMarket(env, { session: false })
      const { snapshot } = await brokerApi().loadStoredPublicMarketSnapshot(env)
      expect(snapshot.catalysts.map((catalyst) => catalyst.symbol)).toEqual(['NVDA'])
      // A symbol lookup served from the store reads that one symbol's calendar.
      const lookup = await brokerApi().lookupStoredMarketSymbol(env, 'NVDA')
      expect(lookup?.catalysts).toEqual(snapshot.catalysts)
    } finally {
      vi.useRealTimers()
      store.close()
    }
  })
})

describe('daily market refresh', () => {
  const postClose = new Date('2026-09-07T20:30:00.000Z')

  it('pages the published list into broker-sized earnings reads', async () => {
    const store = await migrationStore()
    const symbols = Array.from({ length: BROKER_SYMBOL_CHUNK_SIZE + 5 }, (_, index) => symbolAt(index))
    seedWatchlist(store, seededItems(symbols))
    const { requests } = workerProvider()
    const { refreshDailyMarket } = await import('../src/server/scheduled-jobs')

    await expect(refreshDailyMarket(marketEnv(store), postClose)).resolves
      .toEqual({ event: 'DailyMarketRefreshed', symbolCount: symbols.length })
    expect(requests('/market-metrics').map((url) => url.searchParams.get('symbols')!.split(',').length))
      .toEqual([BROKER_SYMBOL_CHUNK_SIZE, 5])
    store.close()
  })

  it('retires a stored earnings date only for a symbol whose metrics row arrived', async () => {
    // A metrics row with no upcoming earnings is the provider saying the date is gone. A symbol
    // whose row never arrived said nothing, so its stored date must survive.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(postClose)
    const store = await migrationStore()
    seedWatchlist(store, [{ symbol: 'AMD', origin: 'owner' }, { symbol: 'NVDA', origin: 'owner' }])
    const earnings = (symbol: string) => ({
      confidence: 'estimated' as const,
      date: '2026-09-15',
      id: `tastytrade:${symbol}:earnings`,
      kind: 'earnings' as const,
      source: 'tastytrade market metrics',
      sourceUrl: 'https://developer.tastytrade.com/open-api-spec/market-metrics/',
      symbol,
      timing: 'unknown' as const,
      title: `${symbol} earnings`,
      updatedAt: '2026-08-26T12:00:00.000Z',
    })
    await store.database.batch(catalystUpsertStatements(
      store.database, 'tastytrade', [earnings('AMD'), earnings('NVDA')], '2026-08-26T12:00:00.000Z',
    ))
    workerProvider({ metrics: () => [{ symbol: 'NVDA' }] })
    const { refreshDailyMarket } = await import('../src/server/scheduled-jobs')
    try {
      await expect(refreshDailyMarket(marketEnv(store), postClose)).resolves
        .toEqual({ event: 'DailyMarketRefreshed', symbolCount: 1 })
      expect(store.sqlite.prepare("SELECT symbol FROM catalysts WHERE source_provider = 'tastytrade'").all())
        .toEqual([{ symbol: 'AMD' }])
    } finally {
      vi.useRealTimers()
      store.close()
    }
  })

  it('skips the off-season UTC fire and says so, rather than refreshing twice', async () => {
    const { fetchMock } = workerProvider()
    const { refreshDailyMarket } = await import('../src/server/scheduled-jobs')
    await expect(refreshDailyMarket({}, new Date('2026-09-16T21:30:00.000Z'))).resolves
      .toEqual({ event: 'DailyMarketRefreshSkipped', reason: 'not-post-close' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('member quotes', () => {
  const credential = { accessToken: 'member-token', broker: 'tastytrade' as const }

  it('reads on the member\'s own token alone, and stores nothing', async () => {
    const store = await migrationStore()
    const workerSecret = { get: vi.fn(async () => 'secret') }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = new URL(String(input))
      return Response.json({ data: { items: url.pathname.endsWith('/market-metrics')
        ? [{ symbol: 'BE', 'implied-volatility-index-rank': '0.55' }, { symbol: 'NVDA' }]
        // NVDA has no quote row, so it is left out rather than shown at zero.
        : [{ symbol: 'BE', mark: '100', 'previous-close': '98', 'updated-at': '2026-08-26T13:31:00.000Z' }] } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { brokerApi } = await import('../src/server/tastytrade')

    const quotes = await brokerApi().loadMemberQuotes({
      ...marketEnv(store), TASTYTRADE_CLIENT_SECRET: workerSecret, TASTYTRADE_REFRESH_TOKEN: workerSecret,
    }, ['BE', 'NVDA'], credential)

    expect(quotes).toEqual([expect.objectContaining({ change: 2, ivRank: 55, price: 100, symbol: 'BE' })])
    expect(warned).toHaveBeenCalledWith('MarketSymbolsDropped', 1)
    expect(fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get('Authorization')))
      .toEqual(['Bearer member-token', 'Bearer member-token'])
    expect(workerSecret.get).not.toHaveBeenCalled()
    for (const table of ['tastytrade_market_quotes', 'tastytrade_market_metrics']) {
      expect(store.sqlite.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({ count: 0 })
    }
    store.close()
  })
})
