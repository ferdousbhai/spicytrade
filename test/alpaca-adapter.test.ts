import { afterEach, describe, expect, it, vi } from 'vitest'

import { type JsonObject, type JsonValue } from '../src/domain/json-payload'
import {
  ALPACA_BROKER_ID,
  ALPACA_LIVE_API_BASE,
  ALPACA_PAPER_API_BASE,
  AlpacaApiAmbiguousError,
  AlpacaApiError,
  AlpacaOAuthError,
  alpacaApiBase,
  alpacaRequest,
  buildAlpacaAuthorizeUrl,
  exchangeAlpacaAuthorizationCode,
  withAlpacaMutationLease,
} from '../src/server/alpaca-oauth'
import { type AppEnv } from '../src/server/env'
import { type BrokerCredential, BrokerCredentialMissingError } from '../src/server/broker-credential'
import { listBrokerageAccounts, readAccountHistory, readAccountSnapshot } from '../src/server/brokerage-read-tools'
import { reconcileUnknownBrokerageAction } from '../src/server/brokerage-reconciliation'
import {
  BrokerageSubmissionUnknownError,
  BrokerCancellationAmbiguousError,
  BrokerOrderProviderRefusalError,
  BrokerOrderRejectedError,
  BrokerSnapshotError,
  resetBrokerAdapters,
  setBrokerAdapters,
} from '../src/server/brokers'
import { alpacaAdapter } from '../src/server/brokers/alpaca'
import {
  alpacaAccountListingFromPayload,
  alpacaBalancesFromPayload,
  alpacaOrderRecord,
  alpacaPositionsFromPayload,
  alpacaWorkingOrdersFromPayload,
  buildAlpacaOrderBody,
  buildAlpacaReplaceBody,
  isAlpacaOrderId,
  normalizeEquitySymbolForAlpaca,
  normalizeEquitySymbolForDomain,
  normalizeOccSymbolForAlpaca,
  normalizeOccSymbolForDomain,
  parseOccOptionSymbol,
  validateAlpacaPlacedOrder,
  validateAlpacaReplacedOrder,
} from '../src/server/brokers/alpaca-payload'
import { resetInternalWatchlistWriter, setInternalWatchlistWriter } from '../src/server/internal-watchlist'
import { assertReplaceableOrder } from '../src/server/order-intent'
import { buildOrderPayload } from '../src/server/order-payload'
import { cancelBrokerageOrder, placeBrokerageOrder, previewBrokerageOrder } from '../src/server/order-placement'
import { resetTradeGuards, setTradeGuards } from '../src/server/trade-guards'
import { accountKey, brokerCredential as tastytradeCredential, KEYED, stubBrokerGate } from './broker-stub'
import { migrationStore, type SqliteD1Store } from './sqlite-d1'

const ACCOUNT_ID_1 = '904837e3-3b76-47ec-b432-046db621571b'
const ACCOUNT_ID_2 = '31f7c4a0-1b2c-4d3e-8f90-123456789abc'
const ORDER_ID_1 = '61e69015-8549-4bfd-b9c3-01e75843f47d'
const ORDER_ID_2 = 'a1b2c3d4-e5f6-4789-abcd-ef0123456789'
const ORDER_ID_3 = 'c9d8e7f6-5432-4109-8765-4321fedcba98'

const alpacaCredential: BrokerCredential = {
  accessToken: 'alpaca-oauth-bearer-token-secret',
  broker: ALPACA_BROKER_ID,
}

const accountRef = { accountNumber: ACCOUNT_ID_1, broker: ALPACA_BROKER_ID }

function alpacaAccountRow(overrides: JsonObject = {}): JsonObject {
  return {
    account_blocked: false,
    account_number: 'PA3A91827364',
    buying_power: '128000.00',
    cash: '65000.00',
    cash_withdrawable: '65000.00',
    currency: 'USD',
    daytrading_buying_power: '256000.00',
    equity: '100000.00',
    id: ACCOUNT_ID_1,
    last_equity: '99500.00',
    multiplier: '2',
    non_marginable_buying_power: '64000.00',
    options_approved_level: 3,
    options_buying_power: '64000.00',
    options_trading_level: 3,
    portfolio_value: '100000.00',
    status: 'ACTIVE',
    trade_suspended_by_user: false,
    trading_blocked: false,
    ...overrides,
  }
}

function alpacaEquityOrderRow(overrides: JsonObject = {}): JsonObject {
  return {
    asset_class: 'us_equity',
    canceled_at: null,
    created_at: '2026-09-03T14:30:00Z',
    expired_at: null,
    failed_at: null,
    filled_at: null,
    filled_qty: '0',
    id: ORDER_ID_1,
    limit_price: '700.00',
    order_class: 'simple',
    order_type: 'limit',
    position_intent: 'buy_to_open',
    qty: '2',
    replaced_at: null,
    replaced_by: null,
    replaces: null,
    side: 'buy',
    status: 'new',
    submitted_at: '2026-09-03T14:30:00Z',
    symbol: 'SPY',
    time_in_force: 'day',
    type: 'limit',
    updated_at: '2026-09-03T14:30:01Z',
    ...overrides,
  }
}

function alpacaMlegOrderRow(overrides: JsonObject = {}): JsonObject {
  return {
    asset_class: null,
    canceled_at: null,
    created_at: '2026-09-03T14:30:00Z',
    expired_at: null,
    failed_at: null,
    filled_at: null,
    filled_qty: '0',
    id: ORDER_ID_1,
    legs: [
      {
        asset_class: 'us_option',
        filled_qty: '0',
        id: '11111111-1111-4111-8111-111111111111',
        position_intent: 'buy_to_open',
        qty: '2',
        ratio_qty: '1',
        side: 'buy',
        status: 'new',
        symbol: 'AAPL260918C00200000',
      },
      {
        asset_class: 'us_option',
        filled_qty: '0',
        id: '22222222-2222-4222-8222-222222222222',
        position_intent: 'sell_to_open',
        qty: '2',
        ratio_qty: '1',
        side: 'sell',
        status: 'new',
        symbol: 'AAPL260918C00210000',
      },
    ],
    limit_price: '3.50',
    order_class: 'mleg',
    order_type: 'limit',
    position_intent: null,
    qty: '2',
    replaced_at: null,
    replaced_by: null,
    replaces: null,
    side: null,
    status: 'new',
    submitted_at: '2026-09-03T14:30:00Z',
    symbol: null,
    time_in_force: 'day',
    type: 'limit',
    updated_at: '2026-09-03T14:30:01Z',
    ...overrides,
  }
}

function jsonResponse(body: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
    status,
  })
}

function envWithGate(overrides: Partial<AppEnv> = {}) {
  const { gate, namespace } = stubBrokerGate()
  const env: AppEnv = {
    ...KEYED,
    BROKER_GATE: namespace,
    ...overrides,
  }
  return { env, gate, namespace }
}

type MockFetchHandler = (url: URL, init: RequestInit | undefined) => Promise<Response> | Response

function mockFetch(handler: MockFetchHandler) {
  const spy = vi.spyOn(globalThis, 'fetch')
  spy.mockClear()
  return spy.mockImplementation(async (input, init) => {
    const rawUrl = input instanceof Request ? input.url : String(input)
    return handler(new URL(rawUrl), init)
  })
}

let store: SqliteD1Store | undefined

afterEach(() => {
  vi.restoreAllMocks()
  resetBrokerAdapters()
  resetInternalWatchlistWriter()
  resetTradeGuards()
  store?.close()
  store = undefined
})

describe('alpaca oauth and bearer request client', () => {
  it('defaults to live base URL, supports paper override, and rejects non-HTTPS URLs', () => {
    expect(alpacaApiBase({})).toBe(ALPACA_LIVE_API_BASE)
    expect(alpacaApiBase({ ALPACA_API_BASE: `${ALPACA_PAPER_API_BASE}/` })).toBe(ALPACA_PAPER_API_BASE)
    expect(() => alpacaApiBase({ ALPACA_API_BASE: 'http://paper-api.alpaca.markets' })).toThrow('InvalidBrokerUrl')
    expect(() => alpacaApiBase({ ALPACA_API_BASE: 'https://api.alpaca.markets?foo=1' })).toThrow('InvalidBrokerUrl')
  })

  it('builds OAuth 2.0 authorize URLs with paper/live env and PKCE S256 parameters', () => {
    const url = new URL(buildAlpacaAuthorizeUrl({}, {
      clientId: 'alpaca-client-id',
      codeChallenge: 'a'.repeat(43),
      env: 'paper',
      redirectUri: 'https://spicy.trade/api/brokers/alpaca/callback',
      scope: 'account:write trading',
      state: 'opaque-state',
    }))
    expect(`${url.origin}${url.pathname}`).toBe('https://app.alpaca.markets/oauth/authorize')
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('client_id')).toBe('alpaca-client-id')
    expect(url.searchParams.get('redirect_uri')).toBe('https://spicy.trade/api/brokers/alpaca/callback')
    expect(url.searchParams.get('scope')).toBe('account:write trading')
    expect(url.searchParams.get('state')).toBe('opaque-state')
    expect(url.searchParams.get('env')).toBe('paper')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
  })

  it('statelessly exchanges an authorization code via form-encoded POST and fails closed on errors', async () => {
    const spy = mockFetch((url, init) => {
      expect(url.toString()).toBe('https://api.alpaca.markets/oauth/token')
      expect(init?.method).toBe('POST')
      const headers = new Headers(init?.headers)
      expect(headers.get('Content-Type')).toBe('application/x-www-form-urlencoded')
      const params = new URLSearchParams(String(init?.body ?? ''))
      expect(params.get('grant_type')).toBe('authorization_code')
      expect(params.get('code')).toBe('auth-code-123')
      expect(params.get('client_id')).toBe('cid')
      expect(params.get('client_secret')).toBe('csecret')
      expect(params.get('redirect_uri')).toBe('https://spicy.trade/callback')
      expect(params.get('code_verifier')).toBe('verifier-xyz')
      return jsonResponse({
        access_token: 'fresh-alpaca-token',
        scope: 'account:write trading',
        token_type: 'bearer',
      })
    })

    const grant = await exchangeAlpacaAuthorizationCode({}, {
      clientId: 'cid',
      clientSecret: 'csecret',
      code: 'auth-code-123',
      codeVerifier: 'verifier-xyz',
      redirectUri: 'https://spicy.trade/callback',
    })
    expect(grant).toEqual({
      accessToken: 'fresh-alpaca-token',
      scope: 'account:write trading',
      tokenType: 'bearer',
    })
    expect(spy).toHaveBeenCalledTimes(1)

    mockFetch(() => jsonResponse({ error: 'invalid_grant', secret: 'do-not-echo' }, 400))
    await expect(exchangeAlpacaAuthorizationCode({}, {
      clientId: 'cid',
      clientSecret: 'csecret',
      code: 'bad',
      redirectUri: 'https://spicy.trade/callback',
    })).rejects.toSatisfy((error: AlpacaOAuthError) => (
      error instanceof AlpacaOAuthError
      && error.reason === 'refused'
      && error.status === 400
      && !error.message.includes('do-not-echo')
    ))

    mockFetch(() => { throw new TypeError('network down') })
    await expect(exchangeAlpacaAuthorizationCode({}, {
      clientId: 'cid',
      clientSecret: 'csecret',
      code: 'code',
      redirectUri: 'https://spicy.trade/callback',
    })).rejects.toSatisfy((error: AlpacaOAuthError) => (
      error instanceof AlpacaOAuthError && error.reason === 'unreachable'
    ))

    mockFetch(() => jsonResponse({ access_token: 'tok', token_type: 'mac' }))
    await expect(exchangeAlpacaAuthorizationCode({}, {
      clientId: 'cid',
      clientSecret: 'csecret',
      code: 'code',
      redirectUri: 'https://spicy.trade/callback',
    })).rejects.toSatisfy((error: AlpacaOAuthError) => (
      error instanceof AlpacaOAuthError && error.reason === 'invalid-response'
    ))
  })

  it('serializes bearer requests through BROKER_GATE keyed alpaca:<accountId> and classifies 4xx vs 5xx/network', async () => {
    const { env, gate, namespace } = envWithGate({ ALPACA_API_BASE: ALPACA_PAPER_API_BASE })
    const fetchSpy = mockFetch((url, init) => {
      expect(url.toString()).toBe(`${ALPACA_PAPER_API_BASE}/v2/positions`)
      const headers = new Headers(init?.headers)
      expect(headers.get('Authorization')).toBe(`Bearer ${alpacaCredential.accessToken}`)
      return jsonResponse([])
    })

    await expect(alpacaRequest(env, '/v2/positions', { accountId: ACCOUNT_ID_1 }, alpacaCredential))
      .resolves.toEqual([])
    expect(namespace.getByName).toHaveBeenCalledWith(`alpaca:${ACCOUNT_ID_1}`)
    expect(gate.acquire).toHaveBeenCalledTimes(1)
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    // Missing or wrong-broker credentials fail before touching the coordinator or fetch.
    await expect(alpacaRequest({}, '/v2/account', {}, undefined)).rejects.toThrow(BrokerCredentialMissingError)
    await expect(alpacaRequest(env, '/v2/account', {}, tastytradeCredential)).rejects.toThrow(BrokerCredentialMissingError)
    await expect(alpacaRequest(KEYED, '/v2/account', {}, alpacaCredential)).rejects.toThrow('AlpacaCoordinatorUnavailable')
    await expect(alpacaRequest(env, '/v1/account', {}, alpacaCredential)).rejects.toThrow('AlpacaApi:invalid-path')
    await expect(alpacaRequest(env, '/v2/../oauth/token', {}, alpacaCredential)).rejects.toThrow('AlpacaApi:invalid-path')

    // 4xx -> AlpacaApiError without leaking provider body or bearer token.
    mockFetch(() => jsonResponse({ code: 40310000, message: 'secret account detail' }, 403))
    await expect(alpacaRequest(env, '/v2/orders?status=open', { accountId: ACCOUNT_ID_1 }, alpacaCredential))
      .rejects.toSatisfy((error: AlpacaApiError) => (
        error instanceof AlpacaApiError
        && error.status === 403
        && error.message === 'AlpacaApi:403:/v2/orders'
        && !error.message.includes('secret')
        && !error.message.includes(alpacaCredential.accessToken)
      ))

    // 5xx, 408 timeout, network error, and unreadable 2xx -> AlpacaApiAmbiguousError.
    for (const status of [408, 500, 502, 503]) {
      mockFetch(() => jsonResponse({ message: 'upstream error' }, status))
      await expect(alpacaRequest(env, '/v2/orders', { accountId: ACCOUNT_ID_1, method: 'POST' }, alpacaCredential))
        .rejects.toSatisfy((error: AlpacaApiAmbiguousError) => (
          error instanceof AlpacaApiAmbiguousError && error.status === status
        ))
    }

    mockFetch(() => { throw new TypeError('socket hang up') })
    await expect(alpacaRequest(env, '/v2/orders', { accountId: ACCOUNT_ID_1, method: 'POST' }, alpacaCredential))
      .rejects.toBeInstanceOf(AlpacaApiAmbiguousError)

    mockFetch(() => new Response('not-json', { status: 200 }))
    await expect(alpacaRequest(env, '/v2/orders', { accountId: ACCOUNT_ID_1, method: 'POST' }, alpacaCredential))
      .rejects.toBeInstanceOf(AlpacaApiAmbiguousError)

    // 204 No Content succeeds cleanly (used by DELETE /v2/orders/:id).
    mockFetch(() => new Response(null, { status: 204 }))
    await expect(alpacaRequest(env, `/v2/orders/${ORDER_ID_1}`, { accountId: ACCOUNT_ID_1, method: 'DELETE' }, alpacaCredential))
      .resolves.toBeNull()

    // Already-aborted signal fails ambiguously without calling fetch.
    const abortedController = new AbortController()
    abortedController.abort()
    const abortedSpy = mockFetch(() => jsonResponse({}))
    await expect(alpacaRequest(env, '/v2/orders', {
      accountId: ACCOUNT_ID_1,
      method: 'POST',
      signal: abortedController.signal,
    }, alpacaCredential)).rejects.toBeInstanceOf(AlpacaApiAmbiguousError)
    expect(abortedSpy).not.toHaveBeenCalled()
  })

  it('acquires, renews, and releases per-account mutation leases via BROKER_GATE', async () => {
    const { env, gate, namespace } = envWithGate()
    const result = await withAlpacaMutationLease(env, ACCOUNT_ID_1, async (lease) => {
      await lease.renew()
      return 'ok'
    })
    expect(result).toBe('ok')
    expect(namespace.getByName).toHaveBeenCalledWith(`alpaca:${ACCOUNT_ID_1}`)
    expect(gate.acquireMutation).toHaveBeenCalledTimes(1)
    expect(gate.renewMutation).toHaveBeenCalledWith('mutation-token')
    expect(gate.releaseMutation).toHaveBeenCalledWith('mutation-token')

    gate.renewMutation.mockResolvedValueOnce(false)
    await expect(withAlpacaMutationLease(env, ACCOUNT_ID_1, async (lease) => {
      await lease.renew()
    })).rejects.toThrow('BrokerMutationLeaseExpired')
    expect(gate.releaseMutation).toHaveBeenCalledTimes(2)
  })
})

describe('alpaca balances, positions, and working orders normalization', () => {
  it('normalizes balances strictly and refuses missing live equity or account mismatch', () => {
    expect(alpacaBalancesFromPayload(alpacaAccountRow(), ACCOUNT_ID_1)).toEqual({
      availableTradingFunds: 64_000,
      cashAvailableToWithdraw: 65_000,
      cashBalance: 65_000,
      dayTradingBuyingPower: 256_000,
      derivativeBuyingPower: 64_000,
      equityBuyingPower: 128_000,
      netLiquidatingValue: 100_000,
    })

    // Optional `cash_withdrawable` and `options_buying_power` default only when omitted.
    const minimal = alpacaAccountRow()
    delete minimal.cash_withdrawable
    delete minimal.options_buying_power
    expect(alpacaBalancesFromPayload(minimal, ACCOUNT_ID_1)).toMatchObject({
      cashAvailableToWithdraw: 64_000,
      derivativeBuyingPower: 64_000,
    })

    // Malformed optional fields fail closed rather than falling back.
    expect(() => alpacaBalancesFromPayload(alpacaAccountRow({ cash_withdrawable: 'NaN' }), ACCOUNT_ID_1))
      .toThrow('AlpacaPayload:invalid-cash_withdrawable')
    expect(() => alpacaBalancesFromPayload(alpacaAccountRow({ options_buying_power: 'bad' }), ACCOUNT_ID_1))
      .toThrow('AlpacaPayload:invalid-options_buying_power')

    // Missing live `equity` must never fall back to `last_equity`.
    const withoutEquity = alpacaAccountRow()
    delete withoutEquity.equity
    expect(() => alpacaBalancesFromPayload(withoutEquity, ACCOUNT_ID_1)).toThrow('AlpacaPayload:invalid-equity')
    expect(() => alpacaBalancesFromPayload(alpacaAccountRow({ id: ACCOUNT_ID_2 }), ACCOUNT_ID_1))
      .toThrow('AlpacaPayload:account-mismatch')
    expect(() => alpacaBalancesFromPayload(alpacaAccountRow({ currency: 'EUR' }), ACCOUNT_ID_1))
      .toThrow('AlpacaPayload:unsupported-currency')
  })

  it('normalizes equity, option (OCC), short, and crypto positions and rejects contradictions', () => {
    const positions = alpacaPositionsFromPayload([
      {
        asset_class: 'us_equity',
        avg_entry_price: '225.50',
        qty: '10',
        side: 'long',
        symbol: 'AAPL',
      },
      {
        asset_class: 'us_equity',
        avg_entry_price: '450.00',
        qty: '3',
        side: 'long',
        symbol: 'BRK.B',
      },
      {
        asset_class: 'us_option',
        avg_entry_price: '5.40',
        qty: '-2',
        side: 'short',
        symbol: 'AAPL260918C00200000',
      },
      {
        asset_class: 'crypto',
        avg_entry_price: '60000',
        qty: '0.5',
        side: 'long',
        symbol: 'BTC/USD',
      },
      {
        asset_class: 'us_equity',
        qty: '0',
        side: 'long',
        symbol: 'MSFT',
      },
    ])

    expect(positions).toEqual([
      {
        averageOpenPrice: 225.5,
        direction: 'Long',
        instrumentType: 'Equity',
        quantity: 10,
        symbol: 'AAPL',
        underlying: 'AAPL',
      },
      {
        averageOpenPrice: 450,
        direction: 'Long',
        instrumentType: 'Equity',
        quantity: 3,
        symbol: 'BRK/B',
        underlying: 'BRK/B',
      },
      {
        averageOpenPrice: 5.4,
        direction: 'Short',
        expiresAt: '2026-09-18',
        instrumentType: 'Equity Option',
        quantity: 2,
        symbol: 'AAPL  260918C00200000',
        underlying: 'AAPL',
      },
      {
        averageOpenPrice: 60_000,
        direction: 'Long',
        instrumentType: 'Crypto',
        quantity: 0.5,
        symbol: 'BTC/USD',
        underlying: 'BTC/USD',
      },
    ])

    // Sign vs side contradiction and invalid option OCC fail closed.
    expect(() => alpacaPositionsFromPayload([
      { asset_class: 'us_equity', qty: '5', side: 'short', symbol: 'SPY' },
    ])).toThrow(BrokerSnapshotError)
    expect(() => alpacaPositionsFromPayload([
      { asset_class: 'us_equity', qty: '-5', side: 'long', symbol: 'SPY' },
    ])).toThrow(BrokerSnapshotError)
    expect(() => alpacaPositionsFromPayload([
      { asset_class: 'us_option', qty: '1', side: 'long', symbol: 'NOT_OCC' },
    ])).toThrow(BrokerSnapshotError)
  })

  it('normalizes single-leg, mleg, and bracket working orders while dropping terminal rows', () => {
    const bracketParentId = '44444444-4444-4444-8444-444444444444'
    const bracketChildId = '55555555-5555-4555-8555-555555555555'
    const orders = alpacaWorkingOrdersFromPayload([
      alpacaEquityOrderRow(),
      alpacaMlegOrderRow({ id: ORDER_ID_2 }),
      alpacaEquityOrderRow({
        id: bracketParentId,
        legs: [
          alpacaEquityOrderRow({
            id: bracketChildId,
            limit_price: '720.00',
            position_intent: 'sell_to_close',
            side: 'sell',
            status: 'held',
          }),
        ],
        order_class: 'bracket',
      }),
      alpacaEquityOrderRow({ filled_at: '2026-09-03T14:31:00Z', id: ORDER_ID_3, status: 'filled' }),
    ])

    expect(orders).toEqual([
      {
        id: ORDER_ID_1,
        legs: [{ action: 'Buy to Open', instrumentType: 'Equity', quantity: 2, symbol: 'SPY' }],
        price: 700,
        priceEffect: 'Debit',
        status: 'new',
        symbol: 'SPY',
        timeInForce: 'Day',
        type: 'Limit',
      },
      {
        id: ORDER_ID_2,
        legs: [
          { action: 'Buy to Open', instrumentType: 'Equity Option', quantity: 2, symbol: 'AAPL  260918C00200000' },
          { action: 'Sell to Open', instrumentType: 'Equity Option', quantity: 2, symbol: 'AAPL  260918C00210000' },
        ],
        price: 3.5,
        priceEffect: 'Debit',
        status: 'new',
        symbol: 'AAPL  260918C00200000',
        timeInForce: 'Day',
        type: 'Limit',
      },
      {
        id: bracketParentId,
        legs: [{ action: 'Buy to Open', instrumentType: 'Equity', quantity: 2, symbol: 'SPY' }],
        price: 700,
        priceEffect: 'Debit',
        status: 'new',
        symbol: 'SPY',
        timeInForce: 'Day',
        type: 'Limit',
      },
      {
        complexOrderId: bracketParentId,
        id: bracketChildId,
        legs: [{ action: 'Sell to Close', instrumentType: 'Equity', quantity: 2, symbol: 'SPY' }],
        price: 720,
        priceEffect: 'Credit',
        status: 'held',
        symbol: 'SPY',
        timeInForce: 'Day',
        type: 'Limit',
      },
    ])
  })

  it('loads complete snapshots and preserves transport vs BrokerSnapshotError boundaries', async () => {
    const { env } = envWithGate()
    mockFetch((url) => {
      if (url.pathname === '/v2/account') return jsonResponse(alpacaAccountRow())
      if (url.pathname === '/v2/positions') {
        return jsonResponse([{ asset_class: 'us_equity', qty: '10', side: 'long', symbol: 'SPY' }])
      }
      if (url.pathname === '/v2/orders') {
        expect(url.searchParams.get('status')).toBe('open')
        expect(url.searchParams.get('nested')).toBe('true')
        return jsonResponse([alpacaEquityOrderRow()])
      }
      throw new Error(`Unexpected path ${url.pathname}`)
    })

    const snapshot = await alpacaAdapter.loadAccountSnapshot(env, accountRef, alpacaCredential)
    expect(snapshot.balances.netLiquidatingValue).toBe(100_000)
    expect(snapshot.positions).toHaveLength(1)
    expect(snapshot.orders).toHaveLength(1)

    // Deterministic error ordering: positions failure precedes malformed balances/orders.
    mockFetch((url) => {
      if (url.pathname === '/v2/account') return jsonResponse({ broken: true })
      if (url.pathname === '/v2/positions') return jsonResponse({ not: 'an-array' })
      return jsonResponse({ not: 'an-array' })
    })
    await expect(alpacaAdapter.loadAccountSnapshot(env, accountRef, alpacaCredential))
      .rejects.toSatisfy((error: BrokerSnapshotError) => (
        error instanceof BrokerSnapshotError && error.part === 'positions'
      ))

    // Transport failure stays raw (not wrapped in BrokerSnapshotError).
    mockFetch(() => { throw new TypeError('connection reset') })
    await expect(alpacaAdapter.loadAccountSnapshot(env, accountRef, alpacaCredential))
      .rejects.toBeInstanceOf(AlpacaApiAmbiguousError)
  })
})

describe('alpaca opaque multi-account handle resolution', () => {
  it('resolves single active account, excludes inactive accounts, and handles multi-account opaque handles', async () => {
    expect(alpacaAccountListingFromPayload(alpacaAccountRow({ status: 'ACCOUNT_CLOSED' }))).toEqual([])

    const { env } = envWithGate()
    setBrokerAdapters({ [ALPACA_BROKER_ID]: alpacaAdapter })

    // Single active account resolves when handle is omitted.
    mockFetch(() => jsonResponse(alpacaAccountRow({ id: ACCOUNT_ID_1, multiplier: '1' })))
    await expect(alpacaAdapter.resolveAccountRef(env, alpacaCredential))
      .resolves.toEqual({ accountNumber: ACCOUNT_ID_1, broker: ALPACA_BROKER_ID })

    // Multiple active accounts require an explicit opaque HMAC handle and never leak raw ids.
    mockFetch(() => jsonResponse([
      alpacaAccountRow({ account_number: 'PA11111', id: ACCOUNT_ID_1, multiplier: '2' }),
      alpacaAccountRow({ account_number: 'PA22222', id: ACCOUNT_ID_2, multiplier: '1' }),
    ]))

    const listed = await listBrokerageAccounts(env, alpacaCredential)
    expect(listed.source).toBe(ALPACA_BROKER_ID)
    expect(listed.accounts).toHaveLength(2)
    expect(JSON.stringify(listed)).not.toContain(ACCOUNT_ID_1)
    expect(JSON.stringify(listed)).not.toContain(ACCOUNT_ID_2)
    expect(JSON.stringify(listed)).not.toContain('PA11111')
    expect(JSON.stringify(listed)).not.toContain('PA22222')

    const secondHandle = await accountKey(ACCOUNT_ID_2, ALPACA_BROKER_ID)
    expect(listed.accounts[1]).toEqual({
      account: secondHandle,
      accountType: 'Individual Cash',
      broker: ALPACA_BROKER_ID,
      marginOrCash: 'Cash',
    })

    await expect(alpacaAdapter.resolveAccountRef(env, alpacaCredential))
      .rejects.toThrow('AlpacaAccount:explicit-account-required')
    await expect(alpacaAdapter.resolveAccountRef(env, alpacaCredential, secondHandle))
      .resolves.toEqual({ accountNumber: ACCOUNT_ID_2, broker: ALPACA_BROKER_ID })
    await expect(alpacaAdapter.resolveAccountRef(env, alpacaCredential, '0'.repeat(64)))
      .rejects.toThrow('BrokerAccount:not-found')
    await expect(alpacaAdapter.resolveAccountRef(env, alpacaCredential, 'not-a-handle'))
      .rejects.toThrow('BrokerAccount:invalid-handle')
  })
})

describe('OCC normalization, order building, echo validation, and UUID ids', () => {
  it('normalizes OCC symbols in both directions and rejects malformed symbols', () => {
    expect(normalizeOccSymbolForAlpaca('AAPL  260918C00200000')).toBe('AAPL260918C00200000')
    expect(normalizeOccSymbolForAlpaca('AAPL260918C00200000')).toBe('AAPL260918C00200000')
    expect(normalizeOccSymbolForDomain('AAPL260918C00200000')).toBe('AAPL  260918C00200000')
    expect(normalizeOccSymbolForAlpaca('NVDA2 260814C00250000')).toBe('NVDA2260814C00250000')
    expect(parseOccOptionSymbol('SPY   260918P00600500')).toEqual({
      alpacaSymbol: 'SPY260918P00600500',
      expiry: '2026-09-18',
      occSymbol: 'SPY   260918P00600500',
      optionType: 'P',
      root: 'SPY',
      strike: 600.5,
    })

    expect(() => normalizeOccSymbolForAlpaca('AAPL 260918C00200000')).toThrow('invalid-option-symbol')
    expect(() => normalizeOccSymbolForAlpaca('AAPL260230C00200000')).toThrow('invalid-option-symbol')
    expect(() => normalizeOccSymbolForAlpaca('AAPL260918C00000000')).toThrow('invalid-option-symbol')
    expect(() => normalizeOccSymbolForAlpaca('123456260918C00200000')).toThrow('invalid-option-symbol')
    expect(() => normalizeOccSymbolForAlpaca('AAPL')).toThrow('invalid-option-symbol')

    // Share-class equity symbology converts `/` <-> `.` for US equities while leaving crypto pairs untouched.
    expect(normalizeEquitySymbolForAlpaca('BRK/B')).toBe('BRK.B')
    expect(normalizeEquitySymbolForAlpaca('BF/A')).toBe('BF.A')
    expect(normalizeEquitySymbolForAlpaca('AAPL')).toBe('AAPL')
    expect(normalizeEquitySymbolForDomain('BRK.B')).toBe('BRK/B')
    expect(normalizeEquitySymbolForDomain('BF.A')).toBe('BF/A')
    expect(normalizeEquitySymbolForDomain('BTC/USD')).toBe('BTC/USD')
    expect(() => normalizeEquitySymbolForAlpaca('BRK..B')).toThrow('AlpacaOrder:invalid-symbol')
  })

  it('validates standard UUID order ids and rejects non-UUID ids', () => {
    expect(alpacaAdapter.isValidOrderId(ORDER_ID_1)).toBe(true)
    expect(alpacaAdapter.isValidOrderId(ORDER_ID_1.toUpperCase())).toBe(true)
    expect(isAlpacaOrderId('123456789')).toBe(false)
    expect(isAlpacaOrderId('../orders')).toBe(false)
    expect(isAlpacaOrderId('not-a-uuid')).toBe(false)
  })

  it('builds equity, single-leg option, and 2-leg debit vertical mleg order bodies and validates echoes', () => {
    const equityPayload = buildOrderPayload({
      action: 'Buy to Open',
      kind: 'place_equity_order',
      limitPrice: 700,
      priceEffect: 'Debit',
      quantity: 2,
      symbol: 'SPY',
    }, ['SPY'])
    expect(buildAlpacaOrderBody(equityPayload)).toEqual({
      limit_price: '700.00',
      position_intent: 'buy_to_open',
      qty: '2',
      side: 'buy',
      symbol: 'SPY',
      time_in_force: 'day',
      type: 'limit',
    })
    expect(buildAlpacaReplaceBody(equityPayload)).toEqual({ limit_price: '700.00' })
    expect(validateAlpacaPlacedOrder(alpacaEquityOrderRow(), equityPayload)).toEqual({
      id: ORDER_ID_1,
      warnings: [],
    })

    // Share-class equity (`BRK/B`) translates to `BRK.B` outbound and echoes back as `BRK/B`.
    const shareClassPayload = buildOrderPayload({
      action: 'Buy to Open',
      kind: 'place_equity_order',
      limitPrice: 450,
      priceEffect: 'Debit',
      quantity: 1,
      symbol: 'BRK/B',
    }, ['BRK/B'])
    expect(buildAlpacaOrderBody(shareClassPayload)).toMatchObject({
      limit_price: '450.00',
      position_intent: 'buy_to_open',
      qty: '1',
      side: 'buy',
      symbol: 'BRK.B',
    })
    const shareClassRow = alpacaEquityOrderRow({
      limit_price: '450.00',
      qty: '1',
      symbol: 'BRK.B',
    })
    expect(alpacaOrderRecord(shareClassRow).legs?.[0]?.symbol).toBe('BRK/B')
    expect(validateAlpacaPlacedOrder(shareClassRow, shareClassPayload)).toEqual({
      id: ORDER_ID_1,
      warnings: [],
    })

    const optionPayload = buildOrderPayload({
      action: 'Buy to Open',
      expiry: '2026-09-18',
      kind: 'place_option_order',
      limitPrice: 5.25,
      optionType: 'C',
      priceEffect: 'Debit',
      quantity: 1,
      strike: 200,
      underlying: 'AAPL',
    }, ['AAPL  260918C00200000'])
    expect(buildAlpacaOrderBody(optionPayload)).toEqual({
      limit_price: '5.25',
      position_intent: 'buy_to_open',
      qty: '1',
      side: 'buy',
      symbol: 'AAPL260918C00200000',
      time_in_force: 'day',
      type: 'limit',
    })
    const optionOrderRow = alpacaEquityOrderRow({
      asset_class: 'us_option',
      limit_price: '5.25',
      qty: '1',
      symbol: 'AAPL260918C00200000',
    })
    expect(validateAlpacaPlacedOrder(optionOrderRow, optionPayload)).toEqual({
      id: ORDER_ID_1,
      warnings: [],
    })

    const verticalPayload = buildOrderPayload({
      expiry: '2026-09-18',
      kind: 'place_vertical_spread_order',
      limitPrice: 3.5,
      longStrike: 200,
      optionType: 'C',
      priceEffect: 'Debit',
      quantity: 2,
      shortStrike: 210,
      underlying: 'AAPL',
    }, ['AAPL  260918C00200000', 'AAPL  260918C00210000'])
    expect(buildAlpacaOrderBody(verticalPayload)).toEqual({
      legs: [
        {
          position_intent: 'buy_to_open',
          ratio_qty: '1',
          side: 'buy',
          symbol: 'AAPL260918C00200000',
        },
        {
          position_intent: 'sell_to_open',
          ratio_qty: '1',
          side: 'sell',
          symbol: 'AAPL260918C00210000',
        },
      ],
      limit_price: '3.50',
      order_class: 'mleg',
      qty: '2',
      time_in_force: 'day',
      type: 'limit',
    })
    expect(validateAlpacaPlacedOrder(alpacaMlegOrderRow(), verticalPayload)).toEqual({
      id: ORDER_ID_1,
      warnings: [],
    })

    // Echo mismatches and non-UUID ids become BrokerageSubmissionUnknownError; echoed rejections throw BrokerOrderRejectedError.
    expect(() => validateAlpacaPlacedOrder(alpacaMlegOrderRow({ limit_price: '3.60' }), verticalPayload))
      .toThrow(BrokerageSubmissionUnknownError)
    expect(() => validateAlpacaPlacedOrder(alpacaMlegOrderRow({ id: '12345' }), verticalPayload))
      .toThrow(BrokerageSubmissionUnknownError)
    expect(() => validateAlpacaPlacedOrder(alpacaMlegOrderRow({ status: 'rejected' }), verticalPayload))
      .toThrow(BrokerOrderRejectedError)

    // Replacement echo verifies new UUID, `replaces` link, and exact payload match.
    const replacedRow = alpacaEquityOrderRow({
      id: ORDER_ID_2,
      limit_price: '699.50',
      replaces: ORDER_ID_1,
    })
    const replacedPayload = { ...equityPayload, price: '699.50' }
    expect(validateAlpacaReplacedOrder(replacedRow, ORDER_ID_1, replacedPayload)).toEqual({ id: ORDER_ID_2 })
    expect(() => validateAlpacaReplacedOrder({ ...replacedRow, replaces: ORDER_ID_3 }, ORDER_ID_1, replacedPayload))
      .toThrow(BrokerageSubmissionUnknownError)
    expect(() => validateAlpacaReplacedOrder({ ...replacedRow, id: ORDER_ID_1 }, ORDER_ID_1, replacedPayload))
      .toThrow(BrokerageSubmissionUnknownError)

    // Replaceable-order check works end-to-end with `alpacaOrderRecord` (including ratio_qty-only mleg rows) and blocks partial fills.
    const liveRecord = alpacaOrderRecord(alpacaMlegOrderRow())
    expect(() => assertReplaceableOrder(liveRecord, ORDER_ID_1, verticalPayload)).not.toThrow()
    const ratioOnlyMleg = alpacaMlegOrderRow({
      legs: [
        {
          asset_class: 'us_option',
          filled_qty: null,
          position_intent: 'buy_to_open',
          qty: null,
          ratio_qty: '1',
          side: 'buy',
          symbol: 'AAPL260918C00200000',
        },
        {
          asset_class: 'us_option',
          filled_qty: null,
          position_intent: 'sell_to_open',
          qty: null,
          ratio_qty: '1',
          side: 'sell',
          symbol: 'AAPL260918C00210000',
        },
      ],
    })
    expect(() => assertReplaceableOrder(alpacaOrderRecord(ratioOnlyMleg), ORDER_ID_1, verticalPayload)).not.toThrow()
    expect(() => assertReplaceableOrder(
      alpacaOrderRecord(alpacaEquityOrderRow({ filled_qty: '1', status: 'partially_filled' })),
      ORDER_ID_1,
      equityPayload,
    )).toThrow('order-changed-or-not-editable')
    expect(() => assertReplaceableOrder(
      alpacaOrderRecord(alpacaMlegOrderRow({ status: 'pending_cancel' })),
      ORDER_ID_1,
      verticalPayload,
    )).toThrow('order-changed-or-not-editable')

    // Unsupported multi-leg payloads fail closed before touching the network.
    expect(() => buildAlpacaOrderBody({ ...verticalPayload, 'price-effect': 'Credit' }))
      .toThrow('AlpacaOrder:unsupported-multileg-order')
    expect(() => buildAlpacaOrderBody({
      ...verticalPayload,
      legs: [verticalPayload.legs[0]!, verticalPayload.legs[0]!],
    })).toThrow('AlpacaOrder:unsupported-multileg-order')
    expect(() => buildAlpacaOrderBody({
      ...verticalPayload,
      legs: [
        verticalPayload.legs[0]!,
        { ...verticalPayload.legs[1]!, symbol: verticalPayload.legs[0]!.symbol },
      ],
    })).toThrow('AlpacaOrder:duplicate-multileg-symbol')
  })
})

describe('alpaca history, reconciliation reads, and cancel ambiguity', () => {
  it('reads order and transaction history with filtering and normalization', async () => {
    const { env } = envWithGate()
    setBrokerAdapters({ [ALPACA_BROKER_ID]: alpacaAdapter })

    mockFetch((url) => {
      if (url.pathname === '/v2/account') return jsonResponse(alpacaAccountRow())
      if (url.pathname === '/v2/orders') {
        return jsonResponse([
          alpacaMlegOrderRow({ id: ORDER_ID_1 }),
          alpacaEquityOrderRow({ id: ORDER_ID_2, symbol: 'MSFT' }),
        ])
      }
      if (url.pathname === '/v2/account/activities') {
        const activityTypes = url.searchParams.get('activity_types')
        if (activityTypes !== null) expect(activityTypes).toBe('FILL,OPTRD')
        return jsonResponse([
          {
            activity_type: 'FILL',
            id: '20260902143000123::abcdef12-3456-4789-abcd-ef0123456789',
            order_id: ORDER_ID_1,
            price: '5.25',
            qty: '1',
            side: 'buy',
            symbol: 'AAPL260918C00200000',
            transaction_time: '2026-09-02T14:30:00Z',
            type: 'fill',
          },
          {
            activity_type: 'OPTRD',
            id: '20260902142900000::fedcba98-7654-4321-8765-0123456789ab',
            order_id: ORDER_ID_2,
            price: '450.00',
            qty: '1',
            side: 'buy',
            symbol: 'BRK.B',
            transaction_time: '2026-09-02T14:29:00Z',
          },
          {
            activity_type: 'DIV',
            date: '2026-09-01',
            id: '20260901000000000::12345678-1234-4123-8123-1234567890ab',
            net_amount: '12.50',
            symbol: 'BRK.B',
          },
        ])
      }
      throw new Error(`Unexpected path ${url.pathname}`)
    })

    const orders = await readAccountHistory(env, { type: 'orders', underlyingSymbol: 'AAPL' }, alpacaCredential)
    expect(orders.source).toBe(ALPACA_BROKER_ID)
    expect(orders.items).toHaveLength(1)
    expect(orders.items[0]).toMatchObject({ id: ORDER_ID_1, underlyingSymbol: 'AAPL' })

    const trades = await readAccountHistory(
      env,
      { transactionType: 'Trade', type: 'transactions', underlyingSymbol: 'AAPL' },
      alpacaCredential,
    )
    expect(trades.items).toEqual([{
      action: 'Buy',
      id: '20260902143000123::abcdef12-3456-4789-abcd-ef0123456789',
      instrumentType: 'Equity Option',
      occurredAt: '2026-09-02T14:30:00Z',
      orderId: ORDER_ID_1,
      price: 5.25,
      quantity: 1,
      symbol: 'AAPL  260918C00200000',
      transactionSubType: 'fill',
      transactionType: 'Trade',
      underlyingSymbol: 'AAPL',
    }])

    const optrdTrades = await readAccountHistory(
      env,
      { transactionType: 'Trade', type: 'transactions', underlyingSymbol: 'BRK/B' },
      alpacaCredential,
    )
    expect(optrdTrades.items).toEqual([{
      action: 'Buy',
      id: '20260902142900000::fedcba98-7654-4321-8765-0123456789ab',
      instrumentType: 'Equity',
      occurredAt: '2026-09-02T14:29:00Z',
      orderId: ORDER_ID_2,
      price: 450,
      quantity: 1,
      symbol: 'BRK/B',
      transactionSubType: 'OPTRD',
      transactionType: 'Trade',
      underlyingSymbol: 'BRK/B',
    }])

    const cashMovements = await readAccountHistory(
      env,
      { transactionType: 'Money Movement', type: 'transactions' },
      alpacaCredential,
    )
    expect(cashMovements.items).toEqual([{
      id: '20260901000000000::12345678-1234-4123-8123-1234567890ab',
      instrumentType: 'Equity',
      netValue: 12.5,
      occurredAt: '2026-09-01',
      symbol: 'BRK/B',
      transactionSubType: 'DIV',
      transactionType: 'Money Movement',
      underlyingSymbol: 'BRK/B',
    }])

    // Invalid startDate fails closed across order and transaction history queries.
    await expect(alpacaAdapter.readAccountHistory(
      env,
      accountRef,
      { limit: 10, pageOffset: 0, startDate: '2026-02-30', type: 'orders' },
      alpacaCredential,
    )).rejects.toThrow('AlpacaHistory:invalid-date')
    await expect(alpacaAdapter.readAccountHistory(
      env,
      accountRef,
      { limit: 10, pageOffset: 0, startDate: 'not-a-date', type: 'transactions' },
      alpacaCredential,
    )).rejects.toThrow('AlpacaHistory:invalid-date')
  })

  it('uses exclusive next-day until for reconciliation readOrderHistory, overlaps boundary ms, and marks stalled pagination incomplete', async () => {
    const { env } = envWithGate()
    mockFetch((url) => {
      expect(url.pathname).toBe('/v2/orders')
      expect(url.searchParams.get('after')).toBe('2026-09-01T00:00:00Z')
      expect(url.searchParams.get('until')).toBe('2026-09-04T00:00:00Z')
      expect(url.searchParams.get('nested')).toBe('true')
      return jsonResponse([alpacaEquityOrderRow()])
    })

    const result = await alpacaAdapter.readOrderHistory(
      env,
      accountRef,
      { endDate: '2026-09-03', startDate: '2026-09-01' },
      alpacaCredential,
    )
    expect(result.complete).toBe(true)
    expect(result.orders).toHaveLength(1)

    await expect(alpacaAdapter.readOrderHistory(
      env,
      accountRef,
      { startDate: '2026-02-30' },
      alpacaCredential,
    )).rejects.toThrow('AlpacaHistory:invalid-date')

    // Multi-page boundary overlap: page 0 ends at `.500123Z`, page 1 queries `until=.501Z`,
    // deduplicates the overlapping boundary order, and retains a sibling at `.500000Z`.
    const boundaryRow = alpacaEquityOrderRow({
      created_at: '2026-09-03T12:00:00.500123Z',
      id: '00000499-0000-4000-8000-000000000000',
    })
    const siblingRow = alpacaEquityOrderRow({
      created_at: '2026-09-03T12:00:00.500000Z',
      id: '00000500-0000-4000-8000-000000000000',
    })
    const page0 = [
      ...Array.from({ length: 499 }, (_, index) => alpacaEquityOrderRow({
        created_at: new Date(Date.parse('2026-09-03T13:00:00.000Z') - index * 1_000).toISOString(),
        id: `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`,
      })),
      boundaryRow,
    ]
    const seenUntil: Array<string | null> = []
    mockFetch((url) => {
      const until = url.searchParams.get('until')
      seenUntil.push(until)
      if (until === null) return jsonResponse(page0)
      if (until === '2026-09-03T12:00:00.501Z') return jsonResponse([boundaryRow, siblingRow])
      throw new Error(`Unexpected until ${until}`)
    })
    const paginated = await alpacaAdapter.readOrderHistory(
      env,
      accountRef,
      { startDate: '2026-09-01' },
      alpacaCredential,
    )
    expect(seenUntil).toEqual([null, '2026-09-03T12:00:00.501Z'])
    expect(paginated.complete).toBe(true)
    expect(paginated.orders).toHaveLength(501)
    expect(paginated.orders.at(-1)?.id).toBe(siblingRow.id)

    // Repeated full 500-row page returns `complete: false` instead of looping forever.
    const fullPage = Array.from({ length: 500 }, (_, index) => alpacaEquityOrderRow({
      created_at: '2026-09-03T12:00:00Z',
      id: `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`,
    }))
    const fetchSpy = mockFetch(() => jsonResponse(fullPage))
    const stalled = await alpacaAdapter.readOrderHistory(
      env,
      accountRef,
      { startDate: '2026-09-01' },
      alpacaCredential,
    )
    expect(stalled.complete).toBe(false)
    expect(stalled.orders).toHaveLength(500)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('distinguishes definite 4xx cancel refusal from ambiguous 5xx/network cancel errors without retrying', async () => {
    const { env } = envWithGate()

    mockFetch((url, init) => {
      expect(url.pathname).toBe(`/v2/orders/${ORDER_ID_1}`)
      expect(init?.method).toBe('DELETE')
      return new Response(null, { status: 204 })
    })
    await expect(alpacaAdapter.cancelOrder(env, accountRef, ORDER_ID_1, alpacaCredential)).resolves.toBeUndefined()

    // 422 / 404 -> definite refusal (`AlpacaApiError`).
    mockFetch(() => jsonResponse({ message: 'order is not cancelable' }, 422))
    await expect(alpacaAdapter.cancelOrder(env, accountRef, ORDER_ID_1, alpacaCredential))
      .rejects.toSatisfy((error: AlpacaApiError) => error instanceof AlpacaApiError && error.status === 422)

    // 503 and network errors -> BrokerCancellationAmbiguousError with zero retries.
    const serverErrSpy = mockFetch(() => jsonResponse({ message: 'service unavailable' }, 503))
    await expect(alpacaAdapter.cancelOrder(env, accountRef, ORDER_ID_1, alpacaCredential))
      .rejects.toThrow(BrokerCancellationAmbiguousError)
    expect(serverErrSpy).toHaveBeenCalledTimes(1)

    const netErrSpy = mockFetch(() => { throw new TypeError('connection dropped') })
    await expect(alpacaAdapter.cancelOrder(env, accountRef, ORDER_ID_1, alpacaCredential))
      .rejects.toThrow(BrokerCancellationAmbiguousError)
    expect(netErrSpy).toHaveBeenCalledTimes(1)
  })
})

describe('alpaca preflight dryRunOrder and live placement / replacement', () => {
  const equityPayload = buildOrderPayload({
    action: 'Buy to Open',
    kind: 'place_equity_order',
    limitPrice: 700,
    priceEffect: 'Debit',
    quantity: 2,
    symbol: 'SPY',
  }, ['SPY'])

  const verticalPayload = buildOrderPayload({
    expiry: '2026-09-18',
    kind: 'place_vertical_spread_order',
    limitPrice: 3.5,
    longStrike: 200,
    optionType: 'C',
    priceEffect: 'Debit',
    quantity: 2,
    shortStrike: 210,
    underlying: 'AAPL',
  }, ['AAPL  260918C00200000', 'AAPL  260918C00210000'])

  it('enforces live buying power, trading blocks, options approval level, and replacement delta in dryRunOrder', async () => {
    const { env } = envWithGate()
    const placement = alpacaAdapter.placement!

    mockFetch(() => jsonResponse(alpacaAccountRow()))
    await expect(placement.dryRunOrder(env, accountRef, { payload: equityPayload }, alpacaCredential))
      .resolves.toEqual({ buyingPowerChange: '-1400.00', buyingPowerEffect: 'Debit', warnings: [] })
    await expect(placement.dryRunOrder(env, accountRef, { payload: verticalPayload }, alpacaCredential))
      .resolves.toEqual({ buyingPowerChange: '-700.00', buyingPowerEffect: 'Debit', warnings: [] })

    // Insufficient equity buying power -> BrokerOrderRejectedError.
    mockFetch(() => jsonResponse(alpacaAccountRow({ buying_power: '1000.00' })))
    await expect(placement.dryRunOrder(env, accountRef, { payload: equityPayload }, alpacaCredential))
      .rejects.toThrow(BrokerOrderRejectedError)

    // Insufficient options buying power -> BrokerOrderRejectedError.
    mockFetch(() => jsonResponse(alpacaAccountRow({ options_buying_power: '500.00' })))
    await expect(placement.dryRunOrder(env, accountRef, { payload: verticalPayload }, alpacaCredential))
      .rejects.toThrow(BrokerOrderRejectedError)

    // Insufficient options approval tier (level 2 cannot open mleg spread requiring level 3).
    mockFetch(() => jsonResponse(alpacaAccountRow({ options_trading_level: 2 })))
    await expect(placement.dryRunOrder(env, accountRef, { payload: verticalPayload }, alpacaCredential))
      .rejects.toThrow(BrokerOrderRejectedError)

    // Omitted or null `options_trading_level` (non-options account) fails closed for opening options
    // while still allowing opening equities and closing option legs.
    const withoutOptionsLevel = alpacaAccountRow()
    delete withoutOptionsLevel.options_trading_level
    mockFetch(() => jsonResponse(withoutOptionsLevel))
    await expect(placement.dryRunOrder(env, accountRef, { payload: verticalPayload }, alpacaCredential))
      .rejects.toThrow(BrokerOrderRejectedError)
    const openOptionPayload = buildOrderPayload({
      action: 'Buy to Open',
      expiry: '2026-09-18',
      kind: 'place_option_order',
      limitPrice: 2.5,
      optionType: 'C',
      priceEffect: 'Debit',
      quantity: 1,
      strike: 200,
      underlying: 'AAPL',
    }, ['AAPL  260918C00200000'])
    await expect(placement.dryRunOrder(env, accountRef, { payload: openOptionPayload }, alpacaCredential))
      .rejects.toThrow(BrokerOrderRejectedError)
    await expect(placement.dryRunOrder(env, accountRef, { payload: equityPayload }, alpacaCredential))
      .resolves.toEqual({ buyingPowerChange: '-1400.00', buyingPowerEffect: 'Debit', warnings: [] })

    // Blocked account -> BrokerOrderRejectedError.
    mockFetch(() => jsonResponse(alpacaAccountRow({ trading_blocked: true })))
    await expect(placement.dryRunOrder(env, accountRef, { payload: equityPayload }, alpacaCredential))
      .rejects.toThrow(BrokerOrderRejectedError)

    // Replacement credits back existing reserved debit: lowering limit price passes with $0 free buying power.
    mockFetch((url) => {
      if (url.pathname === '/v2/account') return jsonResponse(alpacaAccountRow({ buying_power: '0.00' }))
      if (url.pathname === `/v2/orders/${ORDER_ID_1}`) return jsonResponse(alpacaEquityOrderRow({ limit_price: '700.00' }))
      throw new Error(`Unexpected path ${url.pathname}`)
    })
    const lowerPayload = { ...equityPayload, price: '695.00' }
    await expect(placement.dryRunOrder(
      env,
      accountRef,
      { payload: lowerPayload, replaceOrderId: ORDER_ID_1 },
      alpacaCredential,
    )).resolves.toEqual({ buyingPowerChange: '-1390.00', buyingPowerEffect: 'Debit', warnings: [] })

    // Raising limit price beyond free buying power is rejected.
    const higherPayload = { ...equityPayload, price: '710.00' }
    await expect(placement.dryRunOrder(
      env,
      accountRef,
      { payload: higherPayload, replaceOrderId: ORDER_ID_1 },
      alpacaCredential,
    )).rejects.toThrow(BrokerOrderRejectedError)

    // Risk-reducing closes (`Sell to Close` / `Buy to Close`) pass even with $0 free buying power.
    mockFetch(() => jsonResponse(alpacaAccountRow({ buying_power: '0.00', options_buying_power: '0.00' })))
    const sellClose = buildOrderPayload({
      action: 'Sell to Close',
      kind: 'place_equity_order',
      limitPrice: 700,
      priceEffect: 'Credit',
      quantity: 2,
      symbol: 'SPY',
    }, ['SPY'])
    await expect(placement.dryRunOrder(env, accountRef, { payload: sellClose }, alpacaCredential))
      .resolves.toEqual({ buyingPowerChange: '+1400.00', buyingPowerEffect: 'Credit', warnings: [] })

    const buyCover = buildOrderPayload({
      action: 'Buy to Close',
      expiry: '2026-09-18',
      kind: 'place_option_order',
      limitPrice: 2.5,
      optionType: 'C',
      priceEffect: 'Debit',
      quantity: 1,
      strike: 200,
      underlying: 'AAPL',
    }, ['AAPL  260918C00200000'])
    await expect(placement.dryRunOrder(env, accountRef, { payload: buyCover }, alpacaCredential))
      .resolves.toEqual({ buyingPowerChange: '-250.00', buyingPowerEffect: 'Debit', warnings: [] })
  })

  it('submits fresh and replacement orders and maps 4xx to ProviderRefusal vs 5xx to BrokerageSubmissionUnknownError', async () => {
    const { env } = envWithGate()
    const placement = alpacaAdapter.placement!
    const signal = AbortSignal.timeout(10_000)

    // Fresh mleg order -> POST /v2/orders
    mockFetch((url, init) => {
      expect(url.pathname).toBe('/v2/orders')
      expect(init?.method).toBe('POST')
      expect(JSON.parse(String(init?.body ?? ''))).toMatchObject({
        limit_price: '3.50',
        order_class: 'mleg',
        qty: '2',
      })
      return jsonResponse(alpacaMlegOrderRow({ id: ORDER_ID_1 }))
    })
    await expect(placement.submitOrder(env, accountRef, { payload: verticalPayload }, { signal }, alpacaCredential))
      .resolves.toEqual({ id: ORDER_ID_1, warnings: [] })

    // Replacement order -> PATCH /v2/orders/:id
    const replacementPayload = { ...equityPayload, price: '699.50' }
    mockFetch((url, init) => {
      expect(url.pathname).toBe(`/v2/orders/${ORDER_ID_1}`)
      expect(init?.method).toBe('PATCH')
      expect(JSON.parse(String(init?.body ?? ''))).toEqual({ limit_price: '699.50' })
      return jsonResponse(alpacaEquityOrderRow({
        id: ORDER_ID_2,
        limit_price: '699.50',
        replaces: ORDER_ID_1,
      }))
    })
    await expect(placement.submitOrder(
      env,
      accountRef,
      { payload: replacementPayload, replaceOrderId: ORDER_ID_1 },
      { signal },
      alpacaCredential,
    )).resolves.toEqual({ id: ORDER_ID_2, warnings: [] })

    // 4xx -> BrokerOrderProviderRefusalError (safe to settle failed)
    mockFetch(() => jsonResponse({ code: 40310000, message: 'insufficient buying power' }, 403))
    await expect(placement.submitOrder(env, accountRef, { payload: equityPayload }, { signal }, alpacaCredential))
      .rejects.toSatisfy((error: BrokerOrderProviderRefusalError) => (
        error instanceof BrokerOrderProviderRefusalError
        && error.brokerLabel === 'Alpaca'
        && error.errorCode === 'AlpacaApiError'
        && error.causeError instanceof AlpacaApiError
        && error.causeError.status === 403
      ))

    // 5xx -> BrokerageSubmissionUnknownError (quarantines account)
    mockFetch(() => jsonResponse({ message: 'internal error' }, 500))
    await expect(placement.submitOrder(env, accountRef, { payload: equityPayload }, { signal }, alpacaCredential))
      .rejects.toThrow(BrokerageSubmissionUnknownError)
  })

  it('drives preview, placement, 4xx settlement, 5xx quarantine + reconciliation, and cancel end-to-end', async () => {
    store = await migrationStore()
    const { env } = envWithGate({ DB: store.database })
    const scheduled: Array<Promise<void>> = []
    setBrokerAdapters({ [ALPACA_BROKER_ID]: alpacaAdapter })
    setInternalWatchlistWriter({ ensureSymbols: async () => [] })
    setTradeGuards({
      assertOrderMarketSafe: async () => ({ ask: 700, bid: 699, observedAt: new Date().toISOString(), tickSize: 0.01 }),
      assertPortfolioActionAllowed: async () => undefined,
    })

    const equityOrder = {
      action: 'Buy to Open' as const,
      kind: 'place_equity_order' as const,
      limitPrice: 700,
      priceEffect: 'Debit' as const,
      quantity: 2,
      symbol: 'SPY',
    }

    // 1. Preview + happy-path placement + cancel
    mockFetch((url, init) => {
      if (url.pathname === '/v2/account') return jsonResponse(alpacaAccountRow())
      if (url.pathname === '/v2/positions') return jsonResponse([])
      if (url.pathname === '/v2/orders' && init?.method === 'POST') return jsonResponse(alpacaEquityOrderRow({ id: ORDER_ID_1 }))
      if (url.pathname === `/v2/orders/${ORDER_ID_1}` && init?.method === 'DELETE') return new Response(null, { status: 204 })
      return jsonResponse([])
    })

    const preview = await previewBrokerageOrder(env, equityOrder, alpacaCredential)
    expect(preview).toMatchObject({ admissible: true, buyingPowerChange: '-1400.00', dryRun: true })

    const placed = await placeBrokerageOrder(env, equityOrder, alpacaCredential, (task) => {
      scheduled.push(task.then(() => undefined))
    })
    await Promise.all(scheduled)
    expect(placed).toEqual({ detail: `Order #${ORDER_ID_1} accepted by alpaca.`, orderId: ORDER_ID_1 })

    const cancelled = await cancelBrokerageOrder(env, ORDER_ID_1, alpacaCredential)
    expect(cancelled).toEqual({ cancelled: ORDER_ID_1, detail: `Order #${ORDER_ID_1} cancelled.` })

    // 2. 4xx submission refusal settles row as failed (no quarantine).
    mockFetch((url, init) => {
      if (url.pathname === '/v2/account') return jsonResponse(alpacaAccountRow())
      if (url.pathname === '/v2/orders' && init?.method === 'POST') return jsonResponse({ message: 'rejected' }, 422)
      return jsonResponse([])
    })
    await expect(placeBrokerageOrder(env, equityOrder, alpacaCredential, (task) => {
      scheduled.push(task.then(() => undefined))
    })).rejects.toThrow('AlpacaApi:422:/v2/orders')

    // 3. 5xx submission leaves row unresolved (quarantined) until reconciliation finds the UUID order.
    mockFetch((url, init) => {
      if (url.pathname === '/v2/account') return jsonResponse(alpacaAccountRow())
      if (url.pathname === '/v2/orders' && init?.method === 'POST') return jsonResponse({ message: 'boom' }, 502)
      return jsonResponse([])
    })
    await expect(placeBrokerageOrder(env, equityOrder, alpacaCredential, (task) => {
      scheduled.push(task.then(() => undefined))
    })).rejects.toThrow(BrokerageSubmissionUnknownError)

    // Snapshot remains readable while quarantined.
    mockFetch((url) => {
      if (url.pathname === '/v2/account') return jsonResponse(alpacaAccountRow())
      return jsonResponse([])
    })
    const snap = await readAccountSnapshot(env, {}, alpacaCredential)
    expect(snap.source).toBe(ALPACA_BROKER_ID)

    // Reconcile finds the order in Alpaca history and clears the quarantine.
    const nowIso = new Date().toISOString()
    mockFetch((url) => {
      if (url.pathname === '/v2/account') return jsonResponse(alpacaAccountRow())
      if (url.pathname === '/v2/orders') {
        return jsonResponse([alpacaEquityOrderRow({
          created_at: nowIso,
          id: ORDER_ID_2,
          submitted_at: nowIso,
          updated_at: nowIso,
        })])
      }
      return jsonResponse([])
    })
    const reconciled = await reconcileUnknownBrokerageAction(env, alpacaCredential)
    expect(reconciled).toMatchObject({
      providerOrderId: ORDER_ID_2,
      status: 'executed',
    })
  })
})
