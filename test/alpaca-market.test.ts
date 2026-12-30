import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { type JsonValue } from '../src/domain/json-payload'
import { type BrokerCredential } from '../src/server/broker-credential'
import { findOptionContracts, readInstrumentQuotes } from '../src/server/brokerage-read-tools'
import { type AppEnv } from '../src/server/env'
import { createLiveMarketTool } from '../src/server/mcp-tools'
import { resolveEquityOptionTuples } from '../src/server/option-contract'
import { readExactOptionGreeks } from '../src/server/option-greeks-tool'
import { assertOrderMarketSafe } from '../src/server/order-market'
import { resetBrokerApi, setBrokerApi } from '../src/server/tastytrade'

const alpacaCredential: BrokerCredential = { accessToken: 'alpaca-oauth-token', broker: 'alpaca' }

function makeEnv(): AppEnv {
  return {
    ALPACA_API_BASE: 'https://paper-api.alpaca.markets',
    ALPACA_DATA_API_BASE: 'https://data.alpaca.markets',
    BROKER_GATE: {
      getByName: () => ({
        acquire: async () => undefined,
        acquireMutation: async () => 'lease-1',
        releaseMutation: async () => undefined,
        renewMutation: async () => true,
      }),
    },
  }
}

function jsonResponse(body: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
    status,
  })
}

// SAFETY: this proxy throws on every property access to prove Alpaca paths never call tastytrade.
const forbiddenTastytrade = new Proxy({} as Parameters<typeof setBrokerApi>[0], {
  get(_target, property) {
    return () => {
      throw new Error(`Alpaca market path must never touch tastytrade (${String(property)})`)
    }
  },
})

describe('Alpaca market reads, chain resolution, and order market guards', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    resetBrokerApi()
  })

  it('validates equity order market guard against Alpaca assets and latest stock quote without touching tastytrade', async () => {
    setBrokerApi(forbiddenTastytrade)
    const now = new Date('2026-12-30T15:00:00.000Z')
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.origin === 'https://paper-api.alpaca.markets' && url.pathname === '/v2/assets/BRK.B') {
        return jsonResponse({ status: 'active', symbol: 'BRK.B', tradable: true })
      }
      if (url.origin === 'https://data.alpaca.markets' && url.pathname === '/v2/stocks/quotes/latest') {
        return jsonResponse({
          quotes: {
            'BRK.B': { ap: 451.2, as: 2, bp: 451.0, bs: 3, t: '2026-12-30T14:59:30.000Z' },
          },
        })
      }
      return jsonResponse({ message: 'unexpected' }, 404)
    })
    vi.stubGlobal('fetch', fetchMock)

    const market = await assertOrderMarketSafe(
      makeEnv(),
      { action: 'Buy to Open', kind: 'place_equity_order', limitPrice: 451.1, priceEffect: 'Debit', quantity: 1, symbol: 'BRK/B' },
      [],
      alpacaCredential,
      now,
    )
    expect(market).toEqual({
      ask: 451.2,
      bid: 451.0,
      observedAt: '2026-12-30T14:59:30.000Z',
      tickSize: 0.01,
    })

    await expect(assertOrderMarketSafe(
      makeEnv(),
      { action: 'Buy to Open', kind: 'place_equity_order', limitPrice: 451.5, priceEffect: 'Debit', quantity: 1, symbol: 'BRK/B' },
      [],
      alpacaCredential,
      now,
    )).rejects.toThrow(/limit-outside-quote/)

    await expect(assertOrderMarketSafe(
      makeEnv(),
      { action: 'Buy to Open', kind: 'place_equity_order', limitPrice: 451.105, priceEffect: 'Debit', quantity: 1, symbol: 'BRK/B' },
      [],
      alpacaCredential,
      now,
    )).rejects.toThrow(/limit-off-tick/)
  })

  it('resolves option tuples and guards single-leg and vertical spread orders through Alpaca', async () => {
    setBrokerApi(forbiddenTastytrade)
    const now = new Date('2026-12-30T15:00:00.000Z')
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.pathname === '/v2/options/contracts') {
        const strike = url.searchParams.get('strike_price_gte')
        if (strike === '150') {
          return jsonResponse({
            option_contracts: [{
              expiration_date: '2027-01-15',
              open_interest: '1420',
              ppind: true,
              size: '100',
              status: 'active',
              strike_price: '150',
              symbol: 'NVDA270115C00150000',
              tradable: true,
              type: 'call',
              underlying_symbol: 'NVDA',
            }],
          })
        }
        if (strike === '170') {
          return jsonResponse({
            option_contracts: [{
              expiration_date: '2027-01-15',
              open_interest: '980',
              ppind: true,
              size: '100',
              status: 'active',
              strike_price: '170',
              symbol: 'NVDA270115C00170000',
              tradable: true,
              type: 'call',
              underlying_symbol: 'NVDA',
            }],
          })
        }
      }
      if (url.pathname === '/v1beta1/options/quotes/latest') {
        return jsonResponse({
          quotes: {
            NVDA270115C00150000: { ap: 12.2, as: 10, bp: 12.0, bs: 10, t: '2026-12-30T14:59:45.000Z' },
            NVDA270115C00170000: { ap: 6.1, as: 10, bp: 5.9, bs: 10, t: '2026-12-30T14:59:50.000Z' },
          },
        })
      }
      return jsonResponse({ message: 'unexpected' }, 404)
    })
    vi.stubGlobal('fetch', fetchMock)

    const resolved = await resolveEquityOptionTuples(
      makeEnv(),
      [
        { expiry: '2027-01-15', optionType: 'C', strike: 150, underlying: 'NVDA' },
        { expiry: '2027-01-15', optionType: 'C', strike: 170, underlying: 'NVDA' },
      ],
      alpacaCredential,
      { opening: true },
    )
    expect(resolved[0]!.symbol).toBe('NVDA  270115C00150000')
    expect(resolved[0]!.pennyPilot).toBe(true)

    const singleMarket = await assertOrderMarketSafe(
      makeEnv(),
      {
        action: 'Buy to Open',
        expiry: '2027-01-15',
        kind: 'place_option_order',
        limitPrice: 12.1,
        optionType: 'C',
        priceEffect: 'Debit',
        quantity: 1,
        strike: 150,
        underlying: 'NVDA',
      },
      [resolved[0]!],
      alpacaCredential,
      now,
    )
    expect(singleMarket.tickSize).toBe(0.05)

    // Above $3 on a non-SPY penny-pilot option, $12.11 is off the $0.05 OPRA tick grid.
    await expect(assertOrderMarketSafe(
      makeEnv(),
      {
        action: 'Buy to Open',
        expiry: '2027-01-15',
        kind: 'place_option_order',
        limitPrice: 12.11,
        optionType: 'C',
        priceEffect: 'Debit',
        quantity: 1,
        strike: 150,
        underlying: 'NVDA',
      },
      [resolved[0]!],
      alpacaCredential,
      now,
    )).rejects.toThrow(/limit-off-tick/)

    // Vertical debit spread: bid = 12.0 - 6.1 = 5.90, ask = 12.2 - 5.9 = 6.30, $0.01 spread grid.
    const spreadMarket = await assertOrderMarketSafe(
      makeEnv(),
      {
        expiry: '2027-01-15',
        kind: 'place_vertical_spread_order',
        limitPrice: 6.12,
        longStrike: 150,
        optionType: 'C',
        priceEffect: 'Debit',
        quantity: 1,
        shortStrike: 170,
        underlying: 'NVDA',
      },
      resolved,
      alpacaCredential,
      now,
    )
    expect(spreadMarket).toEqual({
      ask: 6.3,
      bid: 5.9,
      observedAt: '2026-12-30T14:59:45.000Z',
      tickSize: 0.01,
    })
  })

  it('serves live quotes, option chains, Greeks, and default read_market calls from an Alpaca login', async () => {
    setBrokerApi(forbiddenTastytrade)
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.pathname === '/v2/stocks/quotes/latest') {
        return jsonResponse({
          quotes: {
            NVDA: { ap: 140.5, as: 5, bp: 140.4, bs: 8, t: '2026-12-30T14:59:00.000Z' },
          },
        })
      }
      if (url.pathname === '/v2/options/contracts') {
        return jsonResponse({
          option_contracts: [{
            expiration_date: '2027-01-15',
            open_interest: '2500',
            ppind: true,
            size: '100',
            status: 'active',
            strike_price: '150',
            symbol: 'NVDA270115C00150000',
            tradable: true,
            type: 'call',
            underlying_symbol: 'NVDA',
          }],
        })
      }
      if (url.pathname === '/v1beta1/options/quotes/latest') {
        return jsonResponse({
          quotes: {
            NVDA270115C00150000: { ap: 12.2, as: 4, bp: 12.0, bs: 6, t: '2026-12-30T14:59:10.000Z' },
          },
        })
      }
      if (url.pathname === '/v1beta1/options/snapshots') {
        return jsonResponse({
          snapshots: {
            NVDA270115C00150000: {
              greeks: { delta: 0.55, gamma: 0.02, rho: 0.12, theta: -0.04, vega: 0.25 },
              impliedVolatility: 0.48,
              latestQuote: { ap: 12.2, bp: 12.0, t: '2026-12-30T14:59:15.000Z' },
            },
          },
        })
      }
      return jsonResponse({ message: 'unexpected' }, 404)
    })
    vi.stubGlobal('fetch', fetchMock)

    const env = makeEnv()
    const quotes = await readInstrumentQuotes(
      env,
      {
        contracts: [{ expiry: '2027-01-15', optionType: 'C', strike: 150, underlying: 'NVDA' }],
        symbols: ['NVDA'],
      },
      alpacaCredential,
    )
    expect(quotes.source).toBe('alpaca-market-data')
    expect(quotes.quotes).toHaveLength(2)
    expect(quotes.quotes[0]).toMatchObject({ ask: 140.5, bid: 140.4, mid: 140.45, symbol: 'NVDA' })
    expect(quotes.quotes[1]).toMatchObject({ ask: 12.2, bid: 12.0, mid: 12.1, symbol: 'NVDA  270115C00150000' })

    const chain = await findOptionContracts(env, { expiry: '2027-01-15', underlying: 'NVDA' }, alpacaCredential)
    expect(chain.source).toBe('alpaca')
    expect(chain.mode).toBe('contracts')
    if (chain.mode === 'contracts') {
      expect(chain.contracts[0]).toMatchObject({ expirationDate: '2027-01-15', openInterest: 2500, strikePrice: 150 })
    }

    const greeks = await readExactOptionGreeks(
      env,
      { contracts: [{ expiry: '2027-01-15', optionType: 'C', strike: 150, underlying: 'NVDA' }] },
      alpacaCredential,
    )
    expect(greeks.source).toBe('alpaca-options-snapshot')
    expect(greeks.contracts[0]).toMatchObject({ delta: 0.55, impliedVolatility: 0.48, optionPrice: 12.1 })

    const tool = createLiveMarketTool(env, new Map([['alpaca', alpacaCredential]]))
    const defaultResult = await tool.execute({ symbols: ['NVDA'] })
    const parsed = z.object({ quotes: z.array(z.unknown()), source: z.string() })
      .parse(JSON.parse(defaultResult.content[0]!.text))
    expect(parsed.source).toBe('alpaca-market-data')
    expect(parsed.quotes).toHaveLength(1)

    await expect(tool.execute({ include: ['metrics'], symbols: ['NVDA'] })).rejects.toThrow(/tastytrade login/)
  })
})
