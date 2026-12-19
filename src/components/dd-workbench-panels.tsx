import { useEffect, useState } from 'react'

import { formatMarketMetric, formatMarketPrice } from '../domain/display-format'
import {
  SymbolDdResearchResponseSchema,
  type FinancialPeriod,
  type PriceRegimeSummary,
  type SecFilingCategory,
  type SymbolDdResearchResponse,
} from '../domain/fundamentals'
import { ArrowUpRight } from './icons'
import { formatCalendarDay } from './ny-time'

const compactUsd = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1, notation: 'compact' })
const compactNum = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1, notation: 'compact' })

function formatSignedUsd(value: number | undefined): string {
  if (value === undefined) return '—'
  const sign = value < 0 ? '−' : ''
  return `${sign}$${compactUsd.format(Math.abs(value))}`
}

function formatNetCash(value: number | undefined): string {
  if (value === undefined) return '—'
  const sign = value > 0 ? '+' : value < 0 ? '−' : ''
  return `${sign}$${compactUsd.format(Math.abs(value))}`
}

function formatSignedPct(value: number | undefined): string {
  if (value === undefined) return '—'
  return `${value > 0 ? '+' : value < 0 ? '−' : ''}${formatMarketMetric(Math.abs(value))}%`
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
  if (value === undefined || Math.abs(value) < 0.05) return 'flat'
  return value > 0 ? 'up' : 'down'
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

const FILING_CATEGORY_LABELS = {
  activist: 'Activist',
  dilution: 'Dilution',
  event: '8-K',
  insider: 'Form 4',
  periodic: 'Filing',
} as const satisfies Record<SecFilingCategory, string>

function PriceRegimeStrip({ regime }: { regime: PriceRegimeSummary | null }) {
  if (!regime) return null
  const cells: Array<{ label: string; tone?: 'up' | 'down' | 'flat'; value: string }> = []
  if (regime.return1mPercent !== undefined) {
    cells.push({ label: '1M', tone: toneOf(regime.return1mPercent), value: formatSignedPct(regime.return1mPercent) })
  }
  if (regime.return3mPercent !== undefined) {
    cells.push({ label: '3M', tone: toneOf(regime.return3mPercent), value: formatSignedPct(regime.return3mPercent) })
  }
  if (regime.return6mPercent !== undefined) {
    cells.push({ label: '6M', tone: toneOf(regime.return6mPercent), value: formatSignedPct(regime.return6mPercent) })
  }
  if (regime.return1yPercent !== undefined) {
    cells.push({ label: '1Y', tone: toneOf(regime.return1yPercent), value: formatSignedPct(regime.return1yPercent) })
  }
  if (regime.vsSma200Percent !== undefined && regime.sma200 !== undefined) {
    cells.push({
      label: `vs 200d (${formatMarketPrice(regime.sma200)})`,
      tone: toneOf(regime.vsSma200Percent),
      value: formatSignedPct(regime.vsSma200Percent),
    })
  }
  if (regime.drawdownFrom52wHighPercent !== undefined) {
    cells.push({
      label: 'Off 52w high',
      tone: regime.drawdownFrom52wHighPercent <= -20 ? 'down' : 'flat',
      value: formatSignedPct(regime.drawdownFrom52wHighPercent),
    })
  }
  if (!cells.length) return null

  return (
    <section aria-label="Price regime and multi-horizon returns" className="symbol-card dd-regime-card">
      <dl className="dd-regime-strip">
        {cells.map((cell) => (
          <div key={cell.label}>
            <dt>{cell.label}</dt>
            <dd data-tone={cell.tone}>{cell.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

function FinancialsTable({ periods }: { periods: readonly FinancialPeriod[] }) {
  const revenueRows = periods.filter((row) => row.revenue !== undefined)
  const allOperatingRevenue = revenueRows.length > 0 && revenueRows.every((row) => row.revenueLabel === 'operating revenue')

  return (
    <div className="dd-table-wrap">
      <table className="dd-financials-table">
        <thead>
          <tr>
            <th scope="col">Period</th>
            <th scope="col">{allOperatingRevenue ? 'Operating revenue' : 'Revenue'}</th>
            <th scope="col">YoY</th>
            <th scope="col">Gross %</th>
            <th scope="col">Op %</th>
            <th scope="col">FCF</th>
            <th scope="col">Net Cash</th>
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
              <td>{formatPct(row.grossMarginPercent)}</td>
              <td data-tone={toneOf(row.operatingMarginPercent)}>{formatPct(row.operatingMarginPercent)}</td>
              <td data-tone={toneOf(row.freeCashFlow)}>{formatSignedUsd(row.freeCashFlow)}</td>
              <td data-tone={toneOf(row.netCash)}>{formatNetCash(row.netCash)}</td>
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
      <PriceRegimeStrip regime={research?.regime ?? null} />

      <section aria-labelledby="symbol-fundamentals-title" className="symbol-card dd-fundamentals-card">
        <div className="symbol-card-head">
          <div>
            <h2 id="symbol-fundamentals-title">Financial inflection &amp; survival</h2>
            <p className="public-page-meta">
              {secData
                ? `SEC EDGAR XBRL · CIK ${secData.cik}${secData.latestFilingDate ? ` · filed ${formatCalendarDay(secData.latestFilingDate)}` : ''}`
                : usingAdrFallback
                  ? 'Yahoo Finance quarterly statements (non-US ADR)'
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

        {positioningKpis.length > 0 && (
          <dl className="public-readings dd-positioning-grid">
            {positioningKpis.map(([label, value, tone]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd data-tone={tone}>{value}</dd>
              </div>
            ))}
          </dl>
        )}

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
              {posData.insiderTransactions.slice(0, 8).map((tx, index) => (
                <li data-kind={tx.kind} key={`${tx.filerName}-${tx.startDate ?? index}-${index}`}>
                  <div className="dd-insider-head">
                    <span className="dd-insider-kind" data-kind={tx.kind}>
                      {tx.kind === 'buy' ? 'Buy' : tx.kind === 'sale' ? 'Sale' : 'Filing'}
                    </span>
                    <strong>{tx.filerName}</strong>
                    {tx.filerRelation && <span className="dd-insider-role">{tx.filerRelation}</span>}
                    {tx.startDate && <time dateTime={tx.startDate}>{formatCalendarDay(tx.startDate)}</time>}
                  </div>
                  <div className="dd-insider-detail">
                    <span>{tx.transactionText}</span>
                    {tx.value !== undefined && tx.value > 0 && <strong>{formatSignedUsd(tx.value)}</strong>}
                    {tx.shares !== undefined && tx.shares > 0 && <small>{compactNum.format(tx.shares)} sh</small>}
                  </div>
                </li>
              ))}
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
                  <span className="dd-filing-desc">{filing.description ?? filing.accessionNumber}</span>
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
