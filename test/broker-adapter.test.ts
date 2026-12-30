import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { type JsonValue } from '../src/domain/json-payload'
import { BrokerIdSchema } from '../src/domain/broker'

import {
  brokerAdapterFor,
  resetBrokerAdapters,
  setBrokerAdapters,
  UnknownBrokerError,
  type BrokerAdapter,
} from '../src/server/brokers'
import { tastytradeAdapter } from '../src/server/brokers/tastytrade'
import { loadBrokerageContext } from '../src/server/brokerage-context'
import { CallerVisibleError } from '../src/server/caller-visible-error'
import { listBrokerageAccounts, readAccountHistory, readAccountSnapshot } from '../src/server/brokerage-read-tools'
import { cancelBrokerageOrder, placeBrokerageOrder, previewBrokerageOrder } from '../src/server/order-placement'
import { resetInternalWatchlistWriter, setInternalWatchlistWriter } from '../src/server/internal-watchlist'
import { resetTradeGuards, setTradeGuards } from '../src/server/trade-guards'
import { assertPortfolioActionAllowed } from '../src/server/portfolio-risk'
import { resetBrokerApi, setBrokerApi, type BrokerApi } from '../src/server/tastytrade'
import {
  accountKey,
  brokerCredential,
  KEYED,
  STUB_BROKER_ID,
  stubBrokerCredential,
  stubAdapter,
  stubBroker,
} from './broker-stub'
import { unsupportedDatabase } from './fake-d1'
import { migrationStore } from './sqlite-d1'

/**
 * Every tastytrade entry point, wired to fail. Installed for the stub-adapter run so the seam
 * is proven real rather than nominal: if any account read still reaches provider code, the
 * test fails instead of quietly passing through it.
 */
const forbidden = () => { throw new Error('tastytrade transport reached') }

const forbiddenBrokerApi = {
  claimMarketRefresh: forbidden,
  renewMarketRefresh: forbidden,
  loadMarketSnapshot: forbidden,
  loadPublicMarketSnapshot: forbidden,
  loadQuoteToken: forbidden,
  loadStoredMarketSnapshot: forbidden,
  loadStoredPublicMarketSnapshot: forbidden,
  refreshPublicMarketSession: forbidden,
  releaseMarketRefresh: forbidden,
  lookupPublicMarketSymbol: forbidden,
  lookupStoredMarketSymbol: forbidden,
  listCustomerAccounts: forbidden,
  resolveAccountNumber: forbidden,
  tastyRequest: forbidden,
  withBrokerMutationLease: forbidden,
} satisfies BrokerApi

describe('broker adapter seam', () => {
  let adapter: ReturnType<typeof stubAdapter>

  beforeEach(() => {
    adapter = stubAdapter()
    setBrokerAdapters({ [STUB_BROKER_ID]: adapter })
    setBrokerApi(forbiddenBrokerApi)
  })

  afterEach(() => {
    resetBrokerAdapters()
    resetBrokerApi()
    resetInternalWatchlistWriter()
    resetTradeGuards()
  })

  it('refuses inherited registry entries as unregistered adapters', () => {
    const registered = {}
    Object.setPrototypeOf(registered, { [STUB_BROKER_ID]: adapter })
    setBrokerAdapters(registered)
    expect(() => brokerAdapterFor(stubBrokerCredential)).toThrow(UnknownBrokerError)
  })

  it('drives the account context, the portfolio guard, and the read tools with no provider code in the path', async () => {
    const context = await loadBrokerageContext({}, stubBrokerCredential)
    expect(context).not.toHaveProperty('accountNumber')
    expect(context).toMatchObject({
      source: STUB_BROKER_ID,
      balances: { netLiquidatingValue: 100_000 },
      positions: [{ symbol: 'SPY' }],
    })

    await expect(assertPortfolioActionAllowed({ DB: unsupportedDatabase() }, {
      kind: 'place_equity_order', symbol: 'SPY', action: 'Buy to Open',
      quantity: 1, limitPrice: 700, priceEffect: 'Debit',
    }, stubBrokerCredential, { accountNumber: 'STUB-1', optionContracts: [] })).resolves.toBeUndefined()

    const history = await readAccountHistory({}, { type: 'transactions' }, stubBrokerCredential)
    expect(history).toMatchObject({ source: STUB_BROKER_ID, totalItemCount: 1, truncated: false })
    expect(history.items).toHaveLength(1)

    const snapshot = await readAccountSnapshot({}, {}, stubBrokerCredential)
    expect(snapshot).toMatchObject({
      source: STUB_BROKER_ID,
      balances: { netLiquidatingValue: 100_000 },
      positions: [{ symbol: 'SPY' }],
    })
    expect(JSON.stringify(snapshot)).not.toContain('STUB-1')

    expect(adapter.calls).toEqual([
      'resolveAccountRef',
      'loadAccountSnapshot',
      // The guard is handed the account placement already resolved; it does not resolve its own.
      'loadAccountSnapshot',
      'resolveAccountRef',
      'readAccountHistory',
      'resolveAccountRef',
      'loadAccountSnapshot',
    ])
  })

  it('passes an account-resolution refusal to the snapshot caller as it passes it to history', async () => {
    const ambiguous = new CallerVisibleError('TastytradeAccount:explicit-account-required')
    setBrokerAdapters({ [STUB_BROKER_ID]: { ...adapter, resolveAccountRef: async () => { throw ambiguous } } })
    // A member with several accounts must be told why, not that the snapshot "could not be loaded".
    await expect(readAccountSnapshot({}, {}, stubBrokerCredential)).rejects.toBe(ambiguous)
    await expect(readAccountHistory({}, { type: 'orders' }, stubBrokerCredential)).rejects.toBe(ambiguous)
  })

  it('names a transport failure as an unloadable snapshot rather than passing its text through', async () => {
    setBrokerAdapters({
      [STUB_BROKER_ID]: { ...adapter, loadAccountSnapshot: async () => { throw new TypeError('fetch failed: secret detail') } },
    })
    await expect(readAccountSnapshot({}, {}, stubBrokerCredential)).rejects.toThrow('The account snapshot could not be loaded.')
  })

  it('fails closed on a broker id no adapter is registered for', async () => {
    expect(() => brokerAdapterFor(brokerCredential)).toThrow(UnknownBrokerError)
    await expect(loadBrokerageContext({}, brokerCredential))
      .rejects.toThrow("No broker adapter is registered for 'tastytrade'.")
    expect(adapter.calls).toEqual([])
  })

  it('fails closed rather than choosing a broker when no credential is presented', async () => {
    await expect(loadBrokerageContext({}, undefined)).rejects.toThrow('No brokerage is connected.')
    expect(adapter.calls).toEqual([])
  })

  it('lists accounts with opaque handles and drives preview, placement, and cancel through a non-tastytrade placement adapter', async () => {
    const store = await migrationStore()
    const scheduled: Array<Promise<unknown>> = []
    const uuidOrderId = 'a1b2c3d4-e5f6-4789-abcd-ef0123456789'
    const resolvedTargets: string[] = []
    const secondaryRef = { accountNumber: 'STUB-IRA', broker: STUB_BROKER_ID }
    const secondaryHandle = await accountKey('STUB-IRA', STUB_BROKER_ID)
    const placementAdapter: BrokerAdapter = {
      ...adapter,
      listAccounts: async () => [
        { accountNumber: 'STUB-1', accountType: 'Individual Margin', broker: STUB_BROKER_ID, marginOrCash: 'Margin' },
        { accountNumber: 'STUB-IRA', accountType: 'Roth IRA', broker: STUB_BROKER_ID, marginOrCash: 'Cash' },
      ],
      placement: {
        dryRunOrder: async (_env, ref) => {
          adapter.calls.push(`dryRunOrder:${ref.accountNumber}`)
          return { buyingPowerChange: '-700.00', buyingPowerEffect: 'Debit', warnings: [] }
        },
        submitOrder: async (_env, ref) => {
          adapter.calls.push(`submitOrder:${ref.accountNumber}`)
          return { id: uuidOrderId, warnings: [] }
        },
      },
      resolveAccountRef: async (_env, _cred, handle) => {
        if (!handle) throw new CallerVisibleError('StubAccount:explicit-account-required')
        if (handle !== secondaryHandle) throw new CallerVisibleError('BrokerAccount:not-found')
        resolvedTargets.push(secondaryRef.accountNumber)
        return secondaryRef
      },
    }
    setBrokerAdapters({ [STUB_BROKER_ID]: placementAdapter })
    setInternalWatchlistWriter({ ensureSymbols: async () => [] })
    setTradeGuards({
      assertOrderMarketSafe: async () => ({ ask: 700, bid: 699, observedAt: new Date().toISOString(), tickSize: 0.01 }),
      assertPortfolioActionAllowed: async () => undefined,
    })

    try {
      const listed = await listBrokerageAccounts(KEYED, stubBrokerCredential)
      expect(listed.source).toBe(STUB_BROKER_ID)
      expect(listed.accounts).toHaveLength(2)
      expect(JSON.stringify(listed)).not.toContain('STUB-1')
      expect(JSON.stringify(listed)).not.toContain('STUB-IRA')
      expect(listed.accounts[1]).toEqual({
        account: secondaryHandle,
        accountType: 'Roth IRA',
        broker: STUB_BROKER_ID,
        marginOrCash: 'Cash',
      })

      const equityOrder = {
        account: secondaryHandle,
        action: 'Buy to Open' as const,
        kind: 'place_equity_order' as const,
        limitPrice: 700,
        priceEffect: 'Debit' as const,
        quantity: 1,
        symbol: 'SPY',
      }

      // Free covers the primary account only, for orders as well as reads.
      const free = { maxAccounts: 1, multiBroker: false }
      const env = { ...KEYED, DB: store.database }
      await expect(previewBrokerageOrder(KEYED, equityOrder, stubBrokerCredential, free)).rejects.toThrow('/pricing')
      await expect(placeBrokerageOrder(env, equityOrder, stubBrokerCredential, () => undefined, free)).rejects.toThrow('/pricing')
      expect(adapter.calls.some((call) => /^(dryRun|submit)Order/.test(call))).toBe(false)

      const preview = await previewBrokerageOrder(KEYED, equityOrder, stubBrokerCredential)
      expect(preview).toMatchObject({ admissible: true, buyingPowerChange: '-700.00', dryRun: true })

      const placed = await placeBrokerageOrder(
        { ...KEYED, DB: store.database },
        equityOrder,
        stubBrokerCredential,
        (task) => { scheduled.push(task) },
      )
      await Promise.all(scheduled)
      expect(placed).toEqual({ detail: `Order #${uuidOrderId} accepted by ${STUB_BROKER_ID}.`, orderId: uuidOrderId })

      const cancelled = await cancelBrokerageOrder(KEYED, uuidOrderId, stubBrokerCredential, secondaryHandle)
      expect(cancelled).toMatchObject({ cancelled: uuidOrderId })
      expect(resolvedTargets).toEqual(['STUB-IRA', 'STUB-IRA', 'STUB-IRA'])
      expect(adapter.calls).toContain('dryRunOrder:STUB-IRA')
      expect(adapter.calls).toContain('submitOrder:STUB-IRA')
      expect(adapter.calls).toContain('cancelOrder')
    } finally {
      store.close()
    }
  })
})

describe('tastytrade multi-account resolution', () => {
  afterEach(() => resetBrokerApi())

  it('resolves a targeted account handle among multiple open accounts and fails closed on unknown handles', async () => {
    const broker = stubBroker()
    broker.listCustomerAccounts.mockResolvedValue([
      { accountNumber: '5WT11111', accountType: 'Individual Margin', marginOrCash: 'Margin' },
      { accountNumber: '5WT22222', accountType: 'Roth IRA', marginOrCash: 'Cash' },
    ])
    setBrokerApi(broker)

    const listed = await listBrokerageAccounts(KEYED, brokerCredential)
    expect(listed.accounts).toHaveLength(2)
    expect(JSON.stringify(listed)).not.toContain('5WT11111')
    expect(JSON.stringify(listed)).not.toContain('5WT22222')

    const iraHandle = listed.accounts[1]!.account
    await expect(tastytradeAdapter.resolveAccountRef(KEYED, brokerCredential, iraHandle))
      .resolves.toEqual({ accountNumber: '5WT22222', broker: 'tastytrade' })
    await expect(tastytradeAdapter.resolveAccountRef(KEYED, brokerCredential, '0'.repeat(64)))
      .rejects.toThrow('BrokerAccount:not-found')
    await expect(tastytradeAdapter.resolveAccountRef(KEYED, brokerCredential, 'not-a-handle'))
      .rejects.toThrow('BrokerAccount:invalid-handle')
  })
})

describe('registered adapters', () => {
  it('registers an adapter under every broker id the header parser accepts', () => {
    for (const broker of BrokerIdSchema.options) {
      expect(brokerAdapterFor({ accessToken: 'token', broker }).id).toBe(broker)
    }
  })
})

describe('tastytrade order history for reconciliation', () => {
  afterEach(() => resetBrokerApi())

  const history = (payload: JsonValue) => {
    const broker = stubBroker()
    broker.tastyRequest.mockResolvedValue(payload)
    setBrokerApi(broker)
    return tastytradeAdapter.readOrderHistory(
      {}, { accountNumber: 'TEST123', broker: 'tastytrade' }, { startDate: '2026-09-01' }, brokerCredential,
    )
  }

  it('treats a short page or a covering total as the whole history', async () => {
    await expect(history({ data: { items: [] } })).resolves.toEqual({ complete: true, orders: [] })
    await expect(history({ data: { items: [] }, pagination: { 'total-items': 0 } }))
      .resolves.toEqual({ complete: true, orders: [] })
    await expect(history({ data: { items: [] }, pagination: { 'total-items': 3 } }))
      .resolves.toEqual({ complete: false, orders: [] })
  })

  it('paginates across page-offset with end-date and deduplicates boundary overlaps', async () => {
    const broker = stubBroker()
    const makeRow = (id: number) => ({
      id,
      legs: [{ action: 'Buy to Open', 'instrument-type': 'Equity', quantity: 1, symbol: 'SPY' }],
      'order-type': 'Limit',
      status: 'Filled',
      'time-in-force': 'Day',
    })
    const page0 = Array.from({ length: 100 }, (_, index) => makeRow(150 - index))
    // Order 51 repeats at the page boundary (shifted during descending pagination).
    const page1 = [makeRow(51), ...Array.from({ length: 50 }, (_, index) => makeRow(50 - index))]
    broker.tastyRequest.mockImplementation(async (_env, path: string) => {
      const params = new URLSearchParams(path.split('?')[1] ?? '')
      expect(params.get('start-date')).toBe('2026-09-01')
      expect(params.get('end-date')).toBe('2026-09-03')
      const offset = Number(params.get('page-offset'))
      if (offset === 0) return { data: { items: page0 }, pagination: { 'total-items': 150 } }
      if (offset === 1) return { data: { items: page1 }, pagination: { 'total-items': 150 } }
      throw new Error(`Unexpected page-offset ${offset}`)
    })
    setBrokerApi(broker)

    const result = await tastytradeAdapter.readOrderHistory(
      {}, { accountNumber: 'TEST123', broker: 'tastytrade' },
      { endDate: '2026-09-03', startDate: '2026-09-01' }, brokerCredential,
    )
    expect(result.complete).toBe(true)
    expect(result.orders).toHaveLength(150)
    expect(result.orders[0]?.id).toBe('150')
    expect(result.orders.at(-1)?.id).toBe('1')
    expect(broker.tastyRequest).toHaveBeenCalledTimes(2)
  })

  it('stays incomplete rather than looping when the broker repeats a full page', async () => {
    const broker = stubBroker()
    const fullPage = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      status: 'Filled',
    }))
    broker.tastyRequest.mockResolvedValue({ data: { items: fullPage } })
    setBrokerApi(broker)

    const result = await tastytradeAdapter.readOrderHistory(
      {}, { accountNumber: 'TEST123', broker: 'tastytrade' }, { startDate: '2026-09-01' }, brokerCredential,
    )
    expect(result.complete).toBe(false)
    expect(result.orders).toHaveLength(100)
    expect(broker.tastyRequest).toHaveBeenCalledTimes(2)
  })

  it('refuses a declared total it cannot read rather than guessing completeness', async () => {
    await expect(history({ data: { items: [] }, pagination: { 'total-items': null } })).rejects.toThrow('invalid response')
    await expect(history({ data: { items: [] }, pagination: { 'total-items': 'many' } })).rejects.toThrow('invalid response')
    await expect(history({ data: { items: [{ id: 1 }] }, pagination: { 'total-items': 0 } })).rejects.toThrow('invalid response')
  })
})
