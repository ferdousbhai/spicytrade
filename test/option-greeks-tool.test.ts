import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { type AppEnv } from '../src/server/env'
import { MAX_OPTION_GREEKS_CONTRACTS, memberFeedInstance } from '../src/server/market-feed-contracts'
import {
  createExactOptionGreeksReadTool,
  ExactOptionGreeksReadParameters,
  readExactOptionGreeks,
} from '../src/server/option-greeks-tool'
import { resetBrokerApi, setBrokerApi } from '../src/server/tastytrade'
import { toolInputSchema } from '../src/server/tool-input-schema'
import { brokerCredential, stubBroker } from './broker-stub'

const mocks = stubBroker()
const quoteToken = { token: 'member-quote-token', url: 'wss://dxlink.example' }

beforeEach(() => setBrokerApi(mocks))
afterEach(() => resetBrokerApi())

const contracts = [
  { expiry: '2026-08-14', optionType: 'C' as const, strike: 250, underlying: 'NVDA' },
  { expiry: '2026-08-14', optionType: 'P' as const, strike: 250, underlying: 'NVDA' },
]

function option(optionType: 'C' | 'P') {
  return {
    active: true,
    'expiration-date': '2026-08-14',
    'instrument-type': 'Equity Option',
    'option-chain-type': 'Standard',
    'option-type': optionType,
    'root-symbol': 'NVDAW',
    'shares-per-contract': 100,
    'streamer-symbol': `.NVDA260814${optionType}250`,
    'strike-price': '250',
    symbol: `NVDA  260814${optionType}00250000`,
    'underlying-symbol': 'NVDA',
  }
}

function observation(streamerSymbol: string, delta: number) {
  return {
    delta,
    eventAt: '2026-08-13T14:00:00.000Z',
    gamma: 0.03,
    impliedVolatility: 0.42,
    impliedVolatilityUnit: 'decimal_ratio' as const,
    optionPrice: 3.2,
    receivedAt: '2026-08-13T14:00:00.100Z',
    rho: 0.02,
    source: 'tastytrade-dxlink' as const,
    streamerSymbol,
    theta: -0.04,
    vega: 0.12,
  }
}

function environment(greeks: ReturnType<typeof observation>[]) {
  const readOptionGreeks = vi.fn().mockResolvedValue({
    asOf: '2026-08-13T14:00:00.100Z',
    greeks,
    impliedVolatilityUnit: 'decimal_ratio',
    source: 'tastytrade-dxlink',
  })
  const getByName = vi.fn((_name: string) => ({ fetch: vi.fn(), readDailyCandles: vi.fn(), readOptionGreeks }))
  const env: AppEnv = { MARKET_FEED: { getByName } }
  return { env, getByName, readOptionGreeks }
}

describe('exact option Greeks tool', () => {
  it('rejects impossible calendar dates before broker resolution', async () => {
    await expect(readExactOptionGreeks({}, { contracts: [{
      expiry: '2026-02-30', optionType: 'C', strike: 200, underlying: 'NVDA',
    }] }, brokerCredential)).rejects.toThrow('Option expiry is invalid')
    expect(mocks.tastyRequest).not.toHaveBeenCalled()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.loadQuoteToken.mockResolvedValue(quoteToken)
    mocks.tastyRequest.mockResolvedValue({ data: { items: [option('C'), option('P')] } })
  })

  it('resolves human tuples once per underlying and reads exact streamer symbols on the caller\'s own quote token', async () => {
    const { env, getByName, readOptionGreeks } = environment([
      observation('.NVDA260814C250', 0.5),
      observation('.NVDA260814P250', -0.5),
    ])
    const result = await readExactOptionGreeks(env, { contracts }, brokerCredential)
    expect(mocks.tastyRequest).toHaveBeenCalledTimes(1)
    expect(mocks.tastyRequest).toHaveBeenCalledWith(env, '/option-chains/NVDA', {}, brokerCredential)
    expect(mocks.loadQuoteToken).toHaveBeenCalledWith(env, brokerCredential)
    // Its own relay, named by a digest: never the shared one, and never by the token itself.
    expect(getByName).toHaveBeenCalledWith(await memberFeedInstance(quoteToken.token))
    expect(String(getByName.mock.calls[0])).not.toContain(quoteToken.token)
    expect(readOptionGreeks).toHaveBeenCalledWith(['.NVDA260814C250', '.NVDA260814P250'], quoteToken)
    expect(result.contracts).toMatchObject([
      { ...contracts[0], delta: 0.5, sharesPerContract: 100, streamerSymbol: '.NVDA260814C250' },
      { ...contracts[1], delta: -0.5, sharesPerContract: 100, streamerSymbol: '.NVDA260814P250' },
    ])
    expect(result).toMatchObject({
      impliedVolatilityUnit: 'decimal_ratio',
      source: 'tastytrade-dxlink',
    })
  })

  it('does not expose or accept raw streamer-symbol inputs', async () => {
    expect(JSON.stringify(toolInputSchema(ExactOptionGreeksReadParameters))).not.toContain('streamer')
    const { env } = environment([observation('.NVDA260814C250', 0.5)])
    const smuggledStreamerSymbol = { ...contracts[0], streamerSymbol: '.ATTACKER' }
    await expect(readExactOptionGreeks(env, { contracts: [smuggledStreamerSymbol] }, brokerCredential)).rejects.toThrow()
    expect(createExactOptionGreeksReadTool(env, brokerCredential).name).toBe('read_option_greeks')
  })

  it('reads past ten contracts in one DO call and chunks past MAX_OPTION_GREEKS_CONTRACTS', async () => {
    const total = MAX_OPTION_GREEKS_CONTRACTS + 1
    const strikes = Array.from({ length: total }, (_, index) => 100 + index)
    mocks.tastyRequest.mockResolvedValue({
      data: {
        items: strikes.map((strike) => ({
          active: true,
          'expiration-date': '2026-08-14',
          'instrument-type': 'Equity Option',
          'option-chain-type': 'Standard',
          'option-type': 'C',
          'root-symbol': 'NVDAW',
          'shares-per-contract': 100,
          'streamer-symbol': `.NVDA260814C${strike}`,
          'strike-price': String(strike),
          symbol: `NVDA  260814C00${String(strike).padStart(3, '0')}000`,
          'underlying-symbol': 'NVDA',
        })),
      },
    })
    const readOptionGreeks = vi.fn(async (streamerSymbols: readonly string[]) => ({
      asOf: '2026-08-13T14:00:00.100Z',
      greeks: streamerSymbols.map((symbol) => observation(symbol, 0.5)),
      impliedVolatilityUnit: 'decimal_ratio' as const,
      source: 'tastytrade-dxlink' as const,
    }))
    const env: AppEnv = {
      MARKET_FEED: { getByName: vi.fn(() => ({ fetch: vi.fn(), readDailyCandles: vi.fn(), readOptionGreeks })) },
    }
    const tuples = strikes.map((strike) => ({
      expiry: '2026-08-14', optionType: 'C' as const, strike, underlying: 'NVDA',
    }))

    // Twenty strikes fit in one DO RPC call.
    const twenty = await readExactOptionGreeks(env, { contracts: tuples.slice(0, 20) }, brokerCredential)
    expect(readOptionGreeks).toHaveBeenCalledTimes(1)
    expect(twenty.contracts).toHaveLength(20)

    // Past the DO RPC bound chunks cleanly across batches while preserving order.
    readOptionGreeks.mockClear()
    const chunkedResult = await readExactOptionGreeks(env, { contracts: tuples }, brokerCredential)
    expect(readOptionGreeks).toHaveBeenCalledTimes(2)
    expect(readOptionGreeks.mock.calls[0]?.[0]).toHaveLength(MAX_OPTION_GREEKS_CONTRACTS)
    expect(readOptionGreeks.mock.calls[1]?.[0]).toHaveLength(1)
    expect(chunkedResult.contracts.map((contract) => contract.strike)).toEqual(strikes)
  })

  it('fails closed on incomplete or mismatched DO observations', async () => {
    const { env } = environment([observation('.NVDA260814C250', 0.5)])
    await expect(readExactOptionGreeks(env, { contracts }, brokerCredential)).rejects.toThrow('incomplete or mismatched')
  })
})
