import { z } from 'zod'

import { calendarDaysBetween } from '../domain/expected-move'
import { errorName, toError } from '../domain/failure'
import {
  MAX_ANNUAL_PERIODS,
  MAX_QUARTERLY_PERIODS,
  MAX_SEC_FILINGS,
  SecFilingsPayloadSchema,
  SecFundamentalsPayloadSchema,
  type FinancialPeriod,
  type ResearchPanelStatus,
  type SecFilingCategory,
  type SecFilingItem,
  type SecFilingsPayload,
  type SecFundamentalsPayload,
} from '../domain/fundamentals'
import { EquitySymbolSchema } from '../domain/instrument'
import { addDays, isValidIsoDate } from '../domain/iso-date'
import { SUPPORT_EMAIL } from '../domain/site'
import { readBoundedText } from './bounded-response'

/*
 * SEC EDGAR attention-funded client & D1 cache (`sec_entity_map`, `sec_company_facts`, `sec_filings`).
 *
 * Pure stdlib `fetch` with no third-party dependencies. SEC fair-access requires a descriptive
 * `User-Agent` carrying a contact email; responses are bounded in size and time at the network
 * edge so a 20 MB mega-cap XBRL document cannot exhaust the Worker isolate.
 */

const SEC_USER_AGENT = `spicytrade ${SUPPORT_EMAIL}`
const SEC_REQUEST_TIMEOUT_MS = 12_000
/** Mega-cap XBRL companyfacts JSONs (AAPL, NVDA, MSFT) are ~3.5-6 MB; 12 MB bounds the isolate cleanly. */
const SEC_MAX_FACTS_BYTES = 12_000_000
const SEC_MAX_SUBMISSIONS_BYTES = 2_500_000
const SEC_MAX_TICKERS_BYTES = 3_000_000

const SEC_ENTITY_FOUND_TTL_MS = 30 * 86_400_000
const SEC_ENTITY_NOT_FOUND_TTL_MS = 7 * 86_400_000
export const SEC_FUNDAMENTALS_TTL_MS = 24 * 60 * 60_000
export const SEC_FILINGS_TTL_MS = 6 * 60 * 60_000
export const DD_REFRESH_RUN_BUDGET_MS = 30_000
export const DD_FAILED_RETRY_MS = 5 * 60_000

/** Duration windows (calendar days) separating standalone quarterly from annual XBRL facts. */
const QUARTER_MIN_DAYS = 65
const QUARTER_MAX_DAYS = 115
const ANNUAL_MIN_DAYS = 330
const ANNUAL_MAX_DAYS = 405
/** Balance-sheet instant dates can differ from income-statement period end by a few days. */
const INSTANT_MATCH_TOLERANCE_DAYS = 10
/**
 * Contemporaneous 10-Q/10-K filings arrive within months of period end (SEC deadlines are 40-90d);
 * facts filed >240 days after `end` are comparative prior-year columns carrying the newer filing's `fy`.
 */
const COMPARATIVE_FILING_LAG_DAYS = 240
const DAYS_PER_FISCAL_YEAR = 365
/** Slack (~1 quarter) when converting comparative filing lag into whole fiscal years earlier. */
const COMPARATIVE_YEAR_ROUNDING_DAYS = 90
/** Tolerance matching a quarter end date against a fiscal-year end date (52/53-week calendar shifts). */
const FISCAL_YEAR_END_TOLERANCE_DAYS = 15
/** Maximum days before a fiscal-year end that still belong to that fiscal year (excludes prior Q4). */
const FISCAL_YEAR_CONTAINMENT_MAX_DAYS = 340
/** Midpoint day thresholds separating Q1 (~91d), Q2 (~182d), Q3 (~273d), and Q4 (~365d). */
const QUARTER_1_MAX_DAYS = 135
const QUARTER_2_MAX_DAYS = 225
const QUARTER_3_MAX_DAYS = 320
/** Max Form 4 rows included in the displayed filings list so 10-K/10-Q/8-K/13D/S-3 stay prominent. */
const MAX_DISPLAYED_FORM4_FILINGS = 4

const SecTickerEntrySchema = z.object({
  cik_str: z.union([z.number(), z.string()]),
  ticker: z.string(),
  title: z.string(),
})

const SecFactEntrySchema = z.object({
  end: z.string(),
  filed: z.string().nullable().optional(),
  form: z.string().nullable().optional(),
  fp: z.string().nullable().optional(),
  fy: z.number().nullable().optional(),
  start: z.string().nullable().optional(),
  val: z.number(),
})

const SecConceptSchema = z.object({
  units: z.object({
    USD: z.array(SecFactEntrySchema).optional(),
    shares: z.array(SecFactEntrySchema).optional(),
  }).optional(),
})

const SecCompanyFactsApiSchema = z.object({
  cik: z.union([z.number(), z.string()]).optional(),
  entityName: z.string().optional(),
  facts: z.object({
    dei: z.object({
      EntityCommonStockSharesOutstanding: SecConceptSchema.optional(),
    }).optional(),
    'us-gaap': z.object({
      CapitalExpendituresIncurredButNotYetPaid: SecConceptSchema.optional(),
      CashAndCashEquivalentsAtCarryingValue: SecConceptSchema.optional(),
      CashCashEquivalentsAndShortTermInvestments: SecConceptSchema.optional(),
      CommonStockSharesOutstanding: SecConceptSchema.optional(),
      CostOfGoodsAndServicesSold: SecConceptSchema.optional(),
      CostOfRevenue: SecConceptSchema.optional(),
      DebtCurrent: SecConceptSchema.optional(),
      DebtLongtermAndShorttermCombinedAmount: SecConceptSchema.optional(),
      DebtSecuritiesCurrent: SecConceptSchema.optional(),
      GrossProfit: SecConceptSchema.optional(),
      LongTermDebt: SecConceptSchema.optional(),
      LongTermDebtAndCapitalLeaseObligations: SecConceptSchema.optional(),
      LongTermDebtCurrent: SecConceptSchema.optional(),
      LongTermDebtNoncurrent: SecConceptSchema.optional(),
      MarketableSecuritiesCurrent: SecConceptSchema.optional(),
      NetCashProvidedByUsedInOperatingActivities: SecConceptSchema.optional(),
      NetIncomeLoss: SecConceptSchema.optional(),
      OperatingIncomeLoss: SecConceptSchema.optional(),
      PaymentsToAcquireProductiveAssets: SecConceptSchema.optional(),
      PaymentsToAcquirePropertyPlantAndEquipment: SecConceptSchema.optional(),
      ProfitLoss: SecConceptSchema.optional(),
      RevenueFromContractWithCustomerExcludingAssessedTax: SecConceptSchema.optional(),
      RevenueFromContractWithCustomerIncludingAssessedTax: SecConceptSchema.optional(),
      Revenues: SecConceptSchema.optional(),
      SalesRevenueGoodsNet: SecConceptSchema.optional(),
      SalesRevenueNet: SecConceptSchema.optional(),
      ShortTermBorrowings: SecConceptSchema.optional(),
      ShortTermInvestments: SecConceptSchema.optional(),
      WeightedAverageNumberOfDilutedSharesOutstanding: SecConceptSchema.optional(),
    }).optional(),
  }).optional(),
})

const SecSubmissionsApiSchema = z.object({
  cik: z.string().optional(),
  filings: z.object({
    recent: z.object({
      accessionNumber: z.array(z.string()),
      filingDate: z.array(z.string()),
      form: z.array(z.string()),
      primaryDocDescription: z.array(z.string()).optional(),
      primaryDocument: z.array(z.string()),
      reportDate: z.array(z.string()).optional(),
    }),
  }).optional(),
  name: z.string().optional(),
})

const StoredEntityRowSchema = z.object({
  cik: z.string().nullable(),
  entity_name: z.string().nullable(),
  fetched_at: z.string(),
  status: z.enum(['found', 'not_found']),
})

const StoredPanelRowSchema = z.object({
  failed_at: z.string().nullable(),
  fetched_at: z.string(),
  payload_json: z.string().nullable(),
  status: z.enum(['running', 'complete', 'unavailable', 'failed']),
})

type SecFact = z.infer<typeof SecFactEntrySchema>
type SecConcept = z.infer<typeof SecConceptSchema>
export type SecCompanyFactsApi = z.infer<typeof SecCompanyFactsApiSchema>
export type SecSubmissionsApi = z.infer<typeof SecSubmissionsApiSchema>
type StoredPanelRow = z.infer<typeof StoredPanelRowSchema>

type StoredPanelRead<T> = {
  data: T | null
  fetchedAt: string | null
  status: ResearchPanelStatus
}

/** In-isolate cache of SEC's ticker -> { cik, entityName } index to avoid re-fetching ~1 MB JSON. */
let tickerIndexCache: Map<string, { cik: string; entityName: string }> | undefined

function secTickerKey(symbol: string): string {
  // SEC uses `BRK-B` where tastytrade uses `BRK/B`.
  return symbol.replaceAll('/', '-').toUpperCase()
}

function padCik(cik: number | string): string {
  return String(cik).replace(/\D/g, '').padStart(10, '0')
}

async function fetchSecJson<T>(
  url: string,
  maxBytes: number,
  schema: z.ZodType<T>,
  fetcher: typeof fetch = fetch,
): Promise<{ data: T | null; status: number }> {
  const response = await fetcher(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': SEC_USER_AGENT,
    },
    signal: AbortSignal.timeout(SEC_REQUEST_TIMEOUT_MS),
  })
  if (response.status === 404) return { data: null, status: 404 }
  if (!response.ok) throw new Error(`SecEdgar:http-${response.status}`)
  const text = await readBoundedText(response, maxBytes, 'SecEdgar')
  const parsed = schema.safeParse(JSON.parse(text))
  return { data: parsed.success ? parsed.data : null, status: response.status }
}

const SecTickerMapApiSchema = z.record(
  z.string(),
  SecTickerEntrySchema.catch({ cik_str: '', ticker: '', title: '' }),
)

async function loadSecTickerIndex(
  fetcher: typeof fetch = fetch,
): Promise<Map<string, { cik: string; entityName: string }>> {
  if (tickerIndexCache) return tickerIndexCache
  const { data } = await fetchSecJson(
    'https://www.sec.gov/files/company_tickers.json',
    SEC_MAX_TICKERS_BYTES,
    SecTickerMapApiSchema,
    fetcher,
  )
  const index = new Map<string, { cik: string; entityName: string }>()
  if (data) {
    for (const entry of Object.values(data)) {
      const key = entry.ticker.trim().toUpperCase()
      const cik = padCik(entry.cik_str)
      const entityName = entry.title.trim().slice(0, 200)
      if (key && /^\d{10}$/.test(cik) && entityName && !index.has(key)) {
        index.set(key, { cik, entityName })
      }
    }
  }
  if (index.size > 0) tickerIndexCache = index
  return index
}

/** Resolves one equity ticker to its 10-digit SEC CIK, caching both hits and misses in D1. */
export async function resolveSecEntity(
  db: D1Database,
  symbol: string,
  now = new Date(),
  fetcher: typeof fetch = fetch,
): Promise<{ cik: string; entityName: string } | null> {
  const canonical = EquitySymbolSchema.parse(symbol)
  const existing = await db.prepare(
    'SELECT cik, entity_name, status, fetched_at FROM sec_entity_map WHERE symbol = ?',
  ).bind(canonical).first()
  if (existing) {
    const row = StoredEntityRowSchema.safeParse(existing)
    if (row.success) {
      const ttl = row.data.status === 'found' ? SEC_ENTITY_FOUND_TTL_MS : SEC_ENTITY_NOT_FOUND_TTL_MS
      const age = now.getTime() - Date.parse(row.data.fetched_at)
      if (Number.isFinite(age) && age < ttl) {
        return row.data.status === 'found' && row.data.cik && row.data.entity_name
          ? { cik: row.data.cik, entityName: row.data.entity_name }
          : null
      }
    }
  }

  const index = await loadSecTickerIndex(fetcher)
  const matched = index.get(secTickerKey(canonical)) ?? null
  await db.prepare(
    `INSERT INTO sec_entity_map (symbol, cik, entity_name, status, fetched_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(symbol) DO UPDATE SET
       cik = excluded.cik,
       entity_name = excluded.entity_name,
       status = excluded.status,
       fetched_at = excluded.fetched_at`,
  ).bind(
    canonical,
    matched?.cik ?? null,
    matched?.entityName ?? null,
    matched ? 'found' : 'not_found',
    now.toISOString(),
  ).run()
  return matched
}

function factPriorityKey(fact: SecFact): string {
  return `${fact.filed ?? ''}:${fact.form ?? ''}`
}

const VALID_PERIODIC_FORMS = new Set(['10-Q', '10-Q/A', '10-K', '10-K/A', '20-F', '20-F/A'])
const ANNUAL_FORMS = new Set(['10-K', '10-K/A', '20-F', '20-F/A'])
const QUARTERLY_FORMS = new Set(['10-Q', '10-Q/A'])

function periodLabelScore(fact: SecFact, isAnnual: boolean): { lag: number; matchTier: number } {
  const fpMatches = isAnnual
    ? fact.fp === 'FY'
    : Boolean(fact.fp && /^Q[1-4]$/.test(fact.fp))
  const hasFy = fact.fy !== null && fact.fy !== undefined
  const rawLag = fact.filed && isValidIsoDate(fact.filed)
    ? calendarDaysBetween(fact.end, fact.filed)
    : undefined
  const lag = rawLag !== undefined && rawLag >= 0 ? rawLag : Number.MAX_SAFE_INTEGER
  const matchTier = fpMatches && hasFy && rawLag !== undefined && rawLag >= 0 && rawLag <= COMPARATIVE_FILING_LAG_DAYS
    ? 0
    : fpMatches && hasFy
      ? 1
      : hasFy
        ? 2
        : 3
  return { lag, matchTier }
}

function isBetterLabelFact(candidate: SecFact, current: SecFact, isAnnual: boolean): boolean {
  const a = periodLabelScore(candidate, isAnnual)
  const b = periodLabelScore(current, isAnnual)
  if (a.matchTier !== b.matchTier) return a.matchTier < b.matchTier
  return a.lag < b.lag
}

/**
 * SEC `companyfacts` stamps every comparative row with the newer filing's `fy`. When only a
 * comparative row exists for a period, derive its true fiscal year from the filing lag.
 */
function adjustedFiscalYear(fact: SecFact, isAnnual: boolean): number | undefined {
  if (fact.fy === null || fact.fy === undefined) return undefined
  if (!fact.filed || !isValidIsoDate(fact.filed)) return fact.fy
  const lagDays = calendarDaysBetween(fact.end, fact.filed)
  if (lagDays === undefined || lagDays <= COMPARATIVE_FILING_LAG_DAYS) return fact.fy
  const matchingPeriodic = isAnnual
    ? fact.fp === 'FY' || !fact.form || ANNUAL_FORMS.has(fact.form)
    : Boolean(fact.fp && /^Q[1-3]$/.test(fact.fp) && (!fact.form || QUARTERLY_FORMS.has(fact.form)))
  if (!matchingPeriodic) return fact.fy
  const yearsEarlier = Math.floor((lagDays + COMPARATIVE_YEAR_ROUNDING_DAYS) / DAYS_PER_FISCAL_YEAR)
  return fact.fy - yearsEarlier
}

function withResolvedPeriodLabel(valueFact: SecFact, labelFact: SecFact, isAnnual: boolean): SecFact {
  return {
    ...valueFact,
    fp: labelFact.fp ?? valueFact.fp,
    fy: adjustedFiscalYear(labelFact, isAnnual) ?? valueFact.fy,
  }
}

function extractDurationFacts(
  concepts: ReadonlyArray<SecConcept | undefined>,
  unit: 'USD' | 'shares',
  minDays: number,
  maxDays: number,
  isAnnual: boolean,
): Map<string, SecFact> {
  // Priority order matters only when two concepts report the exact same period endDate; iterating
  // all concepts ensures companies that migrated US-GAAP tags across years keep an unbroken series.
  // Keep `val`/`filed` from the latest filing (for restatements), while preserving `(fp, fy)` from
  // the earliest contemporaneous filing so comparative prior-year rows do not inherit a newer `fy`.
  const byEndDate = new Map<string, { fact: SecFact; labelFact: SecFact; rank: number }>()
  for (let rank = 0; rank < concepts.length; rank += 1) {
    const entries = concepts[rank]?.units?.[unit]
    if (!entries?.length) continue
    for (const entry of entries) {
      if (!entry.start || !isValidIsoDate(entry.start) || !isValidIsoDate(entry.end)) continue
      if (entry.form && !VALID_PERIODIC_FORMS.has(entry.form)) continue
      const days = calendarDaysBetween(entry.start, entry.end)
      if (days === undefined || days < minDays || days > maxDays) continue
      const existing = byEndDate.get(entry.end)
      if (!existing) {
        byEndDate.set(entry.end, { fact: entry, labelFact: entry, rank })
        continue
      }
      if (existing.rank === rank && factPriorityKey(entry) > factPriorityKey(existing.fact)) {
        existing.fact = entry
      }
      if (isBetterLabelFact(entry, existing.labelFact, isAnnual)) {
        existing.labelFact = entry
      }
    }
  }
  return new Map([...byEndDate].map(([endDate, entry]) => [
    endDate,
    withResolvedPeriodLabel(entry.fact, entry.labelFact, isAnnual),
  ]))
}

/**
 * SEC 10-Q cash flow statements report cumulative YTD figures (3m in Q1, 6m in Q2, 9m in Q3, 12m
 * in 10-K). Derive exact standalone quarterly cash flows by subtracting the immediately preceding
 * YTD period sharing the same fiscal-year `start` date (`Q2 = 6m - 3m`, `Q3 = 9m - 6m`,
 * `Q4 = 12m - 9m`) while keeping any directly reported 3-month quarters intact.
 */
function extractQuarterlyCashFlowFacts(
  concepts: ReadonlyArray<SecConcept | undefined>,
): Map<string, SecFact> {
  const bySpan = new Map<string, { fact: SecFact; isAnnual: boolean; labelFact: SecFact; rank: number }>()
  for (let rank = 0; rank < concepts.length; rank += 1) {
    const entries = concepts[rank]?.units?.USD
    if (!entries?.length) continue
    for (const entry of entries) {
      if (!entry.start || !isValidIsoDate(entry.start) || !isValidIsoDate(entry.end)) continue
      if (entry.form && !VALID_PERIODIC_FORMS.has(entry.form)) continue
      const days = calendarDaysBetween(entry.start, entry.end)
      if (days === undefined || days < QUARTER_MIN_DAYS || days > ANNUAL_MAX_DAYS) continue
      const entryIsAnnual = days >= ANNUAL_MIN_DAYS
      const spanKey = `${entry.start}|${entry.end}`
      const existing = bySpan.get(spanKey)
      if (!existing) {
        bySpan.set(spanKey, { fact: entry, isAnnual: entryIsAnnual, labelFact: entry, rank })
        continue
      }
      if (existing.rank === rank && factPriorityKey(entry) > factPriorityKey(existing.fact)) {
        existing.fact = entry
      }
      if (isBetterLabelFact(entry, existing.labelFact, existing.isAnnual)) {
        existing.labelFact = entry
      }
    }
  }

  const standalone = new Map<string, SecFact>()
  const byStart = new Map<string, SecFact[]>()
  for (const { fact, isAnnual, labelFact } of bySpan.values()) {
    const resolved = withResolvedPeriodLabel(fact, labelFact, isAnnual)
    const days = calendarDaysBetween(resolved.start!, resolved.end)
    if (days === undefined) continue
    if (days >= QUARTER_MIN_DAYS && days <= QUARTER_MAX_DAYS) {
      const existing = standalone.get(resolved.end)
      if (!existing || factPriorityKey(resolved) > factPriorityKey(existing)) {
        standalone.set(resolved.end, resolved)
      }
    }
    const group = byStart.get(resolved.start!) ?? []
    group.push(resolved)
    byStart.set(resolved.start!, group)
  }

  for (const facts of byStart.values()) {
    facts.sort((a, b) => a.end.localeCompare(b.end))
    for (let index = 1; index < facts.length; index += 1) {
      const current = facts[index]!
      if (standalone.has(current.end)) continue
      // Find the immediately preceding YTD period sharing this exact fiscal-year start date.
      for (let prevIdx = index - 1; prevIdx >= 0; prevIdx -= 1) {
        const previous = facts[prevIdx]!
        const stepDays = calendarDaysBetween(previous.end, current.end)
        if (stepDays !== undefined && stepDays >= QUARTER_MIN_DAYS && stepDays <= QUARTER_MAX_DAYS) {
          standalone.set(current.end, { ...current, val: current.val - previous.val })
          break
        }
      }
    }
  }
  return standalone
}

function extractInstantFacts(
  concepts: ReadonlyArray<SecConcept | undefined>,
  unit: 'USD' | 'shares',
): Map<string, SecFact> {
  const byEndDate = new Map<string, { fact: SecFact; rank: number }>()
  for (let rank = 0; rank < concepts.length; rank += 1) {
    const entries = concepts[rank]?.units?.[unit]
    if (!entries?.length) continue
    for (const entry of entries) {
      if (entry.start || !isValidIsoDate(entry.end)) continue
      if (entry.form && !VALID_PERIODIC_FORMS.has(entry.form)) continue
      const existing = byEndDate.get(entry.end)
      if (
        !existing
        || (existing.rank === rank && factPriorityKey(entry) > factPriorityKey(existing.fact))
      ) {
        byEndDate.set(entry.end, { fact: entry, rank })
      }
    }
  }
  return new Map([...byEndDate].map(([endDate, entry]) => [endDate, entry.fact]))
}

function nearestInstantValue(map: ReadonlyMap<string, SecFact>, endDate: string): number | undefined {
  const exact = map.get(endDate)
  if (exact) return exact.val
  let bestVal: number | undefined
  let bestGap = INSTANT_MATCH_TOLERANCE_DAYS + 1
  for (const [date, fact] of map) {
    const gap = Math.abs(calendarDaysBetween(date, endDate) ?? 999)
    if (gap < bestGap) {
      bestGap = gap
      bestVal = fact.val
    }
  }
  return bestVal
}

function roundOne(value: number): number {
  return Math.round(value * 10) / 10
}

type AnnualFiscalAnchor = { endDate: string; fy: number }

function fiscalLabelFor(endDate: string, fp: string | undefined, fy: number | undefined, isAnnual: boolean): string {
  const yearShort = String(fy ?? Number(endDate.slice(0, 4))).slice(-2)
  if (isAnnual) return `FY${yearShort}`
  if (fp && /^Q[1-4]$/.test(fp)) return `${fp} FY${yearShort}`
  const month = Number(endDate.slice(5, 7))
  const q = Math.min(4, Math.max(1, Math.ceil(month / 3)))
  return `Q${q} '${endDate.slice(2, 4)}`
}

function inferQuarterFromDaysBeforeFyEnd(daysBefore: number): string {
  if (daysBefore <= FISCAL_YEAR_END_TOLERANCE_DAYS || daysBefore >= DAYS_PER_FISCAL_YEAR - FISCAL_YEAR_END_TOLERANCE_DAYS) {
    return 'Q4'
  }
  if (daysBefore <= QUARTER_1_MAX_DAYS) return 'Q3'
  if (daysBefore <= QUARTER_2_MAX_DAYS) return 'Q2'
  return 'Q1'
}

/**
 * Reconciles a quarterly period's `(Q#, FY##)` label against the filer's known annual fiscal
 * year-end calendar. Fixes both comparative-filing `fy` drift and occasional filer 10-Q XBRL
 * `DocumentFiscalYearFocus` off-by-one typos (e.g. non-calendar Q1 tagged with the prior FY)
 * as well as Q4 cash-flow rows tagged `fp: "FY"`.
 */
function quarterlyFiscalLabel(
  endDate: string,
  fp: string | undefined,
  fy: number | undefined,
  annualCalendar: readonly AnnualFiscalAnchor[],
): string {
  if (!annualCalendar.length) return fiscalLabelFor(endDate, fp, fy, false)

  const explicitQ = fp && /^Q[1-4]$/.test(fp) ? fp : undefined
  for (const anchor of annualCalendar) {
    const gap = calendarDaysBetween(endDate, anchor.endDate)
    if (gap !== undefined && Math.abs(gap) <= FISCAL_YEAR_END_TOLERANCE_DAYS) {
      return `Q4 FY${String(anchor.fy).slice(-2)}`
    }
  }

  let containing: { daysBefore: number; fy: number } | undefined
  for (const anchor of annualCalendar) {
    const daysBefore = calendarDaysBetween(endDate, anchor.endDate)
    if (daysBefore !== undefined && daysBefore > 0 && daysBefore <= FISCAL_YEAR_CONTAINMENT_MAX_DAYS) {
      if (!containing || daysBefore < containing.daysBefore) {
        containing = { daysBefore, fy: anchor.fy }
      }
    }
  }
  if (containing) {
    const q = explicitQ ?? inferQuarterFromDaysBeforeFyEnd(containing.daysBefore)
    return `${q} FY${String(containing.fy).slice(-2)}`
  }

  const latestAnnual = annualCalendar[0]!
  const daysAfterLatest = calendarDaysBetween(latestAnnual.endDate, endDate)
  if (daysAfterLatest !== undefined && daysAfterLatest > FISCAL_YEAR_END_TOLERANCE_DAYS) {
    const yearsAfter = Math.ceil((daysAfterLatest - FISCAL_YEAR_END_TOLERANCE_DAYS) / DAYS_PER_FISCAL_YEAR)
    const resolvedFy = latestAnnual.fy + yearsAfter
    const dayInYear = daysAfterLatest - (yearsAfter - 1) * DAYS_PER_FISCAL_YEAR
    const q = explicitQ ?? (
      dayInYear <= QUARTER_1_MAX_DAYS
        ? 'Q1'
        : dayInYear <= QUARTER_2_MAX_DAYS
          ? 'Q2'
          : dayInYear <= QUARTER_3_MAX_DAYS
            ? 'Q3'
            : 'Q4'
    )
    return `${q} FY${String(resolvedFy).slice(-2)}`
  }

  const oldestAnnual = annualCalendar[annualCalendar.length - 1]!
  const daysBeforeOldest = calendarDaysBetween(endDate, oldestAnnual.endDate)
  if (daysBeforeOldest !== undefined && daysBeforeOldest > FISCAL_YEAR_CONTAINMENT_MAX_DAYS) {
    const yearsBefore = Math.floor((daysBeforeOldest + FISCAL_YEAR_END_TOLERANCE_DAYS) / DAYS_PER_FISCAL_YEAR)
    const resolvedFy = oldestAnnual.fy - yearsBefore
    const q = explicitQ ?? inferQuarterFromDaysBeforeFyEnd(daysBeforeOldest % DAYS_PER_FISCAL_YEAR)
    return `${q} FY${String(resolvedFy).slice(-2)}`
  }

  return fiscalLabelFor(endDate, fp, fy, false)
}

function attachYoyMetrics(periodsNewestFirst: FinancialPeriod[], isAnnual: boolean): FinancialPeriod[] {
  const targetDays = isAnnual ? 365 : 365
  const tolerance = 45
  return periodsNewestFirst.map((period) => {
    const prior = periodsNewestFirst.find((candidate) => {
      if (candidate.endDate >= period.endDate) return false
      const gap = calendarDaysBetween(candidate.endDate, period.endDate)
      return gap !== undefined && Math.abs(gap - targetDays) <= tolerance
    })
    const enriched: FinancialPeriod = { ...period }
    if (prior?.revenue && prior.revenue > 0 && period.revenue !== undefined) {
      enriched.revenueYoyPercent = roundOne(((period.revenue - prior.revenue) / prior.revenue) * 100)
    }
    if (prior?.dilutedShares && prior.dilutedShares > 0 && period.dilutedShares !== undefined) {
      enriched.shareCountYoyPercent = roundOne(((period.dilutedShares - prior.dilutedShares) / prior.dilutedShares) * 100)
    }
    return enriched
  })
}

/**
 * Pure XBRL US-GAAP extractor: parses SEC `companyfacts/CIK….json` into normalized quarterly
 * (with standalone Q4 derived when exact Q1+Q2+Q3+FY match) and annual financial periods.
 */
export function parseSecCompanyFacts(
  rawFacts: SecCompanyFactsApi,
  fallbackCik: string,
  fallbackName: string,
): SecFundamentalsPayload | null {
  const parsed = SecCompanyFactsApiSchema.safeParse(rawFacts)
  if (!parsed.success) return null
  const gaap = parsed.data.facts?.['us-gaap']
  if (!gaap) return null

  const revenueConcepts = [
    gaap.RevenueFromContractWithCustomerExcludingAssessedTax,
    gaap.Revenues,
    gaap.SalesRevenueNet,
    gaap.RevenueFromContractWithCustomerIncludingAssessedTax,
    gaap.SalesRevenueGoodsNet,
  ]
  const grossProfitConcepts = [gaap.GrossProfit]
  const cogsConcepts = [gaap.CostOfGoodsAndServicesSold, gaap.CostOfRevenue]
  const opIncConcepts = [gaap.OperatingIncomeLoss]
  const netIncConcepts = [gaap.NetIncomeLoss, gaap.ProfitLoss]
  const ocfConcepts = [gaap.NetCashProvidedByUsedInOperatingActivities]
  const capexConcepts = [
    gaap.PaymentsToAcquirePropertyPlantAndEquipment,
    gaap.PaymentsToAcquireProductiveAssets,
    gaap.CapitalExpendituresIncurredButNotYetPaid,
  ]
  const cashCombinedConcepts = [gaap.CashCashEquivalentsAndShortTermInvestments]
  const cashOnlyConcepts = [gaap.CashAndCashEquivalentsAtCarryingValue]
  const stInvConcepts = [gaap.ShortTermInvestments, gaap.MarketableSecuritiesCurrent, gaap.DebtSecuritiesCurrent]
  const combinedDebtConcepts = [gaap.DebtLongtermAndShorttermCombinedAmount]
  const ltDebtConcepts = [
    gaap.LongTermDebtAndCapitalLeaseObligations,
    gaap.LongTermDebtNoncurrent,
    gaap.LongTermDebt,
  ]
  const stDebtConcepts = [gaap.LongTermDebtCurrent, gaap.DebtCurrent, gaap.ShortTermBorrowings]
  const dilutedSharesConcepts = [gaap.WeightedAverageNumberOfDilutedSharesOutstanding]
  const instantSharesConcepts = [
    parsed.data.facts?.dei?.EntityCommonStockSharesOutstanding,
    gaap.CommonStockSharesOutstanding,
  ]

  const cashCombinedMap = extractInstantFacts(cashCombinedConcepts, 'USD')
  const cashOnlyMap = extractInstantFacts(cashOnlyConcepts, 'USD')
  const stInvMap = extractInstantFacts(stInvConcepts, 'USD')
  const combinedDebtMap = extractInstantFacts(combinedDebtConcepts, 'USD')
  const ltDebtMap = extractInstantFacts(ltDebtConcepts, 'USD')
  const stDebtMap = extractInstantFacts(stDebtConcepts, 'USD')
  const instantSharesMap = extractInstantFacts(instantSharesConcepts, 'shares')

  const buildSeries = (
    minDays: number,
    maxDays: number,
    isAnnual: boolean,
    annualCalendar: readonly AnnualFiscalAnchor[] = [],
  ) => {
    const revMap = extractDurationFacts(revenueConcepts, 'USD', minDays, maxDays, isAnnual)
    const gpMap = extractDurationFacts(grossProfitConcepts, 'USD', minDays, maxDays, isAnnual)
    const cogsMap = extractDurationFacts(cogsConcepts, 'USD', minDays, maxDays, isAnnual)
    const opMap = extractDurationFacts(opIncConcepts, 'USD', minDays, maxDays, isAnnual)
    const niMap = extractDurationFacts(netIncConcepts, 'USD', minDays, maxDays, isAnnual)
    const ocfMap = isAnnual
      ? extractDurationFacts(ocfConcepts, 'USD', minDays, maxDays, true)
      : extractQuarterlyCashFlowFacts(ocfConcepts)
    const capexMap = isAnnual
      ? extractDurationFacts(capexConcepts, 'USD', minDays, maxDays, true)
      : extractQuarterlyCashFlowFacts(capexConcepts)
    const sharesMap = extractDurationFacts(dilutedSharesConcepts, 'shares', minDays, maxDays, isAnnual)

    const dates = [...new Set([...revMap.keys(), ...opMap.keys(), ...niMap.keys(), ...ocfMap.keys()])]
      .sort((a, b) => b.localeCompare(a))

    const rows: FinancialPeriod[] = []
    const anchors: AnnualFiscalAnchor[] = []
    for (const endDate of dates) {
      const revFact = revMap.get(endDate)
      const opFact = opMap.get(endDate)
      const niFact = niMap.get(endDate)
      const ocfFact = ocfMap.get(endDate)
      const anchor = revFact ?? opFact ?? niFact ?? ocfFact
      if (!anchor) continue

      const revenue = revFact?.val
      const directGp = gpMap.get(endDate)?.val
      const cogs = cogsMap.get(endDate)?.val
      const grossProfit = directGp ?? (revenue !== undefined && cogs !== undefined ? revenue - cogs : undefined)
      const operatingIncome = opFact?.val
      const netIncome = niFact?.val
      const operatingCashFlow = ocfFact?.val
      const rawCapex = capexMap.get(endDate)?.val
      const capex = rawCapex === undefined ? undefined : Math.abs(rawCapex)
      const freeCashFlow = operatingCashFlow !== undefined && capex !== undefined
        ? operatingCashFlow - capex
        : undefined

      const cashCombined = nearestInstantValue(cashCombinedMap, endDate)
      const cashOnly = nearestInstantValue(cashOnlyMap, endDate)
      const stInv = nearestInstantValue(stInvMap, endDate)
      const cashAndEquivalents = cashCombined ?? (cashOnly !== undefined ? cashOnly + (stInv ?? 0) : undefined)
      const combinedDebt = nearestInstantValue(combinedDebtMap, endDate)
      const ltDebt = nearestInstantValue(ltDebtMap, endDate)
      const stDebt = nearestInstantValue(stDebtMap, endDate)
      const totalDebt = combinedDebt ?? (
        ltDebt !== undefined || stDebt !== undefined
          ? (ltDebt ?? 0) + (stDebt ?? 0)
          : undefined
      )
      const netCash = cashAndEquivalents !== undefined && totalDebt !== undefined
        ? cashAndEquivalents - totalDebt
        : undefined

      const dilutedShares = sharesMap.get(endDate)?.val ?? nearestInstantValue(instantSharesMap, endDate)
      const anchorFy = anchor.fy ?? Number(endDate.slice(0, 4))
      if (isAnnual) anchors.push({ endDate, fy: anchorFy })

      const period: FinancialPeriod = {
        endDate,
        fiscalLabel: isAnnual
          ? fiscalLabelFor(endDate, anchor.fp ?? undefined, anchor.fy ?? undefined, true)
          : quarterlyFiscalLabel(endDate, anchor.fp ?? undefined, anchor.fy ?? undefined, annualCalendar),
      }
      if (anchor.filed && isValidIsoDate(anchor.filed)) period.filedDate = anchor.filed
      if (anchor.form) period.form = anchor.form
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
      if (operatingCashFlow !== undefined) period.operatingCashFlow = operatingCashFlow
      if (capex !== undefined) period.capex = capex
      if (freeCashFlow !== undefined) period.freeCashFlow = freeCashFlow
      if (revenue && revenue > 0 && freeCashFlow !== undefined) {
        period.fcfMarginPercent = roundOne((freeCashFlow / revenue) * 100)
      }
      if (cashAndEquivalents !== undefined) period.cashAndEquivalents = cashAndEquivalents
      if (totalDebt !== undefined) period.totalDebt = totalDebt
      if (netCash !== undefined) period.netCash = netCash
      if (dilutedShares !== undefined && dilutedShares > 0) period.dilutedShares = dilutedShares
      rows.push(period)
    }
    return { anchors, rows }
  }

  const { anchors: annualCalendar, rows: rawAnnual } = buildSeries(ANNUAL_MIN_DAYS, ANNUAL_MAX_DAYS, true)
  const { rows: rawQuarterly } = buildSeries(QUARTER_MIN_DAYS, QUARTER_MAX_DAYS, false, annualCalendar)

  // Derive standalone Q4 metrics from annual FY minus Q1+Q2+Q3 whenever all 3 prior quarters exist
  // inside that fiscal year. If a partial Q4 row already exists from `12m - 9m` cash-flow
  // derivation, merge the derived Q4 income metrics into that row rather than skipping Q4.
  const derivedQ4s: FinancialPeriod[] = []
  for (const fy of rawAnnual) {
    const existingIndex = rawQuarterly.findIndex(
      (q) => Math.abs(calendarDaysBetween(q.endDate, fy.endDate) ?? 999) <= FISCAL_YEAR_END_TOLERANCE_DAYS,
    )
    const existing = existingIndex >= 0 ? rawQuarterly[existingIndex] : undefined
    if (
      existing
      && existing.revenue !== undefined
      && existing.operatingIncome !== undefined
      && existing.operatingCashFlow !== undefined
    ) {
      continue
    }
    const priorThree = rawQuarterly.filter((q) => {
      const gap = calendarDaysBetween(q.endDate, fy.endDate)
      return gap !== undefined && gap >= 60 && gap <= 320
    })
    if (priorThree.length !== 3) continue
    const sub = (read: (p: FinancialPeriod) => number | undefined): number | undefined => {
      const total = read(fy)
      if (total === undefined) return undefined
      let sum = 0
      for (const q of priorThree) {
        const val = read(q)
        if (val === undefined) return undefined
        sum += val
      }
      return total - sum
    }
    const revenue = existing?.revenue ?? sub((p) => p.revenue)
    const grossProfit = existing?.grossProfit ?? sub((p) => p.grossProfit)
    const operatingIncome = existing?.operatingIncome ?? sub((p) => p.operatingIncome)
    const netIncome = existing?.netIncome ?? sub((p) => p.netIncome)
    const operatingCashFlow = existing?.operatingCashFlow ?? sub((p) => p.operatingCashFlow)
    const derivedCapex = sub((p) => p.capex)
    const capex = existing?.capex ?? (derivedCapex === undefined ? undefined : Math.abs(derivedCapex))
    const freeCashFlow = existing?.freeCashFlow ?? (
      operatingCashFlow !== undefined && capex !== undefined
        ? operatingCashFlow - Math.abs(capex)
        : undefined
    )
    const filedDate = existing?.filedDate ?? fy.filedDate
    const form = existing?.form ?? fy.form
    const cashAndEquivalents = existing?.cashAndEquivalents ?? fy.cashAndEquivalents
    const totalDebt = existing?.totalDebt ?? fy.totalDebt
    const netCash = existing?.netCash ?? fy.netCash
    const dilutedShares = existing?.dilutedShares ?? fy.dilutedShares

    const q4: FinancialPeriod = {
      endDate: existing?.endDate ?? fy.endDate,
      fiscalLabel: `Q4 ${fy.fiscalLabel}`,
    }
    if (filedDate) q4.filedDate = filedDate
    if (form) q4.form = form
    if (revenue !== undefined) q4.revenue = revenue
    if (grossProfit !== undefined) q4.grossProfit = grossProfit
    if (revenue && revenue > 0 && grossProfit !== undefined) {
      q4.grossMarginPercent = roundOne((grossProfit / revenue) * 100)
    }
    if (operatingIncome !== undefined) q4.operatingIncome = operatingIncome
    if (revenue && revenue > 0 && operatingIncome !== undefined) {
      q4.operatingMarginPercent = roundOne((operatingIncome / revenue) * 100)
    }
    if (netIncome !== undefined) q4.netIncome = netIncome
    if (operatingCashFlow !== undefined) q4.operatingCashFlow = operatingCashFlow
    if (capex !== undefined) q4.capex = Math.abs(capex)
    if (freeCashFlow !== undefined) q4.freeCashFlow = freeCashFlow
    if (revenue && revenue > 0 && freeCashFlow !== undefined) {
      q4.fcfMarginPercent = roundOne((freeCashFlow / revenue) * 100)
    }
    if (cashAndEquivalents !== undefined) q4.cashAndEquivalents = cashAndEquivalents
    if (totalDebt !== undefined) q4.totalDebt = totalDebt
    if (netCash !== undefined) q4.netCash = netCash
    if (dilutedShares !== undefined) q4.dilutedShares = dilutedShares

    if (existingIndex >= 0) rawQuarterly[existingIndex] = q4
    else derivedQ4s.push(q4)
  }

  const allQuarterly = attachYoyMetrics(
    [...rawQuarterly, ...derivedQ4s].sort((a, b) => b.endDate.localeCompare(a.endDate)),
    false,
  ).slice(0, MAX_QUARTERLY_PERIODS)
  const allAnnual = attachYoyMetrics(rawAnnual, true).slice(0, MAX_ANNUAL_PERIODS)

  if (!allQuarterly.length && !allAnnual.length) return null

  let latestFilingDate: string | undefined
  for (const row of [...allQuarterly, ...allAnnual]) {
    if (row.filedDate && (!latestFilingDate || row.filedDate > latestFilingDate)) {
      latestFilingDate = row.filedDate
    }
  }

  const payload: SecFundamentalsPayload = {
    annual: allAnnual,
    cik: parsed.data.cik ? padCik(parsed.data.cik) : fallbackCik,
    entityName: (parsed.data.entityName ?? fallbackName).trim().slice(0, 200),
    provider: 'sec-edgar',
    quarterly: allQuarterly,
  }
  if (latestFilingDate) payload.latestFilingDate = latestFilingDate
  return SecFundamentalsPayloadSchema.parse(payload)
}

function classifySecForm(form: string): SecFilingCategory | null {
  const upper = form.trim().toUpperCase()
  if (upper === '10-K' || upper === '10-K/A' || upper === '10-Q' || upper === '10-Q/A' || upper === '20-F' || upper === '6-K') {
    return 'periodic'
  }
  if (upper === '8-K' || upper === '8-K/A') return 'event'
  if (upper.startsWith('SC 13D') || upper.startsWith('SC 13G') || upper.startsWith('SCHEDULE 13D') || upper.startsWith('SCHEDULE 13G')) {
    return 'activist'
  }
  if (upper === 'S-3' || upper === 'S-3ASR' || upper === 'S-3/A' || upper === '424B5' || upper === '424B3' || upper === 'F-3' || upper === 'F-3ASR') {
    return 'dilution'
  }
  if (upper === '4' || upper === '4/A') return 'insider'
  return null
}

/** Pure SEC submissions parser extracting key filings + activist/dilution/Form-4 risk flags. */
export function parseSecSubmissions(
  rawSubmissions: SecSubmissionsApi,
  fallbackCik: string,
  fallbackName: string,
  todayIso: string,
): SecFilingsPayload | null {
  const parsed = SecSubmissionsApiSchema.safeParse(rawSubmissions)
  if (!parsed.success || !parsed.data.filings?.recent) return null
  const recent = parsed.data.filings.recent
  const cik = padCik(parsed.data.cik ?? fallbackCik)
  const cikNumeric = String(Number(cik))
  const entityName = (parsed.data.name ?? fallbackName).trim().slice(0, 200)

  const cutoff30 = addDays(todayIso, -30)
  const cutoff90 = addDays(todayIso, -90)
  const cutoff180 = addDays(todayIso, -180)

  let activistFilings90d = 0
  let dilutionFilings180d = 0
  let form4Count30d = 0
  let latest10KDate: string | undefined
  let latest10QDate: string | undefined
  let displayedForm4 = 0
  const filings: SecFilingItem[] = []

  const total = Math.min(
    recent.form.length,
    recent.filingDate.length,
    recent.accessionNumber.length,
    recent.primaryDocument.length,
  )

  for (let index = 0; index < total; index += 1) {
    const form = recent.form[index]?.trim() ?? ''
    const filingDate = recent.filingDate[index]?.trim() ?? ''
    const accessionNumber = recent.accessionNumber[index]?.trim() ?? ''
    const primaryDocument = recent.primaryDocument[index]?.trim() ?? ''
    if (!form || !isValidIsoDate(filingDate) || !accessionNumber || !primaryDocument) continue

    const category = classifySecForm(form)
    if (!category) continue

    const upper = form.toUpperCase()
    if ((upper === '10-K' || upper === '20-F') && !latest10KDate) latest10KDate = filingDate
    if (upper === '10-Q' && !latest10QDate) latest10QDate = filingDate
    if (category === 'activist' && filingDate >= cutoff90) activistFilings90d += 1
    if (category === 'dilution' && filingDate >= cutoff180) dilutionFilings180d += 1
    if (category === 'insider' && filingDate >= cutoff30) form4Count30d += 1

    if (filings.length >= MAX_SEC_FILINGS) continue
    if (category === 'insider') {
      if (displayedForm4 >= MAX_DISPLAYED_FORM4_FILINGS) continue
      displayedForm4 += 1
    }

    const cleanDoc = primaryDocument.replace(/^\/+/, '').split('/').pop() ?? primaryDocument
    const accessionPath = accessionNumber.replaceAll('-', '')
    const url = `https://www.sec.gov/Archives/edgar/data/${cikNumeric}/${accessionPath}/${encodeURIComponent(cleanDoc)}`
    const reportDate = recent.reportDate?.[index]?.trim()
    const rawDesc = recent.primaryDocDescription?.[index]?.trim()

    const item: SecFilingItem = {
      accessionNumber: accessionNumber.slice(0, 32),
      category,
      filingDate,
      form: form.slice(0, 20),
      url,
    }
    if (reportDate && isValidIsoDate(reportDate)) item.reportDate = reportDate
    if (rawDesc) item.description = rawDesc.slice(0, 200)
    filings.push(item)
  }

  const flags: SecFilingsPayload['flags'] = {
    activistFilings90d,
    dilutionFilings180d,
    form4Count30d,
  }
  if (latest10KDate) flags.latest10KDate = latest10KDate
  if (latest10QDate) flags.latest10QDate = latest10QDate

  return SecFilingsPayloadSchema.parse({
    cik,
    entityName,
    filings,
    flags,
    provider: 'sec-edgar',
  })
}

function panelFromStoredRow<T>(
  raw: StoredPanelRow | null,
  schema: z.ZodType<T>,
  now: Date,
): StoredPanelRead<T> {
  if (!raw) return { data: null, fetchedAt: null, status: 'unfetched' }
  const row = StoredPanelRowSchema.safeParse(raw)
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
    const data = schema.parse(JSON.parse(payloadJson))
    return { data, fetchedAt, status: 'ready' }
  } catch {
    return { data: null, fetchedAt, status: 'failed' }
  }
}

/** Strictly read-only D1 lookup for SSR pages (`/options/$symbol`). */
export async function readStoredSecFundamentals(
  db: D1Database,
  symbol: string,
  now = new Date(),
): Promise<StoredPanelRead<SecFundamentalsPayload>> {
  const row = await db.prepare(
    'SELECT payload_json, status, fetched_at, failed_at FROM sec_company_facts WHERE symbol = ?',
  ).bind(EquitySymbolSchema.parse(symbol)).first<StoredPanelRow>()
  return panelFromStoredRow(row, SecFundamentalsPayloadSchema, now)
}

/** Strictly read-only D1 lookup for SSR pages (`/options/$symbol`). */
export async function readStoredSecFilings(
  db: D1Database,
  symbol: string,
  now = new Date(),
): Promise<StoredPanelRead<SecFilingsPayload>> {
  const row = await db.prepare(
    'SELECT payload_json, status, fetched_at, failed_at FROM sec_filings WHERE symbol = ?',
  ).bind(EquitySymbolSchema.parse(symbol)).first<StoredPanelRow>()
  return panelFromStoredRow(row, SecFilingsPayloadSchema, now)
}

async function claimTableRefresh(
  db: D1Database,
  table: 'sec_company_facts' | 'sec_filings',
  symbol: string,
  ttlMs: number,
  now: Date,
): Promise<boolean> {
  const nowIso = now.toISOString()
  const freshCutoff = new Date(now.getTime() - ttlMs).toISOString()
  const runningCutoff = new Date(now.getTime() - DD_REFRESH_RUN_BUDGET_MS).toISOString()
  const failedCutoff = new Date(now.getTime() - DD_FAILED_RETRY_MS).toISOString()

  const result = await db.prepare(
    `INSERT INTO ${table} (symbol, status, fetched_at, failed_at)
     VALUES (?, 'running', ?, NULL)
     ON CONFLICT(symbol) DO UPDATE SET
       status = 'running',
       fetched_at = excluded.fetched_at,
       failed_at = NULL
     WHERE julianday(${table}.fetched_at) IS NULL
       OR (${table}.status IN ('complete', 'unavailable') AND ${table}.fetched_at <= ?)
       OR (${table}.status = 'running' AND ${table}.fetched_at <= ?)
       OR (${table}.status = 'failed' AND coalesce(${table}.failed_at, ${table}.fetched_at) <= ?)`,
  ).bind(symbol, nowIso, freshCutoff, runningCutoff, failedCutoff).run()
  return (result.meta?.changes ?? 0) > 0
}

/** Attention-funded read-through cache for SEC EDGAR XBRL fundamentals. */
export async function readOrRefreshSecFundamentals(
  db: D1Database,
  symbol: string,
  now = new Date(),
  fetcher: typeof fetch = fetch,
): Promise<StoredPanelRead<SecFundamentalsPayload>> {
  const canonical = EquitySymbolSchema.parse(symbol)
  const claimed = await claimTableRefresh(db, 'sec_company_facts', canonical, SEC_FUNDAMENTALS_TTL_MS, now)
  if (!claimed) return readStoredSecFundamentals(db, canonical, now)

  const finishedAt = now.toISOString()
  try {
    const entity = await resolveSecEntity(db, canonical, now, fetcher)
    if (!entity) {
      await db.prepare(
        `UPDATE sec_company_facts
         SET cik = NULL, entity_name = NULL, latest_filing_date = NULL, payload_json = NULL,
             status = 'unavailable', fetched_at = ?, failed_at = NULL
         WHERE symbol = ?`,
      ).bind(finishedAt, canonical).run()
      return { data: null, fetchedAt: finishedAt, status: 'unavailable' }
    }
    const { data, status } = await fetchSecJson(
      `https://data.sec.gov/api/xbrl/companyfacts/CIK${entity.cik}.json`,
      SEC_MAX_FACTS_BYTES,
      SecCompanyFactsApiSchema,
      fetcher,
    )
    const parsed = status === 404 || !data ? null : parseSecCompanyFacts(data, entity.cik, entity.entityName)
    if (!parsed) {
      await db.prepare(
        `UPDATE sec_company_facts
         SET cik = ?, entity_name = ?, latest_filing_date = NULL, payload_json = NULL,
             status = 'unavailable', fetched_at = ?, failed_at = NULL
         WHERE symbol = ?`,
      ).bind(entity.cik, entity.entityName, finishedAt, canonical).run()
      return { data: null, fetchedAt: finishedAt, status: 'unavailable' }
    }
    await db.prepare(
      `UPDATE sec_company_facts
       SET cik = ?, entity_name = ?, latest_filing_date = ?, payload_json = ?,
           status = 'complete', fetched_at = ?, failed_at = NULL
       WHERE symbol = ?`,
    ).bind(
      parsed.cik,
      parsed.entityName,
      parsed.latestFilingDate ?? null,
      JSON.stringify(parsed),
      finishedAt,
      canonical,
    ).run()
    return { data: parsed, fetchedAt: finishedAt, status: 'ready' }
  } catch (error) {
    console.error('SecFundamentalsRefreshFailed', errorName(toError(error)))
    await db.prepare(
      `UPDATE sec_company_facts
       SET status = CASE WHEN payload_json IS NOT NULL THEN 'complete' ELSE 'failed' END,
           failed_at = ?
       WHERE symbol = ?`,
    ).bind(finishedAt, canonical).run()
    return readStoredSecFundamentals(db, canonical, now)
  }
}

/** Attention-funded read-through cache for SEC EDGAR primary filings & activist/dilution flags. */
export async function readOrRefreshSecFilings(
  db: D1Database,
  symbol: string,
  now = new Date(),
  fetcher: typeof fetch = fetch,
): Promise<StoredPanelRead<SecFilingsPayload>> {
  const canonical = EquitySymbolSchema.parse(symbol)
  const claimed = await claimTableRefresh(db, 'sec_filings', canonical, SEC_FILINGS_TTL_MS, now)
  if (!claimed) return readStoredSecFilings(db, canonical, now)

  const finishedAt = now.toISOString()
  const todayIso = finishedAt.slice(0, 10)
  try {
    const entity = await resolveSecEntity(db, canonical, now, fetcher)
    if (!entity) {
      await db.prepare(
        `UPDATE sec_filings
         SET cik = NULL, payload_json = NULL, status = 'unavailable', fetched_at = ?, failed_at = NULL
         WHERE symbol = ?`,
      ).bind(finishedAt, canonical).run()
      return { data: null, fetchedAt: finishedAt, status: 'unavailable' }
    }
    const { data, status } = await fetchSecJson(
      `https://data.sec.gov/submissions/CIK${entity.cik}.json`,
      SEC_MAX_SUBMISSIONS_BYTES,
      SecSubmissionsApiSchema,
      fetcher,
    )
    const parsed = status === 404 || !data ? null : parseSecSubmissions(data, entity.cik, entity.entityName, todayIso)
    if (!parsed) {
      await db.prepare(
        `UPDATE sec_filings
         SET cik = ?, payload_json = NULL, status = 'unavailable', fetched_at = ?, failed_at = NULL
         WHERE symbol = ?`,
      ).bind(entity.cik, finishedAt, canonical).run()
      return { data: null, fetchedAt: finishedAt, status: 'unavailable' }
    }
    await db.prepare(
      `UPDATE sec_filings
       SET cik = ?, payload_json = ?, status = 'complete', fetched_at = ?, failed_at = NULL
       WHERE symbol = ?`,
    ).bind(parsed.cik, JSON.stringify(parsed), finishedAt, canonical).run()
    return { data: parsed, fetchedAt: finishedAt, status: 'ready' }
  } catch (error) {
    console.error('SecFilingsRefreshFailed', errorName(toError(error)))
    await db.prepare(
      `UPDATE sec_filings
       SET status = CASE WHEN payload_json IS NOT NULL THEN 'complete' ELSE 'failed' END,
           failed_at = ?
       WHERE symbol = ?`,
    ).bind(finishedAt, canonical).run()
    return readStoredSecFilings(db, canonical, now)
  }
}

/** Test hook to clear the in-isolate SEC ticker index between mocked test suites. */
export function resetSecTickerIndexForTest(): void {
  tickerIndexCache = undefined
}
