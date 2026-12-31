import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { persistResearchCatalysts } from '../src/server/catalysts'
import { publishDailyBrief } from '../src/server/daily-brief-store'
import { readBriefArchive, readBriefPage, readSymbolPage, readSymbolPageSymbols, readThesisPage } from '../src/server/public-pages'
import { sitemapResponse } from '../src/server/sitemap'
import { syncThesesFromBrief } from '../src/server/thesis-store'
import { type AppEnv } from '../src/server/env'
import { instrumentCatalogFromPayload, persistInstrumentCatalog, unresolvedInstrumentCatalogItem } from '../src/server/instrument-catalog'
import { unsupportedDatabase } from './fake-d1'
import { dailyBriefFixture } from './fixtures/market'
import { migrationStore, type SqliteD1Store } from './sqlite-d1'

const { id: _id, publishedAt: _publishedAt, ...submission } = dailyBriefFixture
const OBSERVED_AT = new Date('2026-08-13T13:31:00.000Z')
const NOW = new Date('2026-08-13T15:00:00.000Z')

let store: SqliteD1Store
/** Every statement the code under test prepared, so a read path can be held to reads. */
let prepared: string[]
let env: AppEnv

function publishUniverse(symbols: readonly string[]): void {
  store.sqlite.prepare(
    `INSERT OR REPLACE INTO public_market_universe (id, payload_json, updated_at) VALUES ('primary', ?, ?)`,
  ).run(JSON.stringify({ symbols }), OBSERVED_AT.toISOString())
}

/** NVDA and BRK/B are listed and resolved; ZZZQ is listed but unresolved; TSLA is resolved but unlisted. */
async function seedMarket(): Promise<void> {
  publishUniverse(['BRK/B', 'NVDA', 'ZZZQ'])
  const resolved = ['NVDA', 'BRK/B', 'TSLA']
  await persistInstrumentCatalog({ DB: store.database }, [
    ...instrumentCatalogFromPayload(resolved.map((symbol) => ({
      active: true, description: `${symbol} Inc.`, 'instrument-type': 'Equity', symbol,
    })), resolved),
    unresolvedInstrumentCatalogItem('ZZZQ'),
  ])
  await persistResearchCatalysts({ DB: store.database }, 'gemini', [{
    confidence: 'estimated',
    date: '2026-09-22',
    description: 'Management presents the roadmap.',
    id: 'gemini:NVDA:investor-event:2026-09-22',
    kind: 'investor-event',
    source: 'Gemini search · investor.nvidia.com',
    sourceUrl: 'https://investor.nvidia.com/events/default.aspx',
    symbol: 'NVDA',
    timing: 'pre-market',
    title: 'NVIDIA investor day',
    updatedAt: OBSERVED_AT.toISOString(),
  }], OBSERVED_AT)
}

const totalChanges = () => store.sqlite.prepare('SELECT total_changes() AS n').get()
/** Row counts of the tables a search, an admission, a refresh claim or a budgeted lookup writes. */
const boughtRows = () => ['catalyst_runs', 'internal_watchlist_items', 'market_refresh_lease', 'public_search_budget']
  .map((table) => store.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get())

beforeEach(async () => {
  // The stored read asks the calendar for dates from today on, by the real clock.
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  store = await migrationStore()
  prepared = []
  const database: D1Database = {
    ...unsupportedDatabase(),
    batch: async <T = unknown>(statements: D1PreparedStatement[]) => store.database.batch<T>(statements),
    prepare: (sql) => {
      prepared.push(sql)
      return store.database.prepare(sql)
    },
  }
  env = { DB: database }
})

afterEach(() => {
  store.close()
  vi.useRealTimers()
})

describe('symbol page read', () => {
  it('carries the stored ticker and its calendar, and no brief\'s recommendation', async () => {
    await seedMarket()
    await publishDailyBrief(store.database, submission, new Date('2026-08-13T13:35:00.000Z'))

    const page = await readSymbolPage(env, 'NVDA', NOW)
    expect(page?.ticker).toEqual({ name: 'NVDA Inc.', symbol: 'NVDA' })
    expect(page?.readAt).toBe(NOW.toISOString())
    expect(page?.catalysts.map((catalyst) => catalyst.id)).toEqual(['gemini:NVDA:investor-event:2026-09-22'])
    expect(page?.catalysts[0]?.description).toBe('Management presents the roadmap.')
    expect(page).not.toHaveProperty('recommendation')

    const shareClass = await readSymbolPage(env, 'BRK/B', NOW)
    expect(shareClass?.ticker.symbol).toBe('BRK/B')
    expect(shareClass?.catalysts).toEqual([])
  })

  it('answers null for a symbol the public snapshot does not show', async () => {
    await seedMarket()
    // In the catalog, but not on the published list: the store holding it is not the page existing.
    await expect(readSymbolPage(env, 'TSLA', NOW)).resolves.toBeNull()
    // Listed, but the catalog could not resolve it: the snapshot leaves it out, so there is no page.
    await expect(readSymbolPage(env, 'ZZZQ', NOW)).resolves.toBeNull()
    await expect(readSymbolPage(env, 'not a symbol', NOW)).rejects.toThrow()
  })

  it('only reads: no write, no provider request, whether the symbol has a page or not', async () => {
    await seedMarket()
    await publishDailyBrief(store.database, submission, new Date('2026-08-13T13:35:00.000Z'))
    const fetchSpy = vi.fn(async () => { throw new Error('a page read must not reach the network') })
    vi.stubGlobal('fetch', fetchSpy)
    const before = totalChanges()
    const bought = boughtRows()

    for (const symbol of ['NVDA', 'BRK/B', 'TSLA', 'ZZZQ', 'AAPL']) await readSymbolPage(env, symbol, NOW)

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(totalChanges()).toEqual(before)
    expect(prepared.length).toBeGreaterThan(0)
    for (const sql of prepared) expect(sql.trimStart()).toMatch(/^SELECT\b/)
    // Nothing a crawl could have bought: no search receipt, watchlist row, refresh lease or search budget.
    expect(boughtRows()).toEqual(bought)
  })

  it('throws, rather than answering as a missing page, when the store cannot be read', async () => {
    await expect(readSymbolPage({}, 'NVDA', NOW)).rejects.toThrow('PublicPages:store-unavailable')
    // No published universe at all is an unready store, not a symbol without a page.
    await expect(readSymbolPage(env, 'NVDA', NOW)).rejects.toThrow('PublicMarketUniverse:not-found')
  })
})

describe('brief page reads', () => {
  it('reads one market date with its neighbours and the names that have a symbol page', async () => {
    await seedMarket()
    await publishDailyBrief(store.database, { ...submission, marketDate: '2026-08-12', recommendations: [] }, new Date('2026-08-12T13:35:00.000Z'))
    const brief = await publishDailyBrief(store.database, {
      ...submission,
      recommendations: [
        ...submission.recommendations,
        { direction: 'neutral', symbol: 'TSLA', thesis: 'Unlisted.', trade: 'TSLA 300c' },
        { direction: 'bearish', symbol: 'ZZZQ', thesis: 'Unresolved.', trade: 'ZZZQ 5p' },
      ],
      reviewed: [{ decision: 'pass', reason: 'Too far, too fast.', symbol: 'BRK/B' }, { decision: 'pass', reason: 'Unlisted.', symbol: 'TSLA' }],
    }, new Date('2026-08-13T13:35:00.000Z'))

    await expect(readBriefPage(env, '2026-08-13')).resolves.toEqual({
      brief,
      newerMarketDate: null,
      olderMarketDate: '2026-08-12',
      symbolsWithPages: ['NVDA', 'BRK/B'],
    })
    await expect(readBriefPage(env, '2026-08-12')).resolves.toMatchObject({ newerMarketDate: '2026-08-13', olderMarketDate: null, symbolsWithPages: [] })
    await expect(readBriefPage(env, '2026-08-14')).resolves.toBeNull()
    await expect(readBriefPage({}, '2026-08-13')).rejects.toThrow('PublicPages:store-unavailable')
    for (const sql of prepared) expect(sql.trimStart()).toMatch(/^SELECT\b/)
  })

  it('lists every brief newest first with its names', async () => {
    await publishDailyBrief(store.database, { ...submission, marketDate: '2026-08-12', recommendations: [] }, new Date('2026-08-12T13:35:00.000Z'))
    const reviewed = [
      { decision: 'pass' as const, reason: 'Too far, too fast.', symbol: 'AMD' },
      { decision: 'hold' as const, reason: 'Still true.', symbol: 'MU' },
    ]
    await publishDailyBrief(store.database, { ...submission, reviewed }, new Date('2026-08-13T13:35:00.000Z'))
    await expect(readBriefArchive(env)).resolves.toEqual([
      { marketDate: '2026-08-13', reviewed: ['AMD', 'MU'], symbols: ['NVDA'] },
      { marketDate: '2026-08-12', reviewed: [], symbols: [] },
    ])
  })
})

describe('sitemap', () => {
  it('lists the static pages, every thesis dossier, every brief page and every symbol the snapshot shows', async () => {
    await seedMarket()
    await publishDailyBrief(store.database, { ...submission, marketDate: '2026-08-12' }, new Date('2026-08-12T13:35:00.000Z'))
    const latestBrief = await publishDailyBrief(store.database, submission, new Date('2026-08-13T13:35:00.000Z'))
    await syncThesesFromBrief(store.database, latestBrief, async () => [])

    await expect(readSymbolPageSymbols(env)).resolves.toEqual(['BRK/B', 'NVDA'])
    const thesisPage = await readThesisPage(env, 'nvda-2026-08-13', NOW)
    expect(thesisPage?.thesis.symbol).toBe('NVDA')
    expect(thesisPage?.hasSymbolPage).toBe(true)

    const response = await sitemapResponse(env)
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('application/xml; charset=utf-8')
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=3600')
    const locations = [...(await response.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1])
    expect(locations).toEqual([
      'https://spicy.trade/dd',
      'https://spicy.trade/watch',
      'https://spicy.trade/connect',
      'https://spicy.trade/briefs',
      'https://spicy.trade/pricing',
      'https://spicy.trade/disclosures',
      'https://spicy.trade/terms',
      'https://spicy.trade/privacy',
      'https://spicy.trade/dd/nvda-2026-08-13',
      'https://spicy.trade/briefs/2026-08-13',
      'https://spicy.trade/briefs/2026-08-12',
      'https://spicy.trade/options/BRK%2FB',
      'https://spicy.trade/options/NVDA',
    ])
    for (const sql of prepared) expect(sql.trimStart()).toMatch(/^SELECT\b/)
  })

  it('answers with an uncached error, never a partial sitemap, when a read it depends on fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    // Briefs are readable, but no universe is published: the symbol pages cannot be listed.
    await publishDailyBrief(store.database, submission, new Date('2026-08-13T13:35:00.000Z'))
    const unready = await sitemapResponse(env)
    expect(unready.status).toBe(503)
    expect(unready.headers.get('Cache-Control')).toBe('no-store')
    expect(await unready.text()).not.toContain('<urlset')

    // A universe with nothing resolved is a cold store, likewise not an empty symbol list.
    publishUniverse(['NVDA'])
    expect((await sitemapResponse(env)).status).toBe(503)

    // The symbols are readable, but one stored brief no longer meets the contract.
    await seedMarket()
    store.sqlite.prepare("INSERT INTO daily_briefs (id, published_at, payload_json) VALUES ('brief-2026-08-12', 'x', '{}')").run()
    expect((await sitemapResponse(env)).status).toBe(503)
    expect((await sitemapResponse({})).status).toBe(503)
    expect(error).toHaveBeenCalledWith('SitemapUnavailable', expect.any(String))
  })
})

describe('robots.txt', () => {
  it('disallows /oauth/ alongside private API and authorization routes', async () => {
    const { Route } = await import('../src/routes/robots[.]txt')
    // SAFETY: Route.options.server.handlers.GET is declared on the robots.txt file route.
    const handlers = Route.options.server?.handlers as { GET: () => Response }
    const response = handlers.GET()
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=3600')
    const body = await response.text()
    expect(body).toContain('Disallow: /api/')
    expect(body).toContain('Disallow: /authorize')
    expect(body).toContain('Disallow: /connect/agent')
    expect(body).toContain('Disallow: /oauth/')
  })
})
