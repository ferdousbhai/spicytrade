import { afterEach, describe, expect, it, vi } from 'vitest'

import { migrationStore, seededItems, seedWatchlist, type SqliteD1Store } from './sqlite-d1'
import {
  instrumentCatalogFromPayload,
  persistInstrumentCatalog,
  unresolvedInstrumentCatalogItem,
} from '../src/server/instrument-catalog'
import { stubBrokerGate } from './broker-stub'
import { MAX_QUERY_LENGTH, searchInstrumentCatalog, searchableQuery } from '../src/server/symbol-search'
import { readInternalWatchlist } from '../src/server/internal-watchlist'

afterEach(() => {
  vi.resetModules()
})

async function seedCatalog(
  env: { DB: D1Database },
  rows: readonly { active?: boolean; description: string; resolved?: boolean; symbol: string }[],
): Promise<void> {
  await persistInstrumentCatalog(env, rows.flatMap((row) => row.resolved === false
    ? [unresolvedInstrumentCatalogItem(row.symbol)]
    : instrumentCatalogFromPayload([{
        active: row.active ?? true,
        description: row.description,
        'instrument-type': 'Equity',
        symbol: row.symbol,
      }], [row.symbol])))
}

describe('symbol search query shape', () => {
  it('refuses an empty or oversized search and neutralizes LIKE wildcards', () => {
    expect(searchableQuery('   ')).toBeUndefined()
    expect(searchableQuery('a'.repeat(MAX_QUERY_LENGTH + 1))).toBeUndefined()
    expect(searchableQuery('  bloom   energy ')).toBe('BLOOM ENERGY')
    expect(searchableQuery('%_%')).toBeUndefined()
    expect(searchableQuery('blo%om')).toBe('BLO OM')
  })
})

describe('instrument catalog fallback search', () => {
  it('ranks an exact ticker over a prefix, and a name match under both', async () => {
    const store = await migrationStore()
    const env = { DB: store.database }
    await seedCatalog(env, [
      { description: 'Bloom Energy Corporation', symbol: 'BE' },
      { description: 'Beam Therapeutics', symbol: 'BEAM' },
      { description: 'ProShares UltraPro QQQ', symbol: 'TQQQ' },
      { description: 'Blossom Industries', symbol: 'BLOM' },
    ])

    await expect(searchInstrumentCatalog(env, 'be')).resolves.toEqual([
      { name: 'Bloom Energy Corporation', symbol: 'BE' },
      { name: 'Beam Therapeutics', symbol: 'BEAM' },
    ])
    await expect(searchInstrumentCatalog(env, 'bloom energy')).resolves.toEqual([
      { name: 'Bloom Energy Corporation', symbol: 'BE' },
    ])
    await expect(searchInstrumentCatalog(env, 'ultrapro')).resolves.toEqual([
      { name: 'ProShares UltraPro QQQ', symbol: 'TQQQ' },
    ])
    store.close()
  })

  it('matches a company name whatever the case or accents of the search', async () => {
    const store = await migrationStore()
    const env = { DB: store.database }
    await seedCatalog(env, [
      { description: 'Soci\u00e9t\u00e9 G\u00e9n\u00e9rale', symbol: 'SCGLY' },
      { description: 'Nestl\u00e9 S.A.', symbol: 'NSRGY' },
          ])
    const societe = { name: 'Soci\u00e9t\u00e9 G\u00e9n\u00e9rale', symbol: 'SCGLY' }
    for (const query of ['soci\u00e9t\u00e9 g\u00e9n\u00e9rale', 'SOCIETE GENERALE', 'societe generale', 'G\u00c9N\u00c9RALE']) {
      await expect(searchInstrumentCatalog(env, query)).resolves.toEqual([societe])
    }
    // A decomposed accent (e + combining acute) reads the same as the precomposed one.
    await expect(searchInstrumentCatalog(env, 'nestle\u0301')).resolves.toEqual([{ name: 'Nestl\u00e9 S.A.', symbol: 'NSRGY' }])
    await expect(searchInstrumentCatalog(env, 'nestle')).resolves.toEqual([{ name: 'Nestl\u00e9 S.A.', symbol: 'NSRGY' }])
    store.close()
  })

  it('still finds a row written before search names existed, by its raw name', async () => {
    const store = await migrationStore()
    const env = { DB: store.database }
    await seedCatalog(env, [{ description: 'Bloom Energy Corporation', symbol: 'BE' }])
    await store.database.prepare('UPDATE instrument_catalog SET search_name = NULL').run()
    await expect(searchInstrumentCatalog(env, 'bloom')).resolves.toEqual([{ name: 'Bloom Energy Corporation', symbol: 'BE' }])
    await expect(searchInstrumentCatalog(env, 'energy')).resolves.toEqual([{ name: 'Bloom Energy Corporation', symbol: 'BE' }])
    store.close()
  })

  it('answers a full-length search with accented letters instead of failing D1\'s pattern limit', async () => {
    const store = await migrationStore()
    const env = { DB: store.database }
    // The most characters a search may have, but over that many bytes once accents are UTF-8.
    const longest = 'Soci\u00e9t\u00e9 G\u00e9n\u00e9rale '.padEnd(MAX_QUERY_LENGTH, 'x')
    await expect(searchInstrumentCatalog(env, longest)).resolves.toEqual([])
    store.close()
  })

  it('never answers with an unresolved or inactive instrument', async () => {
    const store = await migrationStore()
    const env = { DB: store.database }
    await seedCatalog(env, [
      { active: false, description: 'Delisted Industries', symbol: 'DEAD' },
      { description: 'Unknown Holdings', resolved: false, symbol: 'HUH' },
    ])

    await expect(searchInstrumentCatalog(env, 'DEAD')).resolves.toEqual([])
    await expect(searchInstrumentCatalog(env, 'HUH')).resolves.toEqual([])
    store.close()
  })

  it('answers exact and full prefix matches from the symbol primary key without running a %LIKE% scan', async () => {
    const store = await migrationStore()
    try {
      await seedCatalog({ DB: store.database }, [
        { description: 'Bloom Energy Corporation', symbol: 'BE' },
        { description: 'Beam Therapeutics', symbol: 'BEAM' },
        { description: 'Beacon Roofing Supply', symbol: 'BECN' },
        { description: 'KE Holdings Inc.', symbol: 'BEKE' },
        { description: 'Bel Fuse Inc.', symbol: 'BELFA' },
        { description: 'Berkeley Lights Inc.', symbol: 'BLI' },
      ])

      const executedSql: string[] = []
      const prepare = store.database.prepare.bind(store.database)
      const database = Object.assign(store.database, {
        prepare: (query: string) => {
          executedSql.push(query)
          return prepare(query)
        },
      })

      // limit = 1 exact match stops on a single primary-key lookup (no %LIKE% scan).
      await expect(searchInstrumentCatalog({ DB: database }, 'be', 1)).resolves.toEqual([
        { name: 'Bloom Energy Corporation', symbol: 'BE' },
      ])
      expect(executedSql).toHaveLength(1)
      expect(executedSql[0]).not.toContain('LIKE')

      // Five prefix matches fill limit = 5 directly from the symbol primary-key range scan.
      executedSql.length = 0
      await expect(searchInstrumentCatalog({ DB: database }, 'be', 5)).resolves.toEqual([
        { name: 'Bloom Energy Corporation', symbol: 'BE' },
        { name: 'Beam Therapeutics', symbol: 'BEAM' },
        { name: 'Beacon Roofing Supply', symbol: 'BECN' },
        { name: 'KE Holdings Inc.', symbol: 'BEKE' },
        { name: 'Bel Fuse Inc.', symbol: 'BELFA' },
      ])
      expect(executedSql).toHaveLength(1)
      expect(executedSql[0]).not.toContain('LIKE')

      // Fewer prefix matches than limit still appends non-duplicate company-name matches after them.
      await expect(searchInstrumentCatalog({ DB: database }, 'berk', 5)).resolves.toEqual([
        { name: 'Berkeley Lights Inc.', symbol: 'BLI' },
      ])

      // Verify SQLite uses the symbol PRIMARY KEY index (not the full resolved_description index) for prefix range lookups.
      const plan = store.sqlite.prepare(
        `EXPLAIN QUERY PLAN SELECT symbol, description, short_description
         FROM instrument_catalog
         WHERE symbol >= ?1 AND symbol < ?2 AND +resolution_status = 'resolved' AND coalesce(active, 1) = 1`,
      ).all('BE', 'BF')
      expect(plan.map((row) => String(row.detail)).join(' ')).toContain('USING INDEX sqlite_autoindex_instrument_catalog_1')
    } finally {
      store.close()
    }
  })
})

describe('public symbol lookup', () => {
  async function seededStore(): Promise<SqliteD1Store> {
    const store = await migrationStore()
    seedWatchlist(store, seededItems(['NVDA']))
    return store
  }

  function marketFetch(): ReturnType<typeof vi.fn> {
    return vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/oauth/token')) {
        return Response.json({ access_token: 'public-read-token', expires_in: 900 })
      }
      if (url.pathname.endsWith('/instruments/equities')) {
        return Response.json({ data: { items: url.searchParams.getAll('symbol[]')
          .filter((symbol) => symbol !== 'NOPE')
          .map((symbol) => ({
            active: true, description: `${symbol} Corporation`, 'instrument-type': 'Equity', symbol,
          })) } })
      }
      return new Response('', { status: 404 })
    })
  }

  it('resolves an unlisted ticker against the broker and admits it to the maintained list', async () => {
    const store = await seededStore()
    vi.stubGlobal('fetch', marketFetch())
    const { brokerApi } = await import('../src/server/tastytrade')
    const secret: SecretsStoreSecret = { get: async () => 'secret' }
    const env = {
      BROKER_GATE: stubBrokerGate().namespace,
      DB: store.database,
      TASTYTRADE_CLIENT_SECRET: secret,
      TASTYTRADE_REFRESH_TOKEN: secret,
    }

    await seedCatalog(env, [{ symbol: 'TQQQX', description: 'TQQQ Fund' }])
    await expect(brokerApi().lookupStoredMarketSymbol(env, 'TQQQ')).resolves.toBeUndefined()
    const lookup = await brokerApi().lookupPublicMarketSymbol(env, 'TQQQ')

    expect(lookup?.ticker).toEqual({ name: 'TQQQ Corporation', symbol: 'TQQQ' })
    expect(lookup?.watchlisted).toBe(true)
    // A reader's lookup is recorded as exactly that, so it can never outrank a researched name.
    const items = await readInternalWatchlist(env)
    expect(items.find((item) => item.symbol === 'TQQQ')?.origin).toBe('visitor-search')
    expect(JSON.parse(String(store.sqlite.prepare(
      `SELECT payload_json FROM public_market_universe WHERE id = 'primary'`,
    ).get()?.payload_json)).symbols).toContain('TQQQ')
    store.close()
  })

  it('does not admit a catalog prefix when the exact ticker is missing at the broker', async () => {
    const store = await seededStore()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/oauth/token')) {
        return Response.json({ access_token: 'public-read-token', expires_in: 900 })
      }
      if (url.pathname.endsWith('/instruments/equities')) {
        return Response.json({ data: { items: [] } })
      }
      return new Response('', { status: 404 })
    }))
    const { brokerApi } = await import('../src/server/tastytrade')
    const secret: SecretsStoreSecret = { get: async () => 'secret' }
    const env = {
      BROKER_GATE: stubBrokerGate().namespace,
      DB: store.database,
      TASTYTRADE_CLIENT_SECRET: secret,
      TASTYTRADE_REFRESH_TOKEN: secret,
    }

    await seedCatalog(env, [{ symbol: 'TQQQX', description: 'TQQQ Fund' }])
    await expect(brokerApi().lookupPublicMarketSymbol(env, 'TQQQ')).resolves.toBeUndefined()
    const items = await readInternalWatchlist(env)
    expect(items.some((item) => item.symbol === 'TQQQ' || item.symbol === 'TQQQX')).toBe(false)
    store.close()
  })

  it('answers nothing for a symbol the broker does not know, and adds nothing', async () => {
    const store = await seededStore()
    vi.stubGlobal('fetch', marketFetch())
    const { brokerApi } = await import('../src/server/tastytrade')
    const secret: SecretsStoreSecret = { get: async () => 'secret' }
    const env = {
      BROKER_GATE: stubBrokerGate().namespace,
      DB: store.database,
      TASTYTRADE_CLIENT_SECRET: secret,
      TASTYTRADE_REFRESH_TOKEN: secret,
    }

    await expect(brokerApi().lookupPublicMarketSymbol(env, 'NOPE')).resolves.toBeUndefined()
    await expect(brokerApi().lookupPublicMarketSymbol(env, 'not a ticker at all')).resolves.toBeUndefined()
    expect((await readInternalWatchlist(env)).some((item) => item.symbol === 'NOPE')).toBe(false)
    store.close()
  })
})
