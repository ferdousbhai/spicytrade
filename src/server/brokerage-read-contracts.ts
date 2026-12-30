import { z } from 'zod'

import { EquityOptionTupleSchema } from '../domain/equity-option'
import { ModelTextEquitySymbolType } from '../domain/instrument'
import {
  BrokerAccountHandleSchema,
  BrokerIdSchema,
  type BrokerAccountSummary,
  type BrokerBalances,
  type BrokerHistoryOrder,
  type BrokerHistoryTransaction,
  type BrokerId,
  type BrokerPosition,
  type BrokerWorkingOrder,
} from '../domain/broker'
import { IsoDateType } from '../domain/iso-date'
import { MAX_QUERY_LENGTH } from './symbol-search'
import { CallerVisibleError } from './caller-visible-error'

// These are model-context budgets, not brokerage or trading policy. Read tools expose
// pagination/truncation so the agent can make another narrow call instead of receiving
// an unbounded account or option-chain payload in one turn.
export const MAX_HISTORY_ITEMS = 50
export const MAX_OPTION_CONTRACTS = 60
/**
 * One history order carries its legs inline, so the row cap alone does not bound a page: this is
 * the per-row share of the same context budget. It is far wider than any order spicytrade builds (at
 * most two legs) and refuses the page rather than truncating a leg list, so an order is never shown
 * with fewer legs than it has.
 */
export const MAX_HISTORY_ORDER_LEGS = 20
// Defaults for an omitted optional input, from the same context budget: a first call returns a
// useful page well inside its ceiling, and the agent pages or widens only when it needs to. The
// history windows are the reads a trader asks first -- a quarter of cash and trade activity, and
// the week of orders a working ticket or a replacement is likely to belong to.
export const DEFAULT_HISTORY_ITEMS = 25
export const DEFAULT_TRANSACTION_HISTORY_DAYS = 90
export const DEFAULT_ORDER_HISTORY_DAYS = 7
export const DEFAULT_SEARCH_RESULTS = 10
// Provider-envelope ceilings are substantially wider than returned context. They reject
// anomalous upstream fan-out before normalization allocates or processes arbitrary rows.
export const MAX_CHAIN_ROWS = 50_000
/**
 * Deliberately wider than an equity symbol: broker history may be filtered by a futures
 * underlying, which tastytrade writes with a leading `/` (`/ES`), or by a share class, which it
 * writes with an inner `/` (`BRK/B`) as the equity grammar does. Equity-only inputs use
 * `EQUITY_SYMBOL_PATTERN`.
 */
export const UNDERLYING_SYMBOL = /^\/?[A-Z0-9.][A-Z0-9./]{0,30}$/

/** The three reader-facing parts of the brokerage snapshot. */
export const ACCOUNT_SNAPSHOT_PARTS = ['balances', 'positions', 'orders'] as const
export type AccountSnapshotPart = (typeof ACCOUNT_SNAPSHOT_PARTS)[number]

export const AccountListReadParameters = z.strictObject({
  broker: BrokerIdSchema.optional(),
})

export type AccountListReadInput = z.infer<typeof AccountListReadParameters>

export type AccountListReadResult = {
  accounts: BrokerAccountSummary[]
  asOf: string
  source: BrokerId | 'multi-broker'
}

export const AccountSnapshotReadParameters = z.strictObject({
  account: BrokerAccountHandleSchema.optional(),
  broker: BrokerIdSchema.optional(),
  include: z.array(z.enum(ACCOUNT_SNAPSHOT_PARTS))
    .min(1)
    .max(ACCOUNT_SNAPSHOT_PARTS.length)
    .refine((parts) => new Set(parts).size === parts.length, 'Name each part once.')
    // Zod has no uniqueness check of its own to publish, so the refinement above is stated to
    // the caller as the JSON Schema keyword the SDK validates every call against.
    .meta({ description: 'Subset of the snapshot.', uniqueItems: true })
    .optional(),
})

export type AccountSnapshotReadInput = z.infer<typeof AccountSnapshotReadParameters>

export type AccountSnapshotReadResult = {
  asOf: string
  balances?: BrokerBalances
  orders?: BrokerWorkingOrder[]
  positions?: BrokerPosition[]
  source: BrokerId
}

export const AccountHistoryReadParameters = z.strictObject({
  account: BrokerAccountHandleSchema.optional(),
  broker: BrokerIdSchema.optional(),
  days: z.number().int().min(0)
    .describe(`Calendar-day lookback. Defaults to ${DEFAULT_TRANSACTION_HISTORY_DAYS} for transactions `
      + `and ${DEFAULT_ORDER_HISTORY_DAYS} for orders.`)
    .optional(),
  limit: z.number().int().min(1).max(MAX_HISTORY_ITEMS)
    .describe(`Maximum rows to return. Defaults to ${DEFAULT_HISTORY_ITEMS}.`)
    .optional(),
  pageOffset: z.number().int().min(0).describe('Zero-based broker page offset. Defaults to 0.').optional(),
  transactionType: z.enum(['Trade', 'Money Movement'])
    .describe('Transactions only: optionally restrict to trades or cash movements.')
    .optional(),
  type: z.enum(['transactions', 'orders']),
  // The pattern is the one bound; a separate maxLength would restate its width and could drift.
  underlyingSymbol: z.string().regex(UNDERLYING_SYMBOL).optional(),
})

export const MarketMetricsReadParameters = z.strictObject({
  symbols: z.array(ModelTextEquitySymbolType).min(1)
    .describe('Ticker symbols; a leading $ cashtag is read as the bare symbol.'),
})

/**
 * The one search query rule, shared by both `search_symbols` tiers and by the signed-in runtime
 * check: the two tools share a name, so an agent must not find one tier accepts a query the other
 * refuses. Printable ASCII, since both the broker path segment and the catalog's LIKE read it as
 * text; and at least one character that is not whitespace, `%` or `_`, because the public route
 * reads `%` and `_` as spaces (`searchableQuery`) and refuses what that leaves empty. A query of
 * only those characters names nothing at the broker either. Nor may it be `.` or `..` alone, even
 * padded with the whitespace the signed-in search trims: `encodeURIComponent` leaves dots as they
 * are, so `/symbols/search/..` is a dot segment that resolves to a different broker path, and its
 * failure read as a broker outage rather than as the caller's query.
 */
const SYMBOL_SEARCH_QUERY_PATTERN = '^(?!\\s*\\.{1,2}\\s*$)(?=.*[^\\s%_])[\\x20-\\x7E]+$'
const SYMBOL_SEARCH_QUERY = new RegExp(SYMBOL_SEARCH_QUERY_PATTERN)

export const SymbolSearchQueryType = z.string().min(1).max(MAX_QUERY_LENGTH).regex(SYMBOL_SEARCH_QUERY)
  .describe('Ticker or company-name fragment.')

/** A query `SymbolSearchQueryType` refuses: the caller's to fix, at either tier, never an outage. */
export class SymbolSearchQueryError extends CallerVisibleError {
  constructor() {
    super('Symbol search query is invalid.')
    this.name = 'SymbolSearchQueryError'
  }
}

/** True when `query` passes `SymbolSearchQueryType`; the runtime twin of the advertised schema. */
export function isSymbolSearchQuery(query: string): boolean {
  return query.length >= 1 && query.length <= MAX_QUERY_LENGTH && SYMBOL_SEARCH_QUERY.test(query)
}

export const SymbolSearchParameters = z.strictObject({
  limit: z.number().int().min(1)
    .describe(`Maximum results to return. Defaults to ${DEFAULT_SEARCH_RESULTS}.`)
    .optional(),
  query: SymbolSearchQueryType,
})

export const OptionContractFindParameters = z.strictObject({
  expiry: IsoDateType.optional(),
  nearStrike: z.number().positive().describe('Target strike; returns the nearest listed contracts.').optional(),
  optionType: z.enum(['C', 'P']).optional(),
  strike: z.number().positive().optional(),
  underlying: ModelTextEquitySymbolType,
})

export const InstrumentQuoteReadParameters = z.strictObject({
  contracts: z.array(EquityOptionTupleSchema).min(1).optional(),
  symbols: z.array(ModelTextEquitySymbolType).min(1).optional(),
})

export type AccountHistoryReadInput = z.infer<typeof AccountHistoryReadParameters>
export type InstrumentQuoteReadInput = z.infer<typeof InstrumentQuoteReadParameters>
export type OptionContractFindInput = z.infer<typeof OptionContractFindParameters>

export type AccountHistoryReadResult = {
  asOf: string
  items: BrokerHistoryOrder[] | BrokerHistoryTransaction[]
  pageOffset: number
  totalItemCount?: number
  truncated: boolean
  source: BrokerId
}

export type CompactMarketMetric = {
  beta?: number
  earningsDate?: string
  earningsEstimated?: boolean
  earningsPerShare?: number
  earningsTimeOfDay?: string
  expectedMove30DayPercent?: number
  historicalVolatility30Day?: number
  impliedHistoricalVolatility30DayDifference?: number
  impliedVolatility30Day?: number
  impliedVolatilityIndex?: number
  impliedVolatilityPercentile?: number
  impliedVolatilityRank?: number
  liquidityRank?: number
  liquidityRating?: number
  liquidityValue?: number
  marketCap?: number
  priceEarningsRatio?: number
  symbol: string
  updatedAt?: string
}

export type MarketMetricsReadResult = {
  asOf: string
  metrics: CompactMarketMetric[]
  missingSymbols: string[]
  source: 'tastytrade'
  volatilityUnit: 'percentage_points'
}

export type SymbolSearchItem = {
  description: string
  hasOptions?: boolean
  instrumentType?: string
  listedMarket?: string
  symbol: string
}

export type SymbolSearchResult = {
  asOf: string
  results: SymbolSearchItem[]
  totalResultCount: number
  truncated: boolean
  source: 'tastytrade'
}

/**
 * A contract row carries only what the caller can act on. The OCC symbol and the DXLink
 * streamer symbol are deliberately absent: every tool that takes a contract takes the tuple
 * (underlying, expiry, strike, type) and resolves those server-side, so returning them was
 * two long strings per row, sixty rows a call, that nothing could be done with.
 * Open interest and volume are the ranking fields; they come from a second market-data
 * read, not the compact chain.
 */
export type CompactOptionContract = {
  expirationDate: string
  isClosingOnly?: boolean
  openInterest?: number
  optionType: 'C' | 'P'
  sharesPerContract: number
  strikePrice: number
  volume?: number
}

type OptionContractFindBase = {
  asOf: string
  source: 'alpaca' | 'tastytrade'
}

export type OptionContractFindResult = OptionContractFindBase & (
  | { contracts: CompactOptionContract[]; mode: 'contracts'; truncated: boolean }
  | { expirationDates: string[]; mode: 'expirations'; truncated: boolean }
)

export type InstrumentQuoteReadResult = {
  asOf: string
  quotes: Array<{
    ask: number
    askSize?: number
    bid: number
    bidSize?: number
    instrumentType: 'Equity' | 'Equity Option'
    mid: number
    observedAt: string
    symbol: string
    underlying?: string
  }>
  source: 'alpaca-market-data' | 'tastytrade-rest-market-data'
}
