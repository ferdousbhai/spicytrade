import { migrationStore, type SqliteD1Store } from './sqlite-d1'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { z } from 'zod'

import { createPublicMarketTool } from '../src/server/mcp-tools'
import {
  createPublicSymbolSearchTool,
  PublicSymbolSearchError,
} from '../src/server/public-market-tools'
import { MAX_QUERY_LENGTH } from '../src/server/symbol-search'
import { toolInputSchema } from '../src/server/tool-input-schema'
import {
  SymbolSearchParameters,
  SymbolSearchQueryError,
} from '../src/server/brokerage-read-contracts'
import { resetBrokerApi, setBrokerApi } from '../src/server/tastytrade'
import { stubBroker } from './broker-stub'

describe('anonymous read_market', () => {
  it('offers price history only, with no way to ask for a quote or volatility', () => {
    const tool = createPublicMarketTool()
    expect(tool.parameters.safeParse({ symbols: ['$nvda'] }).success).toBe(true)
    expect(tool.parameters.safeParse({ include: ['quotes'], symbols: ['NVDA'] }).success).toBe(false)
    expect(Object.keys(z.toJSONSchema(tool.parameters, { io: 'input' }).properties ?? {}).sort()).toEqual(['history', 'symbols'])
  })
})

describe('anonymous symbol search', () => {
  // The real search route behind the tool, over a stub broker and an edge cache that holds
  // nothing, so each call reaches the route's own answer.
  const broker = stubBroker()
  let store: SqliteD1Store

  beforeEach(async () => {
    store = await migrationStore()
    vi.clearAllMocks()
    setBrokerApi(broker)
    vi.stubGlobal('caches', { default: { match: async () => undefined, put: async () => undefined } })
  })

  afterEach(() => {
    store.close()
    resetBrokerApi()
  })

  function searchTool() {
    return createPublicSymbolSearchTool({ AUTH_BASE_URL: 'https://spice.test', DB: store.database })
  }

  it('advertises the search route\'s own query bound', () => {
    expect(toolInputSchema(searchTool().parameters)).toMatchObject({ properties: { query: { maxLength: MAX_QUERY_LENGTH } } })
  })

  it('reports a clean miss as a result', async () => {
    broker.lookupPublicMarketSymbol.mockResolvedValue(undefined)
    const result = await searchTool().execute({ query: 'ZZZZ' })
    expect(JSON.parse(result.content[0]!.text)).toEqual({ error: 'No tradable symbol matches that search' })
  })

  it('accepts exactly the queries the signed-in search_symbols accepts', () => {
    const anonymous = searchTool().parameters
    for (const query of ['NVDA', '$sofi', 'SoFi Technologies', '_a', '%%', '_ %', '   ', 'Soci\u00e9t\u00e9', 'A'.repeat(MAX_QUERY_LENGTH + 1)]) {
      expect(anonymous.safeParse({ query }).success).toBe(SymbolSearchParameters.safeParse({ query }).success)
    }
    // Nothing the route would empty out, and nothing outside printable ASCII, is advertised.
    for (const query of ['%%', '_ %', '   ', 'Soci\u00e9t\u00e9']) expect(anonymous.safeParse({ query }).success).toBe(false)
  })

  it('refuses a query the route refuses rather than reporting an outage', async () => {
    // Only wildcards, reaching execute past the schema: the route answers 400 before any lookup.
    const refused = searchTool().execute({ query: '%%' })
    await expect(refused).rejects.toBeInstanceOf(SymbolSearchQueryError)
    await expect(refused).rejects.not.toBeInstanceOf(PublicSymbolSearchError)
    expect(broker.lookupPublicMarketSymbol).not.toHaveBeenCalled()
  })

  it('fails visibly rather than returning an outage as a search result', async () => {
    broker.lookupPublicMarketSymbol.mockRejectedValue(new Error('ProviderDown'))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(searchTool().execute({ query: 'NVDA' })).rejects.toBeInstanceOf(PublicSymbolSearchError)
  })
})
