import { z } from 'zod'

import { errorName, toError } from '../domain/failure'
import {
  MAX_INSIDER_TRANSACTIONS,
  MAX_QUARTERLY_PERIODS,
  YahooPositioningPayloadSchema,
  type FinancialPeriod,
  type ForwardEstimate,
  type InsiderTransaction,
  type ResearchPanelStatus,
  type YahooPositioningPayload,
} from '../domain/fundamentals'
import { EquitySymbolSchema } from '../domain/instrument'
import { addDays, isValidIsoDate } from '../domain/iso-date'
import { DD_FAILED_RETRY_MS, DD_REFRESH_RUN_BUDGET_MS } from './sec-edgar'
import { boundedYahooFetch } from './yahoo-finance-transport'

/*
 * Yahoo Finance positioning & ADR fundamentals client + D1 cache (`yahoo_positioning`).
 *
 * Supplies short interest, insider/institutional ownership, valuation multiples, forward
 * consensus estimates, recent Form 4 insider transactions, and (for non-US ADRs absent from
 * SEC US-GAAP XBRL) quarterly financial statements via `fundamentalsTimeSeries`.
 *
 * Loaded lazily on first use so ordinary Worker requests never parse yahoo-finance2 on cold start.
 */

export const YAHOO_POSITIONING_TTL_MS = 12 * 60 * 60_000
const YAHOO_DELAY_NOTE = 'Delayed market, insider, and bi-monthly short-interest snapshot via Yahoo Finance'

const StoredPositioningRowSchema = z.object({
  failed_at: z.string().nullable(),
  fetched_at: z.string(),
  payload_json: z.string().nullable(),
  status: z.enum(['running', 'complete', 'unavailable', 'failed']),
})

export type YahooQuoteSummaryInput = z.infer<typeof QuoteSummaryApiSchema>
export type YahooFundamentalsRowInput = z.infer<typeof FundamentalsRowSchema>

type YahooPositioningClient = {
  fundamentalsTimeSeries(
    symbol: string,
    options: { module: 'all'; period1: string; period2: string; type: 'quarterly' },
  ): Promise<YahooFundamentalsRowInput[]>
  quoteSummary(
    symbol: string,
    options: {
      modules: Array<
        | 'defaultKeyStatistics'
        | 'earningsTrend'
        | 'financialData'
        | 'insiderTransactions'
        | 'majorHoldersBreakdown'
        | 'summaryDetail'
      >
    },
  ): Promise<YahooQuoteSummaryInput>
}

let cachedClient: Promise<YahooPositioningClient> | undefined

async function buildClient(): Promise<YahooPositioningClient> {
  try {
    const [
      { default: createYahooFinance },
      { default: quoteSummary },
      { default: fundamentalsTimeSeries },
    ] = await Promise.all([
      import('yahoo-finance2/createYahooFinance'),
      import('yahoo-finance2/modules/quoteSummary'),
      import('yahoo-finance2/modules/fundamentalsTimeSeries'),
    ])
    const PositioningYahooFinance = createYahooFinance({
      modules: { fundamentalsTimeSeries, quoteSummary },
    })
    const instance = new PositioningYahooFinance({
      fetch: boundedYahooFetch(),
      queue: { concurrency: 2 },
      suppressNotices: ['yahooSurvey'],
      validation: { logErrors: false, logOptionsErrors: false },
      versionCheck: false,
    })
    return {
      fundamentalsTimeSeries: async (symbol, options) => {
        const result = await instance.fundamentalsTimeSeries(symbol, options)
        const parsed = z.array(FundamentalsRowSchema).safeParse(result)
        return parsed.success ? parsed.data : []
      },
      quoteSummary: async (symbol, options) => {
        const result = await instance.quoteSummary(symbol, options)
        return QuoteSummaryApiSchema.parse(result)
      },
    }
  } catch (error) {
    cachedClient = undefined
    throw error
  }
}

function loadClient(): Promise<YahooPositioningClient> {
  cachedClient ??= buildClient()
  return cachedClient
}

function yahooSymbol(symbol: string): string {
  return symbol.replaceAll('/', '-')
}

const FiniteNum = z.number().finite().nullable().optional()
const DateLike = z.union([z.date(), z.string(), z.number()]).nullable().optional()
/** yahoo-finance2 wraps `sharesShortPriorMonth` (a share count) in a Unix-seconds Date object. */
const SharesOrYahooDate = z.union([z.number().finite(), z.date()]).nullable().optional()
const OptionalText = z.string().nullable().optional()

const QuoteSummaryApiSchema = z.object({
  defaultKeyStatistics: z.object({
    beta: FiniteNum,
    dateShortInterest: DateLike,
    enterpriseToEbitda: FiniteNum,
    enterpriseToRevenue: FiniteNum,
    enterpriseValue: FiniteNum,
    forwardPE: FiniteNum,
    heldPercentInsiders: FiniteNum,
    heldPercentInstitutions: FiniteNum,
    priceToBook: FiniteNum,
    sharesShort: FiniteNum,
    sharesShortPriorMonth: SharesOrYahooDate,
    shortPercentOfFloat: FiniteNum,
    shortRatio: FiniteNum,
  }).nullable().optional(),
  earningsTrend: z.object({
    trend: z.array(z.object({
      earningsEstimate: z.object({
        avg: FiniteNum,
        growth: FiniteNum,
        numberOfAnalysts: FiniteNum,
      }).nullable().optional(),
      endDate: DateLike,
      period: OptionalText,
      revenueEstimate: z.object({
        avg: FiniteNum,
        growth: FiniteNum,
        numberOfAnalysts: FiniteNum,
      }).nullable().optional(),
    })).nullable().optional(),
  }).nullable().optional(),
  financialData: z.object({
    totalCash: FiniteNum,
    totalDebt: FiniteNum,
  }).nullable().optional(),
  insiderTransactions: z.object({
    transactions: z.array(z.object({
      filerName: OptionalText,
      filerRelation: OptionalText,
      shares: FiniteNum,
      startDate: DateLike,
      transactionText: OptionalText,
      value: FiniteNum,
    })).nullable().optional(),
  }).nullable().optional(),
  majorHoldersBreakdown: z.object({
    insidersPercentHeld: FiniteNum,
    institutionsPercentHeld: FiniteNum,
  }).nullable().optional(),
  summaryDetail: z.object({
    beta: FiniteNum,
    forwardPE: FiniteNum,
    trailingPE: FiniteNum,
  }).nullable().optional(),
})

const FundamentalsRowSchema = z.object({
  capitalExpenditure: FiniteNum,
  cashAndCashEquivalents: FiniteNum,
  cashCashEquivalentsAndShortTermInvestments: FiniteNum,
  date: DateLike,
  dilutedAverageShares: FiniteNum,
  freeCashFlow: FiniteNum,
  grossProfit: FiniteNum,
  netIncome: FiniteNum,
  operatingCashFlow: FiniteNum,
  operatingIncome: FiniteNum,
  totalDebt: FiniteNum,
  totalRevenue: FiniteNum,
})

function toIsoDate(value: Date | string | number | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined
  if (value instanceof Date) {
    const iso = value.toISOString().slice(0, 10)
    return isValidIsoDate(iso) ? iso : undefined
  }
  if (Number.isFinite(value)) {
    const ms = Number(value) < 1e12 ? Number(value) * 1000 : Number(value)
    const iso = new Date(ms).toISOString().slice(0, 10)
    return isValidIsoDate(iso) ? iso : undefined
  }
  const str = String(value).slice(0, 10)
  return isValidIsoDate(str) ? str : undefined
}

function finite(value: number | null | undefined): number | undefined {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : undefined
}

function roundOne(value: number): number {
  return Math.round(value * 10) / 10
}

function roundTwo(value: number): number {
  return Math.round(value * 100) / 100
}

function ratioToPercent(value: number | null | undefined): number | undefined {
  const num = finite(value)
  return num === undefined ? undefined : roundTwo(num * 100)
}

function classifyInsiderText(text: string): InsiderTransaction['kind'] {
  const lower = text.toLowerCase()
  if (lower.includes('sale') || lower.includes('sold') || lower.includes('sell')) return 'sale'
  if (lower.includes('purchase') || lower.includes('bought') || lower.includes('buy')) return 'buy'
  return 'other'
}

function yahooSharesCount(value: number | Date | null | undefined): number | undefined {
  if (value instanceof Date) {
    const count = Math.round(value.getTime() / 1000)
    return Number.isFinite(count) && count >= 0 ? count : undefined
  }
  return finite(value)
}

/** Pure normalizer from Yahoo `quoteSummary` (and optional `fundamentalsTimeSeries`) into D1 shape. */
export function parseYahooPositioning(
  rawSummary: YahooQuoteSummaryInput,
  rawAdrSeries?: readonly YahooFundamentalsRowInput[],
): YahooPositioningPayload | null {
  const parsed = QuoteSummaryApiSchema.safeParse(rawSummary)
  if (!parsed.success) return null
  const { defaultKeyStatistics: stats, earningsTrend, insiderTransactions, majorHoldersBreakdown: holders, summaryDetail } = parsed.data

  const shortInterest: YahooPositioningPayload['shortInterest'] = {}
  const spf = ratioToPercent(stats?.shortPercentOfFloat)
  const sr = finite(stats?.shortRatio)
  const ss = finite(stats?.sharesShort)
  const ssp = yahooSharesCount(stats?.sharesShortPriorMonth)
  const sDate = toIsoDate(stats?.dateShortInterest)
  if (spf !== undefined && spf >= 0) shortInterest.shortPercentOfFloat = spf
  if (sr !== undefined && sr >= 0) shortInterest.shortRatioDays = roundTwo(sr)
  if (ss !== undefined && ss >= 0) shortInterest.sharesShort = Math.round(ss)
  if (ssp !== undefined && ssp >= 0) shortInterest.sharesShortPriorMonth = Math.round(ssp)
  if (ss !== undefined && ssp !== undefined && ssp > 0) {
    shortInterest.shortChangePercent = roundOne(((ss - ssp) / ssp) * 100)
  }
  if (sDate) shortInterest.dateShortInterest = sDate

  const ownership: YahooPositioningPayload['ownership'] = {}
  const insidersPct = ratioToPercent(holders?.insidersPercentHeld ?? stats?.heldPercentInsiders)
  const instPct = ratioToPercent(holders?.institutionsPercentHeld ?? stats?.heldPercentInstitutions)
  if (insidersPct !== undefined) ownership.heldPercentInsiders = insidersPct
  if (instPct !== undefined) ownership.heldPercentInstitutions = instPct

  const valuation: YahooPositioningPayload['valuation'] = {}
  const ev = finite(stats?.enterpriseValue)
  const evEbitda = finite(stats?.enterpriseToEbitda)
  const evRev = finite(stats?.enterpriseToRevenue)
  const fpe = finite(stats?.forwardPE ?? summaryDetail?.forwardPE)
  const tpe = finite(summaryDetail?.trailingPE)
  const ptb = finite(stats?.priceToBook)
  const beta = finite(stats?.beta ?? summaryDetail?.beta)
  if (ev !== undefined) valuation.enterpriseValue = Math.round(ev)
  if (evEbitda !== undefined) valuation.enterpriseToEbitda = roundTwo(evEbitda)
  if (evRev !== undefined) valuation.enterpriseToRevenue = roundTwo(evRev)
  if (fpe !== undefined) valuation.forwardPE = roundTwo(fpe)
  if (tpe !== undefined) valuation.trailingPE = roundTwo(tpe)
  if (ptb !== undefined) valuation.priceToBook = roundTwo(ptb)
  if (beta !== undefined) valuation.beta = roundTwo(beta)

  const estimates: ForwardEstimate[] = []
  for (const row of (earningsTrend?.trend ?? []).slice(0, 6)) {
    const period = row.period?.trim()
    if (!period) continue
    const item: ForwardEstimate = { period: period.slice(0, 16) }
    const endDate = toIsoDate(row.endDate)
    const revAvg = finite(row.revenueEstimate?.avg)
    const revGrowth = ratioToPercent(row.revenueEstimate?.growth)
    const epsAvg = finite(row.earningsEstimate?.avg)
    const epsGrowth = ratioToPercent(row.earningsEstimate?.growth)
    const analysts = finite(row.earningsEstimate?.numberOfAnalysts ?? row.revenueEstimate?.numberOfAnalysts)
    if (endDate) item.endDate = endDate
    if (revAvg !== undefined) item.revenueEstimate = Math.round(revAvg)
    if (revGrowth !== undefined) item.revenueGrowthPercent = revGrowth
    if (epsAvg !== undefined) item.epsEstimate = roundTwo(epsAvg)
    if (epsGrowth !== undefined) item.epsGrowthPercent = epsGrowth
    if (analysts !== undefined && analysts >= 0) item.analystCount = Math.round(analysts)
    if (item.revenueEstimate !== undefined || item.epsEstimate !== undefined) estimates.push(item)
  }

  const transactions: InsiderTransaction[] = []
  for (const tx of (insiderTransactions?.transactions ?? []).slice(0, MAX_INSIDER_TRANSACTIONS)) {
    const filerName = tx.filerName?.trim()
    const rawText = tx.transactionText?.trim() || 'Transaction'
    if (!filerName) continue
    const item: InsiderTransaction = {
      filerName: filerName.slice(0, 120),
      kind: classifyInsiderText(rawText),
      transactionText: rawText.slice(0, 160),
    }
    const relation = tx.filerRelation?.trim()
    const shares = finite(tx.shares)
    const value = finite(tx.value)
    const startDate = toIsoDate(tx.startDate)
    if (relation) item.filerRelation = relation.slice(0, 80)
    if (shares !== undefined) item.shares = Math.round(shares)
    if (value !== undefined) item.value = Math.round(value)
    if (startDate) item.startDate = startDate
    transactions.push(item)
  }

  const adrQuarterly = parseAdrFundamentals(rawAdrSeries)

  const hasAny = Object.keys(shortInterest).length > 0
    || Object.keys(ownership).length > 0
    || Object.keys(valuation).length > 0
    || estimates.length > 0
    || transactions.length > 0
    || (adrQuarterly !== undefined && adrQuarterly.length > 0)
  if (!hasAny) return null

  const payload: YahooPositioningPayload = {
    delayNote: YAHOO_DELAY_NOTE,
    estimates,
    insiderTransactions: transactions,
    ownership,
    provider: 'yahoo-finance',
    shortInterest,
    valuation,
  }
  if (adrQuarterly && adrQuarterly.length > 0) payload.adrQuarterly = adrQuarterly
  return YahooPositioningPayloadSchema.parse(payload)
}

function parseAdrFundamentals(raw: readonly YahooFundamentalsRowInput[] | undefined): FinancialPeriod[] | undefined {
  if (!raw?.length) return undefined
  const periods: FinancialPeriod[] = []
  for (const entry of raw) {
    const parsed = FundamentalsRowSchema.safeParse(entry)
    if (!parsed.success) continue
    const row = parsed.data
    const endDate = toIsoDate(row.date)
    if (!endDate) continue
    const revenue = finite(row.totalRevenue)
    const grossProfit = finite(row.grossProfit)
    const operatingIncome = finite(row.operatingIncome)
    const netIncome = finite(row.netIncome)
    const ocf = finite(row.operatingCashFlow)
    const rawCapex = finite(row.capitalExpenditure)
    const capex = rawCapex === undefined ? undefined : Math.abs(rawCapex)
    const fcf = finite(row.freeCashFlow) ?? (ocf !== undefined && capex !== undefined ? ocf - capex : undefined)
    const cash = finite(row.cashCashEquivalentsAndShortTermInvestments ?? row.cashAndCashEquivalents)
    const debt = finite(row.totalDebt)
    const shares = finite(row.dilutedAverageShares)
    if (revenue === undefined && operatingIncome === undefined && ocf === undefined) continue

    const month = Number(endDate.slice(5, 7))
    const q = Math.min(4, Math.max(1, Math.ceil(month / 3)))
    const period: FinancialPeriod = {
      endDate,
      fiscalLabel: `Q${q} '${endDate.slice(2, 4)}`,
    }
    if (revenue !== undefined) period.revenue = revenue
    if (grossProfit !== undefined) period.grossProfit = grossProfit
    if (revenue && revenue > 0 && grossProfit !== undefined) {
      period.grossMarginPercent = roundOne((grossProfit / revenue) * 100)
    }
    if (operatingIncome !== undefined) period.operatingIncome = operatingIncome
    if (revenue && revenue > 0 && operatingIncome !== undefined) {
      period.operatingMarginPercent = roundOne((operatingIncome / revenue) * 100)
    }
    if (netIncome !== undefined) period.netIncome = netIncome
    if (ocf !== undefined) period.operatingCashFlow = ocf
    if (capex !== undefined) period.capex = capex
    if (fcf !== undefined) period.freeCashFlow = fcf
    if (revenue && revenue > 0 && fcf !== undefined) {
      period.fcfMarginPercent = roundOne((fcf / revenue) * 100)
    }
    if (cash !== undefined) period.cashAndEquivalents = cash
    if (debt !== undefined) period.totalDebt = debt
    if (cash !== undefined && debt !== undefined) period.netCash = cash - debt
    if (shares !== undefined && shares > 0) period.dilutedShares = shares
    periods.push(period)
  }
  periods.sort((a, b) => b.endDate.localeCompare(a.endDate))
  return periods.slice(0, MAX_QUARTERLY_PERIODS)
}

type StoredPositioningRead = {
  data: YahooPositioningPayload | null
  fetchedAt: string | null
  status: ResearchPanelStatus
}

/** Strictly read-only D1 lookup for SSR pages (`/options/$symbol`). */
export async function readStoredYahooPositioning(
  db: D1Database,
  symbol: string,
  now = new Date(),
): Promise<StoredPositioningRead> {
  const raw = await db.prepare(
    'SELECT payload_json, status, fetched_at, failed_at FROM yahoo_positioning WHERE symbol = ?',
  ).bind(EquitySymbolSchema.parse(symbol)).first()
  if (!raw) return { data: null, fetchedAt: null, status: 'unfetched' }
  const row = StoredPositioningRowSchema.safeParse(raw)
  if (!row.success) return { data: null, fetchedAt: null, status: 'failed' }
  const { fetched_at: fetchedAt, payload_json: payloadJson, status } = row.data
  if (status === 'running') {
    const expired = now.getTime() - Date.parse(fetchedAt) > DD_REFRESH_RUN_BUDGET_MS
    return { data: null, fetchedAt, status: expired ? 'failed' : 'running' }
  }
  if (status === 'unavailable') return { data: null, fetchedAt, status: 'unavailable' }
  if (status === 'failed') return { data: null, fetchedAt, status: 'failed' }
  if (!payloadJson) return { data: null, fetchedAt, status: 'unavailable' }
  try {
    return { data: YahooPositioningPayloadSchema.parse(JSON.parse(payloadJson)), fetchedAt, status: 'ready' }
  } catch {
    return { data: null, fetchedAt, status: 'failed' }
  }
}

async function claimYahooRefresh(db: D1Database, symbol: string, now: Date): Promise<boolean> {
  const nowIso = now.toISOString()
  const freshCutoff = new Date(now.getTime() - YAHOO_POSITIONING_TTL_MS).toISOString()
  const runningCutoff = new Date(now.getTime() - DD_REFRESH_RUN_BUDGET_MS).toISOString()
  const failedCutoff = new Date(now.getTime() - DD_FAILED_RETRY_MS).toISOString()

  const result = await db.prepare(
    `INSERT INTO yahoo_positioning (symbol, status, fetched_at, failed_at)
     VALUES (?, 'running', ?, NULL)
     ON CONFLICT(symbol) DO UPDATE SET
       status = 'running',
       fetched_at = excluded.fetched_at,
       failed_at = NULL
     WHERE julianday(yahoo_positioning.fetched_at) IS NULL
       OR (yahoo_positioning.status IN ('complete', 'unavailable') AND yahoo_positioning.fetched_at <= ?)
       OR (yahoo_positioning.status = 'running' AND yahoo_positioning.fetched_at <= ?)
       OR (yahoo_positioning.status = 'failed' AND coalesce(yahoo_positioning.failed_at, yahoo_positioning.fetched_at) <= ?)`,
  ).bind(symbol, nowIso, freshCutoff, runningCutoff, failedCutoff).run()
  return (result.meta?.changes ?? 0) > 0
}

/**
 * Attention-funded read-through cache for Yahoo Finance positioning, consensus estimates,
 * insider trades, and (for non-US ADRs absent from SEC US-GAAP) quarterly financials.
 */
export async function readOrRefreshYahooPositioning(
  db: D1Database,
  symbol: string,
  options: { client?: YahooPositioningClient; includeAdrFinancials?: boolean; now?: Date } = {},
): Promise<StoredPositioningRead> {
  const canonical = EquitySymbolSchema.parse(symbol)
  const now = options.now ?? new Date()
  const claimed = await claimYahooRefresh(db, canonical, now)
  if (!claimed) return readStoredYahooPositioning(db, canonical)

  const finishedAt = now.toISOString()
  try {
    const client = options.client ?? await loadClient()
    const yfSym = yahooSymbol(canonical)
    const todayIso = finishedAt.slice(0, 10)
    const [summary, adrSeries] = await Promise.all([
      client.quoteSummary(yfSym, {
        modules: [
          'defaultKeyStatistics',
          'financialData',
          'majorHoldersBreakdown',
          'insiderTransactions',
          'earningsTrend',
          'summaryDetail',
        ],
      }),
      options.includeAdrFinancials
        ? client.fundamentalsTimeSeries(yfSym, {
          module: 'all',
          period1: addDays(todayIso, -1_100),
          period2: todayIso,
          type: 'quarterly',
        }).catch(() => undefined)
        : Promise.resolve(undefined),
    ])
    const parsed = parseYahooPositioning(summary, adrSeries)
    if (!parsed) {
      await db.prepare(
        `UPDATE yahoo_positioning
         SET payload_json = NULL, status = 'unavailable', fetched_at = ?, failed_at = NULL
         WHERE symbol = ?`,
      ).bind(finishedAt, canonical).run()
      return { data: null, fetchedAt: finishedAt, status: 'unavailable' }
    }
    await db.prepare(
      `UPDATE yahoo_positioning
       SET payload_json = ?, status = 'complete', fetched_at = ?, failed_at = NULL
       WHERE symbol = ?`,
    ).bind(JSON.stringify(parsed), finishedAt, canonical).run()
    return { data: parsed, fetchedAt: finishedAt, status: 'ready' }
  } catch (error) {
    console.error('YahooPositioningRefreshFailed', errorName(toError(error)))
    await db.prepare(
      `UPDATE yahoo_positioning
       SET status = CASE WHEN payload_json IS NOT NULL THEN 'complete' ELSE 'failed' END,
           failed_at = ?
       WHERE symbol = ?`,
    ).bind(finishedAt, canonical).run()
    return readStoredYahooPositioning(db, canonical)
  }
}
