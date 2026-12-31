import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { type JsonObject } from '../src/domain/json-payload'
import { findOptionContracts, readInstrumentQuotes } from '../src/server/brokerage-read-tools'
import {
  clearOptionChainCache,
  MAX_OPTION_CHAIN_CACHE_ENTRIES,
  OPTION_CHAIN_CACHE_TTL_MS,
} from '../src/server/option-chain-cache'
import { resolveEquityOptionTuples } from '../src/server/option-contract'
import { resetBrokerApi, setBrokerApi } from '../src/server/tastytrade'
import { brokerCredential, stubBroker } from './broker-stub'
import { symbolAt } from './symbols'

const mocks = stubBroker()
const NOW = new Date('2026-08-13T12:00:00.000Z')

function optionRow(underlying: string, overrides: JsonObject = {}): JsonObject {
  const symbol = `${underlying.padEnd(6, ' ')}260918C00200000`
  return {
    active: true,
    'expiration-date': '2026-09-18',
    'instrument-type': 'Equity Option',
    'is-closing-only': false,
    'option-chain-type': 'Standard',
    'option-type': 'C',
    'root-symbol': underlying,
    'shares-per-contract': 100,
    'streamer-symbol': `.${underlying}260918C200`,
    'strike-price': '200',
    symbol,
    'underlying-symbol': underlying,
    ...overrides,
  }
}

beforeEach(() => {
  setBrokerApi(mocks)
  mocks.tastyRequest.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
  resetBrokerApi()
  clearOptionChainCache()
})

describe('option-chain catalog isolate cache', () => {
  it('reuses cached contract catalogs across findOptionContracts, tuple resolution, and quotes while keeping live quotes and OI fresh', async () => {
    let marketDataCalls = 0
    mocks.tastyRequest.mockImplementation(async (_env, path: string) => {
      if (path === '/option-chains/AAPL') {
        return { data: { items: [optionRow('AAPL')] } }
      }
      if (path.startsWith('/market-data/by-type?')) {
        marketDataCalls += 1
        return {
          data: {
            items: [{
              ask: 3.2 + marketDataCalls,
              bid: 3.0 + marketDataCalls,
              instrumentType: 'Equity Option',
              'open-interest': 1_000 * marketDataCalls,
              symbol: 'AAPL  260918C00200000',
              updatedAt: `2026-08-13T12:00:0${marketDataCalls}.000Z`,
              volume: 50 * marketDataCalls,
            }],
          },
        }
      }
      throw new Error(`Unexpected path: ${path}`)
    })

    const firstFind = await findOptionContracts({}, {
      expiry: '2026-09-18', optionType: 'C', strike: 200, underlying: 'AAPL',
    }, brokerCredential, NOW)
    const secondFind = await findOptionContracts({}, {
      expiry: '2026-09-18', optionType: 'C', strike: 200, underlying: 'AAPL',
    }, brokerCredential, NOW)
    const resolved = await resolveEquityOptionTuples({}, [{
      expiry: '2026-09-18', optionType: 'C', strike: 200, underlying: 'AAPL',
    }], brokerCredential, { requireStreamerSymbol: true })
    const firstQuote = await readInstrumentQuotes({}, {
      contracts: [{ expiry: '2026-09-18', optionType: 'C', strike: 200, underlying: 'AAPL' }],
    }, brokerCredential, NOW)
    const secondQuote = await readInstrumentQuotes({}, {
      contracts: [{ expiry: '2026-09-18', optionType: 'C', strike: 200, underlying: 'AAPL' }],
    }, brokerCredential, NOW)

    // Only one `/option-chains/AAPL` read across all five calls.
    const chainCalls = mocks.tastyRequest.mock.calls.filter(([, path]) => path === '/option-chains/AAPL')
    expect(chainCalls).toHaveLength(1)
    expect(resolved[0]?.streamerSymbol).toBe('.AAPL260918C200')

    // Every OI/volume and quote read still hit `/market-data/by-type` live and saw fresh numbers.
    expect(marketDataCalls).toBe(4)
    if (firstFind.mode !== 'contracts' || secondFind.mode !== 'contracts') throw new Error('Expected contracts mode')
    expect(firstFind.contracts[0]).toMatchObject({ openInterest: 1_000, volume: 50 })
    expect(secondFind.contracts[0]).toMatchObject({ openInterest: 2_000, volume: 100 })
    expect(firstQuote.quotes[0]).toMatchObject({ bid: 6.0, ask: 6.2 })
    expect(secondQuote.quotes[0]).toMatchObject({ bid: 7.0, ask: 7.2 })
  })

  it('isolates cached chains per presented credential and API base', async () => {
    const alice = { accessToken: 'alice-access-token', broker: 'tastytrade' as const }
    const bob = { accessToken: 'bob-access-token', broker: 'tastytrade' as const }
    mocks.tastyRequest.mockImplementation(async (_env, path: string, _init, cred) => {
      if (path !== '/option-chains/SPY') throw new Error(`Unexpected path: ${path}`)
      const expiry = cred?.accessToken === alice.accessToken ? '2026-09-18' : '2026-10-16'
      return { data: { items: [optionRow('SPY', { 'expiration-date': expiry })] } }
    })

    const aliceFirst = await findOptionContracts({}, { underlying: 'SPY' }, alice, NOW)
    const aliceSecond = await findOptionContracts({}, { underlying: 'SPY' }, alice, NOW)
    const bobFirst = await findOptionContracts({}, { underlying: 'SPY' }, bob, NOW)
    const aliceSandbox = await findOptionContracts(
      { TASTYTRADE_API_BASE: 'https://api.cert.tastyworks.com' },
      { underlying: 'SPY' },
      alice,
      NOW,
    )

    expect(mocks.tastyRequest).toHaveBeenCalledTimes(3)
    if (aliceFirst.mode !== 'expirations' || aliceSecond.mode !== 'expirations'
      || bobFirst.mode !== 'expirations' || aliceSandbox.mode !== 'expirations') {
      throw new Error('Expected expirations mode')
    }
    expect(aliceFirst.expirationDates).toEqual(['2026-09-18'])
    expect(aliceSecond.expirationDates).toEqual(['2026-09-18'])
    expect(bobFirst.expirationDates).toEqual(['2026-10-16'])
  })

  it('expires entries after the isolate TTL and refetches fresh contract listings', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    let fetchCount = 0
    mocks.tastyRequest.mockImplementation(async () => {
      fetchCount += 1
      const expiry = fetchCount === 1 ? '2026-09-18' : '2026-10-16'
      return { data: { items: [optionRow('QQQ', { 'expiration-date': expiry })] } }
    })

    const initial = await findOptionContracts({}, { underlying: 'QQQ' }, brokerCredential, NOW)
    vi.advanceTimersByTime(OPTION_CHAIN_CACHE_TTL_MS - 1_000)
    const cached = await findOptionContracts({}, { underlying: 'QQQ' }, brokerCredential, NOW)
    vi.advanceTimersByTime(1_001)
    const refreshed = await findOptionContracts({}, { underlying: 'QQQ' }, brokerCredential, NOW)

    expect(fetchCount).toBe(2)
    if (initial.mode !== 'expirations' || cached.mode !== 'expirations' || refreshed.mode !== 'expirations') {
      throw new Error('Expected expirations mode')
    }
    expect(initial.expirationDates).toEqual(['2026-09-18'])
    expect(cached.expirationDates).toEqual(['2026-09-18'])
    expect(refreshed.expirationDates).toEqual(['2026-10-16'])
  })

  it('coalesces concurrent cold fetches and bounds cache size with LRU eviction', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    let spyCalls = 0
    mocks.tastyRequest.mockImplementation(async (_env, path: string) => {
      const symbol = path.replace('/option-chains/', '')
      if (symbol === 'SPY') {
        spyCalls += 1
        await firstGate
      }
      return { data: { items: [optionRow(symbol)] } }
    })

    const concurrent = Promise.all([
      findOptionContracts({}, { underlying: 'SPY' }, brokerCredential, NOW),
      resolveEquityOptionTuples({}, [{
        expiry: '2026-09-18', optionType: 'C', strike: 200, underlying: 'SPY',
      }], brokerCredential),
    ])
    releaseFirst()
    await concurrent
    expect(spyCalls).toBe(1)

    // Fill cache past its bound; SPY was touched first, so filling MAX entries with others evicts SPY.
    const fillerSymbols = Array.from({ length: MAX_OPTION_CHAIN_CACHE_ENTRIES }, (_, index) => symbolAt(index))
    for (const symbol of fillerSymbols) {
      await findOptionContracts({}, { underlying: symbol }, brokerCredential, NOW)
    }
    // Re-touching the last filler hits cache, while SPY was evicted and must refetch.
    const callsBeforeRetouch = mocks.tastyRequest.mock.calls.length
    await findOptionContracts({}, { underlying: fillerSymbols.at(-1)! }, brokerCredential, NOW)
    expect(mocks.tastyRequest).toHaveBeenCalledTimes(callsBeforeRetouch)

    await findOptionContracts({}, { underlying: 'SPY' }, brokerCredential, NOW)
    expect(spyCalls).toBe(2)
  })

  it('bypasses cache for live execution checks and never caches malformed or failing fetches', async () => {
    let calls = 0
    mocks.tastyRequest.mockImplementation(async () => {
      calls += 1
      if (calls === 1) return { data: { items: [{ active: true, 'instrument-type': 'Equity Option', 'option-chain-type': 'Standard', 'underlying-symbol': 'NVDA' }] } }
      return { data: { items: [optionRow('NVDA')] } }
    })

    // First call returns a malformed row and must not poison the cache.
    await expect(findOptionContracts({}, { underlying: 'NVDA' }, brokerCredential, NOW)).rejects.toThrow('invalid response')
    await expect(findOptionContracts({}, { underlying: 'NVDA' }, brokerCredential, NOW)).resolves.toMatchObject({
      expirationDates: ['2026-09-18'],
      mode: 'expirations',
    })
    expect(calls).toBe(2)

    // Execution resolution with `bypassCache: true` always fetches live from the broker.
    await resolveEquityOptionTuples({}, [{
      expiry: '2026-09-18', optionType: 'C', strike: 200, underlying: 'NVDA',
    }], brokerCredential, { bypassCache: true, opening: true })
    expect(calls).toBe(3)
  })
})
