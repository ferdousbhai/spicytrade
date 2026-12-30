import { z } from 'zod'

import { chunked } from '../domain/chunked'
import { calendarDaysBetween } from '../domain/expected-move'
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
import { persistYahooEarningsCatalyst } from './catalysts'
import { DD_FAILED_RETRY_MS, DD_REFRESH_RUN_BUDGET_MS } from './sec-edgar'
import {
  yahooFinance,
  yahooSymbol,
  type YahooFinanceClient,
  type YahooFundamentalsRow,
  type YahooQuoteSummary,
} from './yahoo-finance-client'

/*
 * Yahoo Finance positioning & ADR fundamentals client + D1 cache (`yahoo_positioning`).
 *
 * Supplies short interest, insider/institutional ownership, valuation multiples, forward
 * consensus estimates, recent Form 4 insider transactions, and (for non-US ADRs absent from
 * SEC US-GAAP XBRL) quarterly financial statements via `fundamentalsTimeSeries`.
 */

export const YAHOO_POSITIONING_TTL_MS = 12 * 60 * 60_000
/** Maximum watchlist symbols whose Yahoo positioning + earnings dates refresh per scheduled tick. */
export const MAX_YAHOO_EARNINGS_PER_TICK = 25
const YAHOO_EARNINGS_CONCURRENCY = 4
/** Prior-year quarter window (calendar days) for ADR quarterly YoY revenue comparisons. */
const YOY_QUARTER_MIN_DAYS = 350
const YOY_QUARTER_MAX_DAYS = 380
const YAHOO_DELAY_NOTE = 'Delayed market, insider, and bi-monthly short-interest snapshot via Yahoo Finance'

const StoredPositioningRowSchema = z.object({
  failed_at: z.string().nullable(),
  fetched_at: z.string(),
  payload_json: z.string().nullable(),
  status: z.enum(['running', 'complete', 'unavailable', 'failed']),
})

const StoredPositioningFreshnessRowSchema = z.object({
  failed_at: z.string().nullable(),
  fetched_at: z.string(),
  status: z.enum(['running', 'complete', 'unavailable', 'failed']),
  symbol: EquitySymbolSchema,
})

function toIsoDate(value: string | null | undefined): string | undefined {
  const date = value?.slice(0, 10)
  return date && isValidIsoDate(date) ? date : undefined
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

/** Pure normalizer from Yahoo `quoteSummary` (and optional `fundamentalsTimeSeries`) into D1 shape. */
export function parseYahooPositioning(
  summary: YahooQuoteSummary,
  adrSeries?: readonly YahooFundamentalsRow[],
): YahooPositioningPayload | null {
  const { defaultKeyStatistics: stats, earningsTrend, insiderTransactions, majorHoldersBreakdown: holders, summaryDetail } = summary

  const shortInterest: YahooPositioningPayload['shortInterest'] = {}
  const spf = ratioToPercent(stats?.shortPercentOfFloat)
  const sr = finite(stats?.shortRatio)
  const ss = finite(stats?.sharesShort)
  const ssp = finite(stats?.sharesShortPriorMonth)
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
  if (fpe !== undefined && roundTwo(fpe) > 0) valuation.forwardPE = roundTwo(fpe)
  if (tpe !== undefined && roundTwo(tpe) > 0) valuation.trailingPE = roundTwo(tpe)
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

  const adrQuarterly = parseAdrFundamentals(adrSeries)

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

function parseAdrFundamentals(raw: readonly YahooFundamentalsRow[] | undefined): FinancialPeriod[] | undefined {
  if (!raw?.length) return undefined
  const periods: FinancialPeriod[] = []
  for (const row of raw) {
    const endDate = toIsoDate(row.date)
    if (!endDate) continue
    const totalRevenue = finite(row.totalRevenue)
    const operatingRevenue = totalRevenue === undefined ? finite(row.operatingRevenue) : undefined
    const revenue = totalRevenue ?? operatingRevenue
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
    if (revenue !== undefined) {
      period.revenue = revenue
      if (operatingRevenue !== undefined) period.revenueLabel = 'operating revenue'
    }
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
  for (const period of periods) {
    if (period.revenue === undefined) continue
    const prior = periods.find((candidate) => {
      if (candidate.endDate >= period.endDate) return false
      const gap = calendarDaysBetween(candidate.endDate, period.endDate)
      return gap !== undefined && gap >= YOY_QUARTER_MIN_DAYS && gap <= YOY_QUARTER_MAX_DAYS
    })
    if (prior?.revenue && prior.revenue > 0) {
      period.revenueYoyPercent = roundOne(((period.revenue - prior.revenue) / prior.revenue) * 100)
    }
  }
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
  options: {
    client?: Pick<YahooFinanceClient, 'fundamentalsTimeSeries' | 'quoteSummary'>
    includeAdrFinancials?: boolean
    now?: Date
  } = {},
): Promise<StoredPositioningRead> {
  const canonical = EquitySymbolSchema.parse(symbol)
  const now = options.now ?? new Date()
  const claimed = await claimYahooRefresh(db, canonical, now)
  if (!claimed) return readStoredYahooPositioning(db, canonical, now)

  const finishedAt = now.toISOString()
  try {
    const client = options.client ?? yahooFinance
    const yfSym = yahooSymbol(canonical)
    const todayIso = finishedAt.slice(0, 10)
    const [summary, adrSeries] = await Promise.all([
      client.quoteSummary(yfSym),
      options.includeAdrFinancials
        ? client.fundamentalsTimeSeries(yfSym, {
          period1: addDays(todayIso, -1_100),
          period2: todayIso,
        }).catch(() => undefined)
        : Promise.resolve(undefined),
    ])
    const parsed = parseYahooPositioning(summary, adrSeries)
    await persistYahooEarningsCatalyst(db, canonical, summary, now).catch((cause: unknown) => {
      console.error('YahooEarningsCatalystPersistFailed', errorName(toError(cause)))
    })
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
    return readStoredYahooPositioning(db, canonical, now)
  }
}

/**
 * Refresh missing or stale `yahoo_positioning` rows (which also persist Yahoo `calendarEvents`
 * earnings catalysts) for up to `maxSymbols` watchlist symbols, skipping already-fresh rows so
 * steady-state catch-up ticks make zero Yahoo requests.
 */
export async function refreshStaleYahooEarnings(
  db: D1Database | undefined,
  symbols: readonly string[],
  now = new Date(),
  options: {
    client?: Pick<YahooFinanceClient, 'fundamentalsTimeSeries' | 'quoteSummary'>
    maxSymbols?: number
  } = {},
): Promise<number> {
  if (!db || !symbols.length) return 0
  const canonical = [...new Set(symbols.map((symbol) => EquitySymbolSchema.parse(symbol)))]
  const { results } = await db.prepare(
    `SELECT symbol, status, fetched_at, failed_at FROM yahoo_positioning
      WHERE symbol IN (SELECT value FROM json_each(?))`,
  ).bind(JSON.stringify(canonical)).all()

  const existing = new Map<string, z.infer<typeof StoredPositioningFreshnessRowSchema>>()
  for (const raw of results) {
    const parsed = StoredPositioningFreshnessRowSchema.safeParse(raw)
    if (parsed.success) existing.set(parsed.data.symbol, parsed.data)
  }

  const freshCutoff = new Date(now.getTime() - YAHOO_POSITIONING_TTL_MS).toISOString()
  const runningCutoff = new Date(now.getTime() - DD_REFRESH_RUN_BUDGET_MS).toISOString()
  const failedCutoff = new Date(now.getTime() - DD_FAILED_RETRY_MS).toISOString()

  const candidates: Array<{ stamp: string; symbol: string; tier: number }> = []
  for (const symbol of canonical) {
    const row = existing.get(symbol)
    if (!row) {
      candidates.push({ stamp: '', symbol, tier: 0 })
      continue
    }
    if (!Number.isFinite(Date.parse(row.fetched_at))) {
      candidates.push({ stamp: '', symbol, tier: 1 })
      continue
    }
    if ((row.status === 'complete' || row.status === 'unavailable') && row.fetched_at <= freshCutoff) {
      candidates.push({ stamp: row.fetched_at, symbol, tier: 1 })
      continue
    }
    if (row.status === 'running' && row.fetched_at <= runningCutoff) {
      candidates.push({ stamp: row.fetched_at, symbol, tier: 1 })
      continue
    }
    const failedStamp = row.failed_at ?? row.fetched_at
    if (row.status === 'failed' && failedStamp <= failedCutoff) {
      candidates.push({ stamp: failedStamp, symbol, tier: 2 })
    }
  }

  if (!candidates.length) return 0
  candidates.sort((left, right) => (
    left.tier - right.tier
    || left.stamp.localeCompare(right.stamp)
    || left.symbol.localeCompare(right.symbol)
  ))
  const targets = candidates
    .slice(0, options.maxSymbols ?? MAX_YAHOO_EARNINGS_PER_TICK)
    .map((candidate) => candidate.symbol)

  let refreshed = 0
  for (const group of chunked(targets, YAHOO_EARNINGS_CONCURRENCY)) {
    const outcomes = await Promise.all(group.map(async (symbol) => {
      try {
        const read = await readOrRefreshYahooPositioning(db, symbol, { client: options.client, now })
        return read.status === 'ready' ? 1 : 0
      } catch (cause) {
        console.error('YahooEarningsRefreshFailed', errorName(toError(cause)))
        return 0
      }
    }))
    refreshed += outcomes.reduce<number>((sum, count) => sum + count, 0)
  }
  return refreshed
}
