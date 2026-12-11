import { afterEach, describe, expect, it, vi } from 'vitest'

import { previewBrokerageOrder } from '../src/server/order-placement'
import { type AppEnv } from '../src/server/env'
import { resetBrokerApi, setBrokerApi } from '../src/server/tastytrade'
import { resetTradeGuards, setTradeGuards } from '../src/server/trade-guards'
import { BrokerCredentialMissingError } from '../src/server/broker-credential'
import { PortfolioRiskError } from '../src/server/portfolio-risk'
import { stubBroker } from './broker-stub'

const CREDENTIAL = { accessToken: 'member-token', broker: 'tastytrade' as const }
const ORDER_MARKET = { ask: 4.25, bid: 4.15, observedAt: '2026-10-01T15:00:00.000Z', tickSize: 0.01 }

afterEach(() => {
  resetBrokerApi()
  resetTradeGuards()
  vi.restoreAllMocks()
})

describe('previewBrokerageOrder', () => {
  it('runs guards and broker dry-run without submitting a live order or mutating D1', async () => {
    const brokerage = stubBroker()
    brokerage.tastyRequest.mockImplementation(async (_env: AppEnv, path: string, init?: { method?: string }) => {
      if (path === '/option-chains/NVDA') {
        return {
          data: {
            items: [{
              active: true,
              'expiration-date': '2026-10-16',
              'instrument-type': 'Equity Option',
              'is-closing-only': false,
              'option-chain-type': 'Standard',
              'option-type': 'C',
              'shares-per-contract': 100,
              'strike-price': '130.0',
              symbol: 'NVDA  261016C00130000',
              'underlying-symbol': 'NVDA',
            }],
          },
        }
      }
      if (path === '/accounts/ACC123/orders/dry-run' && init?.method === 'POST') {
        return {
          data: {
            'buying-power-effect': {
              'change-in-buying-power': '-420.00',
              'change-in-buying-power-effect': 'Debit',
            },
            order: {
              legs: [{
                action: 'Buy to Open',
                'instrument-type': 'Equity Option',
                quantity: 1,
                symbol: 'NVDA  261016C00130000',
              }],
              'order-type': 'Limit',
              price: '4.20',
              'price-effect': 'Debit',
              status: 'Received',
              'time-in-force': 'Day',
            },
          },
        }
      }
      throw new Error(`Unexpected broker call: ${init?.method ?? 'GET'} ${path}`)
    })
    brokerage.resolveAccountNumber.mockResolvedValue('ACC123')
    setBrokerApi(brokerage)
    const assertPortfolioActionAllowed = vi.fn(async () => undefined)
    const assertOrderMarketSafe = vi.fn(async () => ORDER_MARKET)
    setTradeGuards({ assertOrderMarketSafe, assertPortfolioActionAllowed })

    const receipt = await previewBrokerageOrder({}, {
      action: 'Buy to Open',
      expiry: '2026-10-16',
      kind: 'place_option_order',
      limitPrice: 4.2,
      optionType: 'C',
      priceEffect: 'Debit',
      quantity: 1,
      strike: 130,
      underlying: 'NVDA',
    }, CREDENTIAL)

    expect(receipt).toEqual({
      admissible: true,
      buyingPowerChange: '-420.00',
      buyingPowerEffect: 'Debit',
      detail: 'Dry-run passed; no order was submitted.',
      dryRun: true,
      legs: [{
        action: 'Buy to Open',
        instrumentType: 'Equity Option',
        quantity: 1,
        symbol: 'NVDA  261016C00130000',
      }],
      limitPrice: 4.2,
      orderSubmitted: false,
      priceEffect: 'Debit',
    })
    expect(assertPortfolioActionAllowed).toHaveBeenCalledOnce()
    expect(assertOrderMarketSafe).toHaveBeenCalledOnce()
    expect(brokerage.tastyRequest.mock.calls.some(([, path]) => path === '/accounts/ACC123/orders')).toBe(false)
  })

  it('refuses when no broker credential is presented or a portfolio guard rejects the trade', async () => {
    await expect(previewBrokerageOrder({}, {
      action: 'Buy to Open',
      kind: 'place_equity_order',
      limitPrice: 100,
      priceEffect: 'Debit',
      quantity: 1,
      symbol: 'NVDA',
    }, undefined)).rejects.toBeInstanceOf(BrokerCredentialMissingError)

    const brokerage = stubBroker()
    brokerage.tastyRequest.mockResolvedValue({ data: { items: [] } })
    brokerage.resolveAccountNumber.mockResolvedValue('ACC123')
    setBrokerApi(brokerage)
    setTradeGuards({
      assertOrderMarketSafe: vi.fn(async () => ORDER_MARKET),
      assertPortfolioActionAllowed: vi.fn(async () => {
        throw new PortfolioRiskError('Only defined-risk debit opens are allowed.')
      }),
    })

    await expect(previewBrokerageOrder({}, {
      action: 'Buy to Open',
      kind: 'place_equity_order',
      limitPrice: 100,
      priceEffect: 'Debit',
      quantity: 1,
      symbol: 'NVDA',
    }, CREDENTIAL)).rejects.toBeInstanceOf(PortfolioRiskError)
  })
})
