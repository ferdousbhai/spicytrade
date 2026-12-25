import { z } from 'zod'

import { type AgentTool } from '../domain/agent-tool'
import {
  BROKER_ORDER_ID,
  BrokerAccountHandleSchema,
  BrokerIdSchema,
} from '../domain/broker'
import { CATALYST_HORIZON_DAYS } from '../domain/catalyst'
import { EquityOptionTupleSchema } from '../domain/equity-option'
import { ModelTextEquitySymbolType } from '../domain/instrument'
import { IsoDateType } from '../domain/iso-date'
import { THESIS_STATUSES, ThesisSlugSchema } from '../domain/thesis'
import { textResult } from './agent-tool-result'
import { type AccountAccessLimits } from './brokerage-context'
import {
  ACCOUNT_SNAPSHOT_PARTS,
  DEFAULT_HISTORY_ITEMS,
  DEFAULT_ORDER_HISTORY_DAYS,
  DEFAULT_TRANSACTION_HISTORY_DAYS,
  MAX_HISTORY_ITEMS,
  UNDERLYING_SYMBOL,
  type AccountSnapshotPart,
} from './brokerage-read-contracts'
import {
  findOptionContracts,
  listBrokerageAccounts,
  readAccountHistory,
  readAccountSnapshot,
  readInstrumentQuotes,
  readMarketMetrics,
} from './brokerage-read-tools'
import { reconcileUnknownBrokerageAction } from './brokerage-reconciliation'
import { CallerVisibleError } from './caller-visible-error'
import { FIND_OPTION_CONTRACTS_MODES } from './doctrine'
import { type AppEnv } from './env'
import {
  PriceHistoryReadParameters,
  STUDY_ALIGNMENT_NOTE,
} from './market-research-contracts'
import { createYahooPriceHistoryProvider, readPriceHistory } from './market-research-tools'
import { type BrokerCredentialSource } from './multi-broker-credentials'
import { readExactOptionGreeks } from './option-greeks-tool'
import { cancelBrokerageOrder } from './order-placement'
import { readPublicQuotesAndMetrics } from './public-market-tools'
import { type BackgroundScheduler } from './public-snapshot-cache'
import { readCatalysts, readDailyBriefState, readThesesState } from './research-read-tools'
import { readOrRefreshSecFilings, readOrRefreshSecFundamentals } from './sec-edgar'
import { tickerSymbolArgument, tickerSymbolsArgument } from './ticker-arguments'
import { readOwnerWatchlist, readPublicWatchlistIndex } from './watchlist-tool'
import { yahooFinance } from './yahoo-finance-client'
import { readOrRefreshYahooPositioning } from './yahoo-positioning'

const MARKET_PARTS = ['quotes', 'metrics', 'history'] as const
type MarketPart = (typeof MARKET_PARTS)[number]

const MAX_HISTORY_SYMBOLS_PER_CALL = 5

const MarketHistoryOptionsSchema = PriceHistoryReadParameters.omit({ symbol: true })

const PublicMarketReadParameters = z.strictObject({
  history: MarketHistoryOptionsSchema
    .describe('Optional Yahoo price history window and studies; implies include: "history".')
    .optional(),
  include: z.array(z.enum(MARKET_PARTS))
    .min(1)
    .max(MARKET_PARTS.length)
    .refine((parts) => new Set(parts).size === parts.length, 'Name each part once.')
    .meta({ description: 'Market sections to read. Defaults to ["quotes", "metrics"].', uniqueItems: true })
    .optional(),
  symbols: z.array(ModelTextEquitySymbolType)
    .min(1)
    .describe('Equity or ETF ticker symbols; a leading $ cashtag is read as the bare symbol.'),
})

const LiveMarketReadParameters = z.strictObject({
  contracts: z.array(EquityOptionTupleSchema)
    .min(1)
    .describe('Exact option tuples for live broker bid/ask/mid quotes.')
    .optional(),
  history: MarketHistoryOptionsSchema
    .describe('Optional Yahoo price history window and studies; implies include: "history".')
    .optional(),
  include: z.array(z.enum(MARKET_PARTS))
    .min(1)
    .max(MARKET_PARTS.length)
    .refine((parts) => new Set(parts).size === parts.length, 'Name each part once.')
    .meta({ description: 'Market sections to read. Defaults to ["quotes", "metrics"] for symbols, or ["quotes"] for contracts only.', uniqueItems: true })
    .optional(),
  symbols: z.array(ModelTextEquitySymbolType)
    .min(1)
    .describe('Equity or ETF ticker symbols; a leading $ cashtag is read as the bare symbol.')
    .optional(),
})

function resolveMarketParts(
  include: readonly MarketPart[] | undefined,
  hasHistoryOptions: boolean,
  hasSymbols: boolean,
): readonly MarketPart[] {
  if (include) {
    return hasHistoryOptions && !include.includes('history')
      ? [...include, 'history']
      : include
  }
  if (!hasSymbols) return ['quotes']
  return hasHistoryOptions ? ['quotes', 'metrics', 'history'] : ['quotes', 'metrics']
}

async function readHistories(
  symbols: readonly string[],
  historyOptions: z.infer<typeof MarketHistoryOptionsSchema> | undefined,
) {
  if (symbols.length > MAX_HISTORY_SYMBOLS_PER_CALL) {
    throw new CallerVisibleError(`Price history supports at most ${MAX_HISTORY_SYMBOLS_PER_CALL} symbols per call.`)
  }
  const provider = createYahooPriceHistoryProvider(yahooFinance)
  return Promise.all(symbols.map((symbol) => readPriceHistory({ ...historyOptions, symbol }, provider)))
}

/** Public-tier market read: snapshot quotes, snapshot IV metrics, and Yahoo adjusted history/studies. */
export function createPublicMarketTool(
  env: AppEnv,
  schedule: BackgroundScheduler,
): AgentTool<typeof PublicMarketReadParameters> {
  return {
    description: 'Read public snapshot quotes (refreshed about once a minute, no bid/ask), implied volatility metrics '
      + '(IV rank, percentile, 30-day expected move), and dividend-adjusted Yahoo price history with optional technical '
      + `studies (SMA, EMA, RSI, MACD, BBANDS). ${STUDY_ALIGNMENT_NOTE} Informational market data only; not financial advice.`,
    execute: async (params) => {
      const symbols = tickerSymbolsArgument(params.symbols)
      const parts = resolveMarketParts(params.include, params.history !== undefined, true)
      const wantSnapshot = parts.includes('quotes') || parts.includes('metrics')
      const wantHistory = parts.includes('history')
      const [snapshot, history] = await Promise.all([
        wantSnapshot ? readPublicQuotesAndMetrics(env, schedule, symbols) : undefined,
        wantHistory ? readHistories(symbols, params.history) : undefined,
      ])
      return textResult({
        asOf: snapshot?.asOf ?? new Date().toISOString(),
        history,
        metrics: snapshot && parts.includes('metrics') ? snapshot.metrics : undefined,
        note: snapshot?.note,
        quotes: snapshot && parts.includes('quotes') ? snapshot.quotes : undefined,
        source: snapshot ? snapshot.source : 'yahoo-finance-chart',
      })
    },
    name: 'read_market',
    parameters: PublicMarketReadParameters,
  }
}

/** Signed-in / brokerage-tier market read: live broker quotes (equities & options), broker IV metrics, and Yahoo history. */
export function createLiveMarketTool(env: AppEnv): AgentTool<typeof LiveMarketReadParameters> {
  return {
    description: 'Read live broker bid/ask/mid quotes (equities or option tuples), IV/liquidity/beta/valuation/earnings '
      + 'metrics (IV in percentage points), and dividend-adjusted Yahoo price history with optional technical studies '
      + `(SMA, EMA, RSI, MACD, BBANDS). ${STUDY_ALIGNMENT_NOTE} Informational market data only; not financial advice.`,
    execute: async (params) => {
      const symbols = params.symbols ? tickerSymbolsArgument(params.symbols) : []
      const contracts = params.contracts ?? []
      if (!symbols.length && !contracts.length) {
        throw new CallerVisibleError('Provide at least one symbol or option contract.')
      }
      const parts = resolveMarketParts(params.include, params.history !== undefined, symbols.length > 0)
      if (!symbols.length && (parts.includes('metrics') || parts.includes('history'))) {
        throw new CallerVisibleError('Metrics and price history require at least one equity symbol.')
      }
      const [quotes, metrics, history] = await Promise.all([
        parts.includes('quotes')
          ? readInstrumentQuotes(env, {
            contracts: contracts.length ? contracts : undefined,
            symbols: symbols.length ? symbols : undefined,
          })
          : undefined,
        parts.includes('metrics') && symbols.length ? readMarketMetrics(env, symbols) : undefined,
        parts.includes('history') && symbols.length ? readHistories(symbols, params.history) : undefined,
      ])
      return textResult({
        asOf: quotes?.asOf ?? metrics?.asOf ?? new Date().toISOString(),
        history,
        metrics: metrics?.metrics,
        missingSymbols: metrics?.missingSymbols,
        quotes: quotes?.quotes,
        source: quotes?.source ?? metrics?.source ?? 'yahoo-finance-chart',
        volatilityUnit: metrics?.volatilityUnit,
      })
    },
    name: 'read_market',
    parameters: LiveMarketReadParameters,
  }
}

const RESEARCH_PARTS = ['fundamentals', 'filings', 'positioning', 'catalysts'] as const
type ResearchPart = (typeof RESEARCH_PARTS)[number]

const ResearchSymbolParameters = z.strictObject({
  horizonDays: z.number().int().min(1).max(CATALYST_HORIZON_DAYS)
    .describe(`Catalyst lookahead in calendar days; default and maximum ${CATALYST_HORIZON_DAYS}.`)
    .optional(),
  include: z.array(z.enum(RESEARCH_PARTS))
    .min(1)
    .max(RESEARCH_PARTS.length)
    .refine((parts) => new Set(parts).size === parts.length, 'Name each section once.')
    .meta({ description: 'Research sections to return. Defaults to all four.', uniqueItems: true })
    .optional(),
  symbol: ModelTextEquitySymbolType.describe('US equity or ADR ticker symbol, e.g. CHWY, NVDA, or BRK/B.'),
})

async function readFundamentalsSection(db: D1Database, symbol: string, now: Date) {
  const sec = await readOrRefreshSecFundamentals(db, symbol, now)
  if (sec.status === 'ready' && sec.data) {
    return { fetchedAt: sec.fetchedAt, fundamentals: sec.data, status: sec.status }
  }
  if (sec.status === 'unavailable') {
    const yahoo = await readOrRefreshYahooPositioning(db, symbol, { includeAdrFinancials: true, now })
    if (yahoo.data?.adrQuarterly?.length) {
      return {
        adrQuarterly: yahoo.data.adrQuarterly,
        fetchedAt: yahoo.fetchedAt,
        provider: yahoo.data.provider,
        secStatus: sec.status,
        status: 'ready',
      }
    }
  }
  return { fetchedAt: sec.fetchedAt, fundamentals: null, status: sec.status }
}

/** Consolidated per-symbol DD tool: SEC fundamentals, SEC filings, short/insider positioning, and catalysts. */
export function createResearchSymbolTool(env: AppEnv): AgentTool<typeof ResearchSymbolParameters> {
  return {
    description: 'Read SEC EDGAR quarterly/annual financials (revenue, margins, FCF, cash, debt, dilution), '
      + 'primary SEC filings (10-K, 10-Q, 8-K, 13D/G, S-3, Form 4), short interest and insider/institutional '
      + 'positioning, and upcoming catalyst calendar (excludes dividends) for one equity symbol. '
      + 'Independent research data only; not paid by issuers and not financial advice.',
    execute: async (params) => {
      if (!env.DB) throw new CallerVisibleError('Research data is unavailable.')
      const db = env.DB
      const symbol = tickerSymbolArgument(params.symbol, 'symbol')
      const parts: readonly ResearchPart[] = params.include ?? RESEARCH_PARTS
      const now = new Date()
      const [fundamentals, filings, positioning, catalysts] = await Promise.all([
        parts.includes('fundamentals') ? readFundamentalsSection(db, symbol, now) : undefined,
        parts.includes('filings') ? readOrRefreshSecFilings(db, symbol, now) : undefined,
        parts.includes('positioning') ? readOrRefreshYahooPositioning(db, symbol, { now }) : undefined,
        parts.includes('catalysts') ? readCatalysts(env, [symbol], params.horizonDays, now) : undefined,
      ])
      return textResult({
        catalysts,
        fetchedAt: now.toISOString(),
        filings: filings ? { data: filings.data, fetchedAt: filings.fetchedAt, status: filings.status } : undefined,
        fundamentals,
        positioning: positioning ? { data: positioning.data, fetchedAt: positioning.fetchedAt, status: positioning.status } : undefined,
        symbol,
      })
    },
    name: 'research_symbol',
    parameters: ResearchSymbolParameters,
  }
}

const BRIEF_VIEWS = ['daily', 'theses', 'watchlist'] as const

const BriefReadParameters = z.strictObject({
  before: IsoDateType.describe('For view "daily": return the issue published before this market date (YYYY-MM-DD).').optional(),
  slug: ThesisSlugSchema.describe('For view "theses": one thesis slug, e.g. chwy-2026-12-17.').optional(),
  status: z.enum([...THESIS_STATUSES, 'all'])
    .describe('For view "theses": lifecycle status filter (active by default).')
    .optional(),
  symbol: ModelTextEquitySymbolType
    .describe('For view "theses": filter by equity ticker.')
    .optional(),
  view: z.enum(BRIEF_VIEWS)
    .describe('Which research view to read: "daily" (default), "theses", or "watchlist".')
    .optional(),
})

const OwnerBriefReadParameters = z.strictObject({
  before: IsoDateType.describe('For view "daily": return the issue published before this market date (YYYY-MM-DD).').optional(),
  slug: ThesisSlugSchema.describe('For view "theses": one thesis slug, e.g. chwy-2026-12-17.').optional(),
  status: z.enum([...THESIS_STATUSES, 'all'])
    .describe('For view "theses": lifecycle status filter (active by default).')
    .optional(),
  symbol: ModelTextEquitySymbolType
    .describe('For view "theses": filter by equity ticker. For view "watchlist" (owner): return retained provenance.')
    .optional(),
  view: z.enum(BRIEF_VIEWS)
    .describe('Which research view to read: "daily" (default), "theses", or "watchlist".')
    .optional(),
})

/** Consolidated brief, durable theses, and tracked watchlist reader. */
export function createBriefReadTool(
  env: AppEnv,
  isOwner: boolean,
): AgentTool<typeof BriefReadParameters> {
  return {
    description: isOwner
      ? 'Read the daily options DD brief (view: "daily"), durable DD theses and watching setups (view: "theses"), '
        + 'or the private watchlist with optional symbol provenance (view: "watchlist"). '
        + 'Independent model-written market research; not paid by issuers, not a live quote, and not financial advice.'
      : 'Read the daily options DD brief (view: "daily"), durable DD theses and watching setups (view: "theses"), '
        + 'or the alphabetized tracked symbol universe (view: "watchlist"). '
        + 'Independent model-written market research; not paid by issuers, not a live quote, and not financial advice.',
    execute: async (params) => {
      const view = params.view ?? 'daily'
      if (view === 'daily') {
        return textResult(await readDailyBriefState(env, params.before))
      }
      if (view === 'theses') {
        return textResult(await readThesesState(env, {
          slug: params.slug,
          status: params.status,
          symbol: params.symbol,
        }))
      }
      if (!isOwner) {
        if (params.symbol !== undefined) {
          throw new CallerVisibleError('Watchlist provenance is unavailable.')
        }
        return textResult(await readPublicWatchlistIndex(env))
      }
      const ownerSymbol = params.symbol ? tickerSymbolArgument(params.symbol, 'symbol') : undefined
      return textResult(await readOwnerWatchlist(env, ownerSymbol))
    },
    name: 'read_brief',
    parameters: isOwner ? OwnerBriefReadParameters : BriefReadParameters,
  }
}

const OptionsReadParameters = z.strictObject({
  contracts: z.array(EquityOptionTupleSchema)
    .min(1)
    .describe('Exact option tuples to read live broker IV and Greeks for.')
    .optional(),
  expiry: IsoDateType.describe('Filter option chain discovery to one expiration date (YYYY-MM-DD).').optional(),
  nearStrike: z.number().positive().describe('Target strike; returns nearest listed contracts.').optional(),
  optionType: z.enum(['C', 'P']).optional(),
  strike: z.number().positive().describe('Exact strike filter.').optional(),
  underlying: ModelTextEquitySymbolType.describe('Underlying ticker for expiration or contract discovery.').optional(),
})

/** Consolidated option chain discovery + live DXLink option Greeks tool. */
export function createOptionsReadTool(env: AppEnv): AgentTool<typeof OptionsReadParameters> {
  return {
    description: `Discover option expirations and active standard contracts (open interest and volume) for an underlying, `
      + `and read live broker IV and Greeks for exact option tuples. ${FIND_OPTION_CONTRACTS_MODES} `
      + 'Informational market data only; not financial advice.',
    execute: async (params) => {
      if (params.underlying === undefined && params.contracts === undefined) {
        throw new CallerVisibleError('Provide underlying for chain discovery or contracts for live Greeks.')
      }
      const underlying = params.underlying ? tickerSymbolArgument(params.underlying, 'underlying') : undefined
      const [chain, greeks] = await Promise.all([
        underlying
          ? findOptionContracts(env, {
            expiry: params.expiry,
            nearStrike: params.nearStrike,
            optionType: params.optionType,
            strike: params.strike,
            underlying,
          })
          : undefined,
        params.contracts ? readExactOptionGreeks(env, { contracts: params.contracts }) : undefined,
      ])
      if (chain && !greeks) return textResult(chain)
      if (greeks && !chain) return textResult(greeks)
      return textResult({ chain, greeks })
    },
    name: 'read_options',
    parameters: OptionsReadParameters,
  }
}

const ACCOUNT_READ_PARTS = ['accounts', 'balances', 'positions', 'orders', 'history'] as const
type AccountReadPart = (typeof ACCOUNT_READ_PARTS)[number]

const AccountHistoryOptionsSchema = z.strictObject({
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
  underlyingSymbol: z.string().regex(UNDERLYING_SYMBOL).optional(),
})

const AccountReadParameters = z.strictObject({
  account: BrokerAccountHandleSchema.optional(),
  broker: BrokerIdSchema.optional(),
  history: AccountHistoryOptionsSchema
    .describe('History query (type: "transactions" or "orders"); implies include: "history".')
    .optional(),
  include: z.array(z.enum(ACCOUNT_READ_PARTS))
    .min(1)
    .max(ACCOUNT_READ_PARTS.length)
    .refine((parts) => new Set(parts).size === parts.length, 'Name each part once.')
    .meta({ description: 'Account sections to read. Defaults to ["balances", "positions", "orders"].', uniqueItems: true })
    .optional(),
})

/** Consolidated brokerage account reader: opaque account handles, snapshot, and order/trade history. */
export function createAccountReadTool(
  env: AppEnv,
  credentials: BrokerCredentialSource,
  limits?: AccountAccessLimits,
): AgentTool<typeof AccountReadParameters> {
  return {
    description: 'Read connected brokerage accounts (opaque handles), current balances, positions, working orders, '
      + 'and broker order/transaction history. Defaults to balances, positions, and working orders.',
    execute: async (params) => {
      const now = new Date()
      const parts: readonly AccountReadPart[] = params.include
        ? (params.history && !params.include.includes('history') ? [...params.include, 'history'] : params.include)
        : (params.history ? ['history'] : ACCOUNT_SNAPSHOT_PARTS)

      const wantAccounts = parts.includes('accounts')
      const snapshotParts = parts.filter((part): part is AccountSnapshotPart => (
        part === 'balances' || part === 'positions' || part === 'orders'
      ))
      const wantHistory = parts.includes('history')
      const historyInput = wantHistory ? (params.history ?? { type: 'orders' as const }) : undefined

      const [accountList, snapshot, history] = await Promise.all([
        wantAccounts ? listBrokerageAccounts(env, credentials, { broker: params.broker }, now, limits) : undefined,
        snapshotParts.length
          ? readAccountSnapshot(env, {
            account: params.account,
            broker: params.broker,
            include: snapshotParts,
          }, credentials, limits)
          : undefined,
        historyInput
          ? readAccountHistory(env, {
            ...historyInput,
            account: params.account,
            broker: params.broker,
          }, credentials, now, limits)
          : undefined,
      ])

      if (accountList && !snapshot && !history) return textResult(accountList)
      if (snapshot && !accountList && !history) return textResult(snapshot)
      if (history && !accountList && !snapshot) return textResult(history)

      return textResult({
        accounts: accountList?.accounts,
        asOf: snapshot?.asOf ?? history?.asOf ?? accountList?.asOf ?? now.toISOString(),
        balances: snapshot?.balances,
        history,
        orders: snapshot?.orders,
        positions: snapshot?.positions,
        source: snapshot?.source ?? history?.source ?? accountList?.source,
      })
    },
    name: 'read_account',
    parameters: AccountReadParameters,
  }
}

const CancelOrderActionSchema = z.strictObject({
  account: BrokerAccountHandleSchema.optional(),
  action: z.literal('cancel'),
  broker: BrokerIdSchema.optional(),
  orderId: z.string().regex(BROKER_ORDER_ID),
})

const ReconcileOrderActionSchema = z.strictObject({
  account: BrokerAccountHandleSchema.optional(),
  action: z.literal('reconcile'),
  broker: BrokerIdSchema.optional(),
})

export const ManageOrderParameters = z.discriminatedUnion('action', [
  CancelOrderActionSchema,
  ReconcileOrderActionSchema,
])

/** Consolidated order management tool: cancel one working order or reconcile a quarantined submission. */
export function createManageOrderTool(
  env: AppEnv,
  credentials: BrokerCredentialSource,
): AgentTool<typeof ManageOrderParameters> {
  return {
    description: 'Cancel one working order by broker order ID (action: "cancel") or reconcile a quarantined '
      + 'order submission against live broker order history (action: "reconcile").',
    execute: async (params) => {
      const parsed = ManageOrderParameters.parse(params)
      if (parsed.action === 'cancel') {
        return textResult(await cancelBrokerageOrder(env, parsed.orderId, credentials, parsed.account, parsed.broker))
      }
      return textResult(await reconcileUnknownBrokerageAction(env, credentials, parsed.account, parsed.broker))
    },
    name: 'manage_order',
    parameters: ManageOrderParameters,
  }
}
