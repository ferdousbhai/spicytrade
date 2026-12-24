import { vi } from 'vitest'

import { type AppEnv } from '../src/server/env'
import { type BrokerApi, type StoredPublicMarketSnapshot } from '../src/server/tastytrade'
import { type BrokerCredential } from '../src/server/broker-credential'
import { brokerAccountKey } from '../src/server/broker-account-key'
import {
  BROKER_ORDER_ID,
  type BrokerAccountHistoryPage,
  type BrokerAccountListing,
  type BrokerAccountRef,
  type BrokerAccountSnapshot,
  type BrokerOrderHistoryPage,
  type BrokerOrderRecord,
  type BrokerId,
} from '../src/domain/broker'
import { type BrokerAdapter } from '../src/server/brokers'
import {
  type MarketSnapshot,
  type PublicMarketSnapshot,
  type PublicSymbolLookup,
} from '../src/domain/market'

/** The secret `broker_submissions` keys account numbers with; spread into a test's env. */
export const KEYED = { BETTER_AUTH_SECRET: 'test-secret-that-is-long-enough-32' } satisfies AppEnv

/** The key a submission row carries for `accountNumber`, as the Worker would compute it under `KEYED`. */
export function accountKey(accountNumber: string, broker: string = 'tastytrade'): Promise<string> {
  return brokerAccountKey(KEYED, broker, accountNumber)
}

export const brokerCredential = {
  accessToken: 'member-access-token',
  broker: 'tastytrade',
} satisfies BrokerCredential

/**
 * A broker id no adapter is registered for in production. The cast is deliberate: `BrokerId`
 * is the production union, and a test that registers a stub adapter is the only thing allowed
 * to name an id outside it.
 */
const stubBrokerName: string = 'stub-broker'
// SAFETY: no adapter is registered for this id in production, which is exactly the point —
// the widening is what lets a test register one and prove the lookup is not hard-wired.
export const STUB_BROKER_ID = stubBrokerName as BrokerId

export const stubBrokerCredential = {
  accessToken: 'stub-access-token',
  broker: STUB_BROKER_ID,
} satisfies BrokerCredential

/**
 * The tastytrade `/balances` payload as the provider sends it: strings, kebab-case keys. Shared
 * because the account context and the portfolio guard both read this one shape.
 */
export const tastytradeBalances = {
  'available-trading-funds': '64000',
  'cash-available-to-withdraw': '65000',
  'cash-balance': '65000',
  'day-trading-buying-power': '256000',
  'derivative-buying-power': '64000',
  'equity-buying-power': '128000',
  'net-liquidating-value': '100000',
}

export function stubBrokerGate() {
  const gate = {
    acquire: vi.fn(async () => undefined),
    acquireMutation: vi.fn(async () => 'mutation-token'),
    renewMutation: vi.fn(async (_token: string) => true),
    releaseMutation: vi.fn(async (_token: string) => undefined),
  }
  const namespace = {
    getByName: vi.fn((_name: string) => gate),
  } satisfies NonNullable<AppEnv['BROKER_GATE']>
  return { gate, namespace }
}

export function stubBroker() {
  const renewBrokerMutationLease = vi.fn(async () => undefined)
  const resolveAccountNumber = vi.fn()
  return {
    loadMarketSnapshot: vi.fn(),
    loadPublicMarketSnapshot: vi.fn(),
    renewMarketRefresh: vi.fn<BrokerApi['renewMarketRefresh']>(async () => true),
    lookupPublicMarketSymbol: vi.fn<BrokerApi['lookupPublicMarketSymbol']>(async () => undefined),
    loadQuoteToken: vi.fn(),
    listCustomerAccounts: vi.fn<BrokerApi['listCustomerAccounts']>(async () => []),
    resolveAccountNumber,
    renewBrokerMutationLease,
    tastyRequest: vi.fn(),
    claimMarketRefresh: vi.fn<BrokerApi['claimMarketRefresh']>(async () => true),
    lookupStoredMarketSymbol: vi.fn(async (): Promise<PublicSymbolLookup | undefined> => undefined),
    loadStoredMarketSnapshot: vi.fn(async (): Promise<MarketSnapshot | undefined> => undefined),
    loadStoredPublicMarketSnapshot: vi.fn(async (): Promise<StoredPublicMarketSnapshot | undefined> => undefined),
    refreshPublicMarketSession: vi.fn(async (_env: AppEnv, snapshot: PublicMarketSnapshot) => snapshot),
    releaseMarketRefresh: vi.fn<BrokerApi['releaseMarketRefresh']>(async () => undefined),
    withBrokerMutationLease: vi.fn(async (_env, _accountNumber, operation) => operation({ renew: renewBrokerMutationLease })),
  } satisfies BrokerApi & { renewBrokerMutationLease: typeof renewBrokerMutationLease }
}

const stubSnapshot: BrokerAccountSnapshot = {
  asOf: '2026-09-03T13:00:00.000Z',
  balances: {
    availableTradingFunds: 64_000,
    cashAvailableToWithdraw: 65_000,
    cashBalance: 65_000,
    dayTradingBuyingPower: 256_000,
    derivativeBuyingPower: 64_000,
    equityBuyingPower: 128_000,
    netLiquidatingValue: 100_000,
  },
  orders: [],
  positions: [{
    direction: 'Long', instrumentType: 'Equity', quantity: 10, symbol: 'SPY', underlying: 'SPY',
  }],
}

const stubHistoryPage: BrokerAccountHistoryPage = {
  items: [{
    id: '7',
    occurredAt: '2026-09-02T14:30:00.000Z',
    transactionType: 'Trade',
  }],
  rowCount: 1,
  totalItemCount: 1,
}

/** A whole broker that is not tastytrade, so a test can prove the seam rather than assert it. */
export function stubAdapter(): BrokerAdapter & { calls: string[] } {
  const calls: string[] = []
  const ref: BrokerAccountRef = { accountNumber: 'STUB-1', broker: STUB_BROKER_ID }
  return {
    calls,
    id: STUB_BROKER_ID,
    isValidOrderId: (orderId: string) => BROKER_ORDER_ID.test(orderId),
    cancelOrder: async () => { calls.push('cancelOrder') },
    listAccounts: async (): Promise<BrokerAccountListing[]> => {
      calls.push('listAccounts')
      return [{ ...ref, accountType: 'Individual Margin', marginOrCash: 'Margin' }]
    },
    loadAccountSnapshot: async (): Promise<BrokerAccountSnapshot> => {
      calls.push('loadAccountSnapshot')
      return stubSnapshot
    },
    readAccountHistory: async (): Promise<BrokerAccountHistoryPage> => {
      calls.push('readAccountHistory')
      return stubHistoryPage
    },
    readOrder: async (): Promise<BrokerOrderRecord> => {
      calls.push('readOrder')
      return { editable: false, rejected: false, terminal: false }
    },
    readOrderHistory: async (): Promise<BrokerOrderHistoryPage> => {
      calls.push('readOrderHistory')
      return { complete: true, orders: [] }
    },
    resolveAccountRef: async (): Promise<BrokerAccountRef> => {
      calls.push('resolveAccountRef')
      return ref
    },
    withMutationLease: async (_env, _ref, operation) => {
      calls.push('withMutationLease')
      return operation({ renew: async () => { calls.push('renewLease') } })
    },
  }
}
