import { useEffect, useState } from 'react'

import {
  formatMarketMetric,
  formatMarketPrice,
  formatSignedCompactUsd,
  formatSignedMarketMetric,
  signedMetricTone,
} from '../domain/display-format'
import {
  SymbolDdResearchResponseSchema,
  type FinancialPeriod,
  type SecFilingCategory,
  type SecFilingItem,
  type SymbolDdResearchResponse,
} from '../domain/fundamentals'
import { ArrowUpRight } from './icons'
import { formatCalendarDay } from './ny-time'

const compactNum = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1, notation: 'compact' })

function formatSignedUsd(value: number | undefined): string {
  if (value === undefined) return '—'
  return formatSignedCompactUsd(value)
}

function formatNetCash(value: number | undefined): string {
  if (value === undefined) return '—'
  return formatSignedCompactUsd(value, true)
}

function formatSignedPct(value: number | undefined): string {
  if (value === undefined) return '—'
  return formatSignedMarketMetric(value, '%')
}

function formatPct(value: number | undefined): string {
  if (value === undefined) return '—'
  return `${formatMarketMetric(value)}%`
}

function formatMultiple(value: number | undefined): string {
  if (value === undefined) return '—'
  return `${formatMarketMetric(value)}×`
}

function toneOf(value: number | undefined): 'up' | 'down' | 'flat' {
  if (value === undefined) return 'flat'
  return signedMetricTone(value)
}

/** Share count drop (buybacks) is favorable (`up`); significant dilution (> 3%) is flagged (`down`). */
function dilutionTone(value: number | undefined): 'up' | 'down' | 'flat' {
  if (value === undefined) return 'flat'
  if (value <= -0.5) return 'up'
  if (value >= 3) return 'down'
  return 'flat'
}

const ESTIMATE_PERIOD_LABELS = new Map<string, string>([
  ['+1q', 'Next Q'],
  ['+1y', 'Next FY'],
  ['0q', 'Curr Q'],
  ['0y', 'Curr FY'],
])

/** What `yahoo-positioning.ts` stores when the provider describes a Form 4 row with nothing. */
const UNDESCRIBED_TRANSACTION = 'Transaction'

const FILING_CATEGORY_LABELS = {
  activist: 'Activist',
  dilution: 'Dilution',
  event: 'Event',
  insider: 'Insider',
  periodic: 'Periodic',
} as const satisfies Record<SecFilingCategory, string>

const BOILERPLATE_FILING_DESC = /^(?:primary\s+document|ex-?filing\s+fees?|filing\s+fees?(?:\s+table)?|ex-?107|document|complete\s+submission\s+text\s+file)$/i

function normalizeFormToken(value: string): string {
  return value.trim().toUpperCase().replace(/^(?:FORM|SCHEDULE)\s+/, '').replace(/\s+/g, ' ')
}

function standardFilingDescription(filing: Pick<SecFilingItem, 'form' | 'reportDate'>): string {
  const form = normalizeFormToken(filing.form)
  const periodSuffix = filing.reportDate ? ` (${formatCalendarDay(filing.reportDate)})` : ''
  if (form.startsWith('10-K') || form.startsWith('20-F')) return `Annual report${periodSuffix}`
  if (form.startsWith('10-Q')) return `Quarterly report${periodSuffix}`
  if (form.startsWith('8-K') || form.startsWith('6-K')) return 'Current report'
  if (form === '4' || form === '4/A') return 'Insider transaction'
  if (form.startsWith('S-3') || form.startsWith('F-3')) return 'Shelf registration'
  if (form.startsWith('424B')) return 'Prospectus supplement'
  if (form.startsWith('SC 13D') || form.startsWith('13D')) return 'Activist stake report'
  if (form.startsWith('SC 13G') || form.startsWith('13G')) return 'Beneficial ownership report'
  return filing.reportDate ? `Period ended ${formatCalendarDay(filing.reportDate)}` : ''
}

function filingDescription(filing: SecFilingItem): string {
  const raw = filing.description?.trim()
  if (raw && !BOILERPLATE_FILING_DESC.test(raw) && normalizeFormToken(raw) !== normalizeFormToken(filing.form)) {
    return raw
  }
  return standardFilingDescription(filing)
}

function FinancialsTable({ periods }: { periods: readonly FinancialPeriod[] }) {
  const revenueRows = periods.filter((row) => row.revenue !== undefined)
  const allOperatingRevenue = revenueRows.length > 0 && revenueRows.every((row) => row.revenueLabel === 'operating revenue')

  // A measure this issuer never tags is left out rather than printed as a column of dashes.
  const showGrossMargin = periods.some((row) => row.grossMarginPercent !== undefined)
  const showNetCash = periods.some((row) => row.netCash !== undefined)

  return (
    <div className="dd-table-wrap">
      <table className="dd-financials-table">
        <thead>
          <tr>
            <th scope="col">Period</th>
            <th scope="col">{allOperatingRevenue ? 'Operating revenue' : 'Revenue'}</th>
            <th scope="col">YoY</th>
            {showGrossMargin && <th scope="col">Gross %</th>}
            <th scope="col">Op %</th>
            <th scope="col">FCF</th>
            {showNetCash && <th scope="col">Net Cash</th>}
            <th scope="col">Shares YoY</th>
          </tr>
        </thead>
        <tbody>
          {periods.map((row) => (
            <tr key={`${row.fiscalLabel}-${row.endDate}`}>
              <th scope="row">
                <strong>{row.fiscalLabel}</strong>
                <small>{row.endDate}</small>
              </th>
              <td>
                {formatSignedUsd(row.revenue)}
                {!allOperatingRevenue && row.revenueLabel && <small>{row.revenueLabel}</small>}
              </td>
              <td data-tone={toneOf(row.revenueYoyPercent)}>{formatSignedPct(row.revenueYoyPercent)}</td>
              {showGrossMargin && <td>{formatPct(row.grossMarginPercent)}</td>}
              <td data-tone={toneOf(row.operatingMarginPercent)}>{formatPct(row.operatingMarginPercent)}</td>
              <td data-tone={toneOf(row.freeCashFlow)}>{formatSignedUsd(row.freeCashFlow)}</td>
              {showNetCash && <td data-tone={toneOf(row.netCash)}>{formatNetCash(row.netCash)}</td>}
              <td data-tone={dilutionTone(row.shareCountYoyPercent)}>{formatSignedPct(row.shareCountYoyPercent)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/**
 * Attention-funded fundamental, positioning, and SEC filing panels for the Unified Ticker DD
 * Workbench (`/options/$symbol`). Renders stored D1 data immediately during SSR, then triggers
 * at most one rate-limited browser refresh when any panel has not been populated yet.
 */
export function DdWorkbenchPanels({
  initialResearch,
  symbol,
}: {
  initialResearch?: SymbolDdResearchResponse
  symbol: string
}) {
  const [fetched, setFetched] = useState<{ data?: SymbolDdResearchResponse; symbol: string } | undefined>(undefined)
  const [cadence, setCadence] = useState<'quarterly' | 'annual'>('quarterly')

  const research = fetched?.symbol === symbol ? (fetched.data ?? initialResearch) : initialResearch
  const needsFetch = !research
    || research.fundamentals.status === 'unfetched'
    || research.filings.status === 'unfetched'
    || research.positioning.status === 'unfetched'
  const refreshing = needsFetch && fetched?.symbol !== symbol

  useEffect(() => {
    if (!needsFetch) return
    const controller = new AbortController()
    void fetch('/api/public-symbol-dd-refresh', {
      body: JSON.stringify({ symbol }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
      signal: controller.signal,
    })
      .then((response) => (response.ok ? response.json() : null))
      .then((json) => {
        if (controller.signal.aborted) return
        const parsed = json ? SymbolDdResearchResponseSchema.safeParse(json) : undefined
        setFetched({ data: parsed?.success ? parsed.data : undefined, symbol })
      })
      .catch(() => {
        if (!controller.signal.aborted) setFetched({ data: undefined, symbol })
      })
    return () => controller.abort()
  }, [needsFetch, symbol])

  const secData = research?.fundamentals.data ?? null
  const filingsData = research?.filings.data ?? null
  const posData = research?.positioning.data ?? null
  const adrQuarterly = posData?.adrQuarterly ?? []

  const quarterlyRows = secData?.quarterly.length ? secData.quarterly : adrQuarterly
  const annualRows = secData?.annual ?? []
  const activeRows = cadence === 'annual' && annualRows.length > 0 ? annualRows : quarterlyRows
  const usingAdrFallback = !secData?.quarterly.length && adrQuarterly.length > 0

  const positioningKpis: Array<[string, string, ('up' | 'down' | 'flat')?]> = []
  if (posData) {
    const { ownership, shortInterest, valuation } = posData
    if (shortInterest.shortPercentOfFloat !== undefined) {
      positioningKpis.push([
        'Short % float',
        formatPct(shortInterest.shortPercentOfFloat),
        shortInterest.shortPercentOfFloat >= 10 ? 'down' : 'flat',
      ])
    }
    if (shortInterest.shortRatioDays !== undefined) {
      positioningKpis.push(['Days to cover', `${formatMarketMetric(shortInterest.shortRatioDays)}d`])
    }
    if (shortInterest.shortChangePercent !== undefined) {
      positioningKpis.push([
        'Short MoM',
        formatSignedPct(shortInterest.shortChangePercent),
        shortInterest.shortChangePercent >= 10 ? 'down' : shortInterest.shortChangePercent <= -10 ? 'up' : 'flat',
      ])
    }
    if (ownership.heldPercentInsiders !== undefined) {
      positioningKpis.push(['Insiders held', formatPct(ownership.heldPercentInsiders)])
    }
    if (ownership.heldPercentInstitutions !== undefined) {
      positioningKpis.push(['Institutions', formatPct(ownership.heldPercentInstitutions)])
    }
    if (valuation.enterpriseValue !== undefined) {
      positioningKpis.push(['Enterprise val', formatSignedUsd(valuation.enterpriseValue)])
    }
    if (valuation.enterpriseToEbitda !== undefined) {
      positioningKpis.push(['EV / EBITDA', formatMultiple(valuation.enterpriseToEbitda)])
    }
    if (valuation.enterpriseToRevenue !== undefined) {
      positioningKpis.push(['EV / Revenue', formatMultiple(valuation.enterpriseToRevenue)])
    }
    if (valuation.forwardPE !== undefined) {
      positioningKpis.push(['Forward P/E', formatMultiple(valuation.forwardPE)])
    }
    if (valuation.beta !== undefined) {
      positioningKpis.push(['Beta', formatMarketMetric(valuation.beta)])
    }
  }

  return (
    <>
      <section aria-labelledby="symbol-fundamentals-title" className="symbol-card dd-fundamentals-card">
        <div className="symbol-card-head">
          <div>
            <h2 id="symbol-fundamentals-title">Financial inflection &amp; survival</h2>
            <p className="public-page-meta">
              {secData
                ? `SEC EDGAR XBRL · CIK ${secData.cik}${secData.latestFilingDate ? ` · filed ${formatCalendarDay(secData.latestFilingDate)}` : ''}`
                : usingAdrFallback
                  ? 'Yahoo Finance quarterly statements'
                  : refreshing
                    ? 'Fetching SEC EDGAR XBRL…'
                    : research?.fundamentals.status === 'unavailable'
                      ? 'No US-GAAP XBRL filings on file (ETF or non-US issuer).'
                      : 'Loads on first visit from SEC EDGAR.'}
            </p>
          </div>
          {quarterlyRows.length > 0 && annualRows.length > 0 && (
            <div aria-label="Statement cadence" className="watch-filters" role="group">
              <button
                aria-pressed={cadence === 'quarterly'}
                className="watch-filter-chip"
                onClick={() => setCadence('quarterly')}
                type="button"
              >
                Quarterly
              </button>
              <button
                aria-pressed={cadence === 'annual'}
                className="watch-filter-chip"
                onClick={() => setCadence('annual')}
                type="button"
              >
                Annual
              </button>
            </div>
          )}
        </div>
        {activeRows.length > 0 && <FinancialsTable periods={activeRows} />}
      </section>

      <section aria-labelledby="symbol-positioning-title" className="symbol-card dd-positioning-card">
        <div className="symbol-card-head">
          <div>
            <h2 id="symbol-positioning-title">Positioning, valuation &amp; insiders</h2>
            <p className="public-page-meta">
              {posData
                ? posData.delayNote
                : refreshing
                  ? 'Fetching positioning & insider tape…'
                  : research?.positioning.status === 'unavailable'
                    ? 'No positioning or insider filings reported for this instrument.'
                    : 'Loads on first visit from Yahoo Finance.'}
            </p>
          </div>
        </div>

        {filingsData && (filingsData.flags.dilutionFilings180d > 0 || filingsData.flags.activistFilings90d > 0 || filingsData.flags.form4Count30d > 0) && (
          <div className="dd-risk-flags" aria-label="SEC filing flags">
            {filingsData.flags.dilutionFilings180d > 0 && (
              <span className="dd-flag-pill" data-tone="risk">
                Dilution alert: {filingsData.flags.dilutionFilings180d} S-3 / 424B5 {filingsData.flags.dilutionFilings180d === 1 ? 'filing' : 'filings'} (180d)
              </span>
            )}
            {filingsData.flags.activistFilings90d > 0 && (
              <span className="dd-flag-pill" data-tone="signal">
                Activist: {filingsData.flags.activistFilings90d} SC 13D/G {filingsData.flags.activistFilings90d === 1 ? 'filing' : 'filings'} (90d)
              </span>
            )}
            {filingsData.flags.form4Count30d > 0 && (
              <span className="dd-flag-pill" data-tone="neutral">
                {filingsData.flags.form4Count30d} Form 4 {filingsData.flags.form4Count30d === 1 ? 'filing' : 'filings'} (30d)
              </span>
            )}
          </div>
        )}

        {positioningKpis.length > 0 && (() => {
          const remainder = positioningKpis.length % 3
          return (
            <dl
              className="public-readings symbol-readings-grid dd-positioning-grid"
              data-fives={positioningKpis.length % 5 === 0 ? 'true' : undefined}
              data-odd={positioningKpis.length % 2 === 1 ? 'true' : undefined}
            >
              {positioningKpis.map(([label, value, tone], index) => {
                const isLast = index === positioningKpis.length - 1
                const span = isLast && remainder !== 0 ? 4 - remainder : 1
                return (
                  <div data-span={span > 1 ? String(span) : undefined} key={label}>
                    <dt>{label}</dt>
                    <dd data-tone={tone}>{value}</dd>
                  </div>
                )
              })}
            </dl>
          )
        })()}

        {posData && posData.estimates.length > 0 && (
          <div className="dd-subblock">
            <h3>Consensus forward estimates</h3>
            <div className="dd-table-wrap">
              <table className="dd-financials-table dd-estimates-table">
                <thead>
                  <tr>
                    <th scope="col">Horizon</th>
                    <th scope="col">Rev Est</th>
                    <th scope="col">Rev YoY</th>
                    <th scope="col">EPS Est</th>
                    <th scope="col">EPS YoY</th>
                    <th scope="col">Analysts</th>
                  </tr>
                </thead>
                <tbody>
                  {posData.estimates.map((est) => (
                    <tr key={est.period}>
                      <th scope="row">
                        <strong>{ESTIMATE_PERIOD_LABELS.get(est.period) ?? est.period}</strong>
                        {est.endDate && <small>{est.endDate}</small>}
                      </th>
                      <td>{formatSignedUsd(est.revenueEstimate)}</td>
                      <td data-tone={toneOf(est.revenueGrowthPercent)}>{formatSignedPct(est.revenueGrowthPercent)}</td>
                      <td>{est.epsEstimate === undefined ? '—' : formatMarketPrice(est.epsEstimate)}</td>
                      <td data-tone={toneOf(est.epsGrowthPercent)}>{formatSignedPct(est.epsGrowthPercent)}</td>
                      <td>{est.analystCount ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {posData && posData.insiderTransactions.length > 0 && (
          <div className="dd-subblock">
            <h3>Recent Form 4 insider activity</h3>
            <ul className="dd-insiders-list">
              {posData.insiderTransactions.slice(0, 8).map((tx, index) => {
                const shares = tx.shares !== undefined && tx.shares > 0 ? <small>{compactNum.format(tx.shares)} sh</small> : null
                const hasValue = tx.value !== undefined && tx.value > 0
                // The provider's bare "Transaction" says nothing the row does not, so the row stays one line.
                const hasDetail = hasValue || tx.transactionText !== UNDESCRIBED_TRANSACTION
                return (
                  <li data-kind={tx.kind} key={`${tx.filerName}-${tx.startDate ?? index}-${index}`}>
                    <div className="dd-insider-head">
                      <span className="dd-insider-kind" data-kind={tx.kind}>
                        {tx.kind === 'buy' ? 'Buy' : tx.kind === 'sale' ? 'Sale' : 'Filing'}
                      </span>
                      <strong>{tx.filerName}</strong>
                      {tx.filerRelation && <span className="dd-insider-role">{tx.filerRelation}</span>}
                      <span className="dd-insider-meta">
                        {!hasDetail && shares}
                        {tx.startDate && <time dateTime={tx.startDate}>{formatCalendarDay(tx.startDate)}</time>}
                      </span>
                    </div>
                    {hasDetail && (
                      <div className="dd-insider-detail">
                        <span>{tx.transactionText}</span>
                        {hasValue && <strong>{formatSignedUsd(tx.value)}</strong>}
                        {shares}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
        )}
      </section>

      {filingsData && filingsData.filings.length > 0 && (
        <section aria-labelledby="symbol-filings-title" className="symbol-card dd-filings-card">
          <div className="symbol-card-head">
            <h2 id="symbol-filings-title">SEC primary filings</h2>
            <p className="public-page-meta">
              CIK {filingsData.cik}
              {filingsData.flags.latest10KDate ? ` · 10-K ${formatCalendarDay(filingsData.flags.latest10KDate)}` : ''}
              {filingsData.flags.latest10QDate ? ` · 10-Q ${formatCalendarDay(filingsData.flags.latest10QDate)}` : ''}
            </p>
          </div>
          <ul className="dd-filings-list">
            {filingsData.filings.slice(0, 14).map((filing) => (
              <li data-category={filing.category} key={filing.accessionNumber}>
                <a href={filing.url} rel="noreferrer" target="_blank">
                  <span className="dd-filing-form" data-category={filing.category}>{filing.form}</span>
                  <span className="dd-filing-tag">{FILING_CATEGORY_LABELS[filing.category]}</span>
                  <span className="dd-filing-desc">{filingDescription(filing)}</span>
                  <time dateTime={filing.filingDate}>{formatCalendarDay(filing.filingDate)}</time>
                  <ArrowUpRight aria-hidden="true" />
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  )
}
