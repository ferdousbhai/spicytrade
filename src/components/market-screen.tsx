import { memo, useCallback, useId, useMemo, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { ArrowDown, ArrowUp, ArrowUpRight, MagnifyingGlass, Star, X } from './icons'

import { Button } from '#/components/ui/button'
import { Card, CardContent, CardHeader } from '#/components/ui/card'
import { Drawer, DrawerClose, DrawerContent, DrawerTitle } from '#/components/ui/drawer'
import { Empty, EmptyDescription, EmptyHeader } from '#/components/ui/empty'
import { Progress } from '#/components/ui/progress'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '#/components/ui/table'
import { equitySymbolFromModelText } from '../domain/instrument'
import { symbolPagePath, thesisPagePath } from '../domain/site'
import {
  latestThesisCheckIn,
  THESIS_UPDATE_LABELS,
  thesisTone,
  type PublicThesesResponse,
  type ThesisWithUpdates,
  type WatchingSetup,
} from '../domain/thesis'
import { RecommendationCard } from './brief-card'
import { cn } from '#/lib/utils'
import { BRIEF_DIRECTION_LABELS, type BriefRecommendation, type BriefWatch, type DailyBrief } from '../domain/brief'
import {
  catalystCountdown,
  catalystKindName,
  catalystLabel,
  catalystSourceLink,
  catalystTimingLabel,
  marketDate,
  nextCatalystsBySymbol,
  upcomingCatalystsForSymbol,
  type Catalyst,
} from '../domain/catalyst'
import {
  calendarDaysBetween,
  frontExpectedMove,
  isCrushRisk,
  thirtyDayExpectedMove,
} from '../domain/expected-move'
import {
  formatSignedMarketMetric,
  signedMetricTone,
} from '../domain/display-format'
import {
  fiftyTwoWeekPosition,
  formatMarketMetric,
  formatMarketPrice,
  issuerName,
  volatilityVerdict,
  yearClosesWithLivePrice,
  type IvTermStructure,
  type Ticker,
  type PublicSymbolLookup,
  type VolatilityVerdict,
} from '../domain/market'
import { sourceHost } from '../domain/https-url'
import { EVIDENCE_STANCE_LABELS } from '../domain/symbol-evidence'
import { useCatalystSearch } from '../data/catalyst-refresh'
import { usePublicCatalysts } from '../data/public-catalysts'
import { loadSymbolEvidence } from '../data/symbol-evidence'
import { useSymbolRead } from '../data/symbol-read'
import { useYearCandles } from '../data/year-candles'
import { Disclaimer } from './disclaimer'
import { useSymbolSearch, type SymbolSearchState } from '../data/symbol-search'
import { CatalystStories } from './catalyst-stories'
import { formatCalendarDay, nyDate } from './ny-time'
import { ConnectTastytrade } from './tastytrade-connection'
import { compactElapsedLabel, useElapsedLabel } from './top-bar'

const verdictCopy = {
  cheap: 'Cheap',
  fair: 'Fair',
  rich: 'Expensive',
  unavailable: 'Unavailable',
} satisfies Record<VolatilityVerdict, string>

const compactFormatter = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 1,
  notation: 'compact',
})

function compactMetric(value: number | undefined, prefix = ''): string {
  if (value === undefined) return '—'
  const formatted = compactFormatter.format(Math.abs(value))
  if (formatted === '0') return `${prefix}0`
  return `${value < 0 ? '−' : ''}${prefix}${formatted}`
}

function formatSignedMetric(value: number | undefined, suffix: string): string {
  if (value === undefined) return '—'
  return formatSignedMarketMetric(value, suffix)
}

function assetLabel(ticker: Pick<Ticker, 'assetType'>): string | undefined {
  return ticker.assetType === 'etf' ? 'ETF' : ticker.assetType === 'index' ? 'Index' : undefined
}

type SortDirection = 'asc' | 'desc'
type SortKey = 'marketCap' | 'year' | 'volume' | 'premium' | 'liquidity'
type Sort = { direction: SortDirection; key: SortKey }

/** The breakpoint where the table shows its own 1Y column instead of FocusYearChart. */
const WIDE_VIEWPORT = '(min-width: 1120px)'
/**
 * Below this the table gives way to a list. Eight columns need 850px, and a phone showed the
 * first three of them with the price off the right edge; a list keeps every row one screen
 * wide. It is the same bound the focus card stacks at, so both surfaces change shape together.
 */
const NARROW_VIEWPORT = '(max-width: 959px)'

function useMediaQuery(query: string): boolean {
  // Both callbacks are stable per query: React keys the subscription on the subscribe
  // identity, so a closure rebuilt on every render re-added the change listener on every
  // commit, and this screen commits on every live quote. The query list itself is still
  // resolved inside them, so a renderer without matchMedia (jsdom, or a server pass reading
  // the server snapshot instead) never touches `window` at all.
  const subscribe = useCallback((onChange: () => void) => {
    const list = window.matchMedia?.(query)
    list?.addEventListener('change', onChange)
    return () => list?.removeEventListener('change', onChange)
  }, [query])
  const getSnapshot = useCallback(() => window.matchMedia?.(query).matches ?? false, [query])
  return useSyncExternalStore(subscribe, getSnapshot, () => false)
}

// Compact rows show the active ranking metric so the ordering is visible.
type ListMetric = 'change' | SortKey
const LIST_METRIC_LABELS = {
  change: 'Day change',
  marketCap: 'Market cap',
  premium: 'IV rank',
  volume: 'Volume',
  year: '1Y return',
  liquidity: 'Liquidity',
} satisfies Record<ListMetric, string>

type ListPill = { tone: 'down' | 'flat' | 'up' | VolatilityVerdict; value: string }

function changeTone(percent: number | undefined): 'up' | 'down' | 'flat' {
  return percent === undefined ? 'flat' : signedMetricTone(percent)
}

/**
 * How old a row's volatility readings are, read at render. Rows re-render with every snapshot
 * and live tick, which is at least as often as an hour-granular age can change meaningfully.
 */
function metricsAgeLabel(ticker: Pick<Ticker, 'metricsUpdatedAt'>): string | undefined {
  return ticker.metricsUpdatedAt === undefined ? undefined : compactElapsedLabel(ticker.metricsUpdatedAt, Date.now())
}

function listPill(ticker: Ticker, metric: ListMetric): ListPill {
  switch (metric) {
    case 'change':
      return {
        tone: changeTone(ticker.changePercent),
        value: formatSignedMetric(ticker.changePercent, '%'),
      }
    case 'premium': {
      // The verdict keeps the rank that produced it beside it, as the table's premium cell does,
      // and the age of both: the provider computes them on its own schedule.
      const verdict = volatilityVerdict(ticker)
      const rank = formatIfReported(ticker.ivRank, formatMarketMetric)
      const age = metricsAgeLabel(ticker)
      return {
        tone: verdict,
        value: [verdictCopy[verdict] + (rank === undefined ? '' : ` ${rank}`), age].filter(Boolean).join(' · '),
      }
    }
    case 'liquidity':
      return { tone: 'flat', value: liquidityLabel(ticker) ?? '—' }
    case 'volume':
      return { tone: 'flat', value: compactMetric(ticker.volume) }
    case 'year': {
      const move = yearReturn(ticker)
      return { tone: changeTone(move), value: formatSignedMetric(move, '%') }
    }
    case 'marketCap':
      return { tone: 'flat', value: compactMetric(ticker.marketCap, '$') }
  }
}

/**
 * Each header carries its column's cell class, because the column widths live on those classes:
 * a table with no rows otherwise sized its columns from the header labels alone and the headers
 * shifted under a search that matched nothing.
 */
type MarketColumn = {
  cellClass: string
  defaultDirection: SortDirection
  key: SortKey | 'symbol' | 'price'
  label: string
}
const MARKET_COLUMNS: MarketColumn[] = [
  { cellClass: 'instrument-cell', defaultDirection: 'asc', key: 'symbol', label: 'Instrument' },
  { cellClass: 'market-cap-cell', defaultDirection: 'desc', key: 'marketCap', label: 'Market cap' },
  { cellClass: 'price-cell', defaultDirection: 'desc', key: 'price', label: 'Price' },
  { cellClass: 'year-cell', defaultDirection: 'desc', key: 'year', label: '1Y' },
  { cellClass: 'volume-cell', defaultDirection: 'desc', key: 'volume', label: 'Volume' },
  { cellClass: 'premium-cell', defaultDirection: 'desc', key: 'premium', label: 'IV rank' },
  { cellClass: 'liquidity-cell', defaultDirection: 'desc', key: 'liquidity', label: 'Liquidity' },
]

// Symbols and nominal share prices identify instruments; neither ranks opportunities.
type SortColumn = MarketColumn & { key: SortKey }
const isSortColumn = (column: MarketColumn): column is SortColumn => column.key !== 'price' && column.key !== 'symbol'

function hasPremiumReading(ticker: Pick<Ticker, 'ivIndex' | 'ivRank'>): boolean {
  return ticker.ivIndex !== undefined || ticker.ivRank !== undefined
}

/**
 * Percent move across the cached year. The anchor rides the snapshot and the current price is
 * Yahoo EOD close (or live tastytrade when connected).
 */
function yearReturn(ticker: Pick<Ticker, 'price' | 'yearAgoClose'>): number | undefined {
  const first = ticker.yearAgoClose
  if (ticker.price === undefined || first === undefined || first <= 0) return undefined
  return ((ticker.price - first) / first) * 100
}

const SPARK_WIDTH = 100
const SPARK_HEIGHT = 26
const SPARK_TOP_INSET = 2
const SPARK_BOTTOM_INSET = 3
const SPARK_VIEW_BOX = `0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`

function sparkY(value: number, low: number, span: number): number {
  const drawable = SPARK_HEIGHT - SPARK_TOP_INSET - SPARK_BOTTOM_INSET
  return SPARK_HEIGHT - SPARK_BOTTOM_INSET - ((value - low) / span) * drawable
}

function YearSparkline({ closes, tone }: { closes: readonly number[]; tone?: 'up' | 'down' | 'flat' }) {
  const gradientId = useId()
  const step = SPARK_WIDTH / (closes.length - 1)
  const low = Math.min(...closes)
  const span = Math.max(...closes) - low || 1
  const coords = closes.map((close, index) => [index * step, sparkY(close, low, span)] as const)
  const line = coords.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' ')
  const first = coords[0]!
  const last = coords[coords.length - 1]!
  const area = `${first[0].toFixed(2)},${SPARK_HEIGHT} ${line} ${last[0].toFixed(2)},${SPARK_HEIGHT}`
  const derived = tone ?? changeTone(closes[closes.length - 1]! - closes[0]!)
  return (
    <svg aria-hidden="true" className="sparkline year-sparkline" data-tone={derived} preserveAspectRatio="none" viewBox={SPARK_VIEW_BOX}>
      <defs>
        <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity="0.24" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <polygon fill={`url(#${gradientId})`} points={area} />
      <polyline points={line} />
      <circle cx={last[0]} cy={last[1]} r="1.8" />
    </svg>
  )
}

function FocusYearChart({ closes, movePercent }: { closes: readonly number[]; movePercent: number | undefined }) {
  const gradientId = useId()
  const width = 320
  const height = 76
  const topPad = 6
  const bottomPad = 6
  const low = Math.min(...closes)
  const high = Math.max(...closes)
  const span = high - low || 1
  const step = width / (closes.length - 1)
  const coords = closes.map((close, index) => [
    index * step,
    height - bottomPad - ((close - low) / span) * (height - topPad - bottomPad),
  ] as const)
  const line = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')
  const last = coords[coords.length - 1]!
  const area = `0,${height} ${line} ${width},${height}`
  // A partial-year listing has no 1Y move, so its line stays flat, as the table draws it.
  const tone = changeTone(movePercent)
  return (
    <div className="focus-year-chart" data-tone={tone}>
      <div className="focus-year-head">
        <span>1Y trajectory</span>
        <strong data-tone={tone}>{formatSignedMetric(movePercent, '%')}</strong>
      </div>
      <svg aria-hidden="true" preserveAspectRatio="none" viewBox={`0 0 ${width} ${height}`}>
        <defs>
          <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.28" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <line className="chart-grid" x1="0" x2={width} y1={height * 0.25} y2={height * 0.25} />
        <line className="chart-grid" x1="0" x2={width} y1={height * 0.5} y2={height * 0.5} />
        <line className="chart-grid" x1="0" x2={width} y1={height * 0.75} y2={height * 0.75} />
        <polygon fill={`url(#${gradientId})`} points={area} />
        <polyline className="chart-line" points={line} />
        <circle className="chart-dot" cx={last[0]} cy={last[1]} r="3" />
      </svg>
    </div>
  )
}

const METER_SEGMENTS = [0, 1, 2, 3, 4] as const

/** Five-segment visual bar for 0–100 readings (IV rank, IV percentile) or 0–5 liquidity. */
function SegmentMeter({
  filled,
  tone,
  variant = 'bars',
}: {
  filled: number
  tone: 'cheap' | 'fair' | 'rich' | 'neutral'
  variant?: 'bars' | 'dots'
}) {
  return (
    <span aria-hidden="true" className={`segment-meter segment-meter-${variant}`} data-tone={tone}>
      {METER_SEGMENTS.map((segment) => (
        <span data-filled={segment < filled ? 'true' : undefined} key={segment} />
      ))}
    </span>
  )
}

function segmentsFromPercent(value: number | undefined): number {
  if (value === undefined) return 0
  return Math.max(0, Math.min(5, Math.round(value / 20)))
}

function segmentsFromLiquidity(value: number | undefined): number {
  if (value === undefined) return 0
  return Math.max(0, Math.min(5, Math.round(value)))
}

const SORT_METRICS = {
  marketCap: (ticker) => ticker.marketCap,
  year: (ticker) => yearReturn(ticker),
  volume: (ticker) => ticker.volume,
  premium: (ticker) => ticker.ivRank,
  liquidity: (ticker) => ticker.liquidity,
} satisfies Record<SortKey, (ticker: Ticker) => number | undefined>

function compareBySort(left: Ticker, right: Ticker, sort: Sort): number {
  const leftValue = SORT_METRICS[sort.key](left)
  const rightValue = SORT_METRICS[sort.key](right)
  if (leftValue === undefined || rightValue === undefined) {
    return Number(leftValue === undefined) - Number(rightValue === undefined)
  }
  const delta = leftValue - rightValue
  return sort.direction === 'asc' ? delta : -delta
}

function termStructureLabel(term: IvTermStructure): string {
  const spread = term.frontIv - term.backIv // positive: front over back
  if (Math.abs(spread) < 1) return 'Flat'
  return spread > 0
    ? `Front +${formatMarketMetric(spread)} pts`
    : `Back +${formatMarketMetric(Math.abs(spread))} pts`
}

function formatIfReported<T, R = string>(reading: T | undefined, format: (reading: T) => R): R | undefined {
  return reading === undefined ? undefined : format(reading)
}

function liquidityLabel(ticker: Pick<Ticker, 'liquidity'>): string | undefined {
  return formatIfReported(ticker.liquidity, (liquidity) => `${formatMarketMetric(liquidity)}/5`)
}

function expectedMoveLabel(ticker: Ticker, marketDay: string): string | undefined {
  const front = frontExpectedMove(ticker, marketDay)
  if (front) return `±${formatMarketMetric(front.percent)}% (${formatCalendarDay(front.expiration)})`
  const thirty = thirtyDayExpectedMove(ticker)
  if (thirty) return `±${formatMarketMetric(thirty.impliedPercent)}% (30d)`
  return undefined
}

/**
 * The focus metrics sit in one horizontal row under the gauges; the stylesheet spreads them across
 * as many columns as there are reported signals (up to three).
 */
const FOCUS_TAPE_ROWS = 1

function tapeColumnsStyle(count: number): CSSProperties {
  // SAFETY: a custom property is a valid style key the CSSProperties type does not enumerate.
  return { '--tape-columns': Math.ceil(count / FOCUS_TAPE_ROWS) } as CSSProperties
}

type TapeCell = {
  label: string
  meter?: { filled: number; tone: 'cheap' | 'fair' | 'rich' | 'neutral'; variant?: 'bars' | 'dots' }
  title: string
  tone?: 'up' | 'down' | 'flat'
  value: string
}

/**
 * The five options-specific signals NOT already shown in the Watchlist table:
 * implied move, 30-day realized volatility (HV30), 5-day IV shift, IV percentile, and
 * forward term-structure slope. Everything already visible in the table (IV, IV rank, verdict,
 * market cap, volume, liquidity) stays in the table rather than repeating here.
 */
const FOCUS_TAPE: ReadonlyArray<[label: string, title: string, read: (ticker: Ticker, marketDay: string) => Omit<TapeCell, 'label' | 'title'> | undefined]> = [
  ['Implied move', '1-standard-deviation price move priced into options.', (ticker, marketDay) => {
    const value = expectedMoveLabel(ticker, marketDay)
    return value === undefined ? undefined : { value }
  }],
  ['HV30', '30-day realized historical volatility of the underlying stock.', (ticker) => formatIfReported(ticker.historicalVolatility30Day, (hv) => ({
    value: `${formatMarketMetric(hv)}%`,
  }))],
  ['IV 5d', 'Five-day change in implied volatility index points.', (ticker) => formatIfReported(ticker.ivIndex5DayChange, (delta) => ({
    tone: delta > 0.5 ? 'down' : delta < -0.5 ? 'up' : 'flat',
    value: formatSignedMetric(delta, ' pts'),
  }))],
  ['IV percentile', 'Share of trading days over the past year when IV was lower than today.', (ticker) => formatIfReported(ticker.ivPercentile, (pct) => ({
    meter: { filled: segmentsFromPercent(pct), tone: 'neutral' },
    value: `${formatMarketMetric(pct)}%`,
  }))],
  ['Term slope', 'Near-term expiry IV minus the next expiry IV. Positive flags pre-event IV crush risk.', (ticker) => formatIfReported(ticker.ivTermStructure, (term) => ({
    tone: term.frontIv - term.backIv > 1 ? 'down' : 'flat',
    value: termStructureLabel(term),
  }))],
]

function focusTape(ticker: Ticker, marketDay: string): TapeCell[] {
  return FOCUS_TAPE.flatMap<TapeCell>(([label, title, read]) => {
    const cell = read(ticker, marketDay)
    return cell === undefined ? [] : [{ label, title, ...cell }]
  })
}

/** Two weekly option cycles: the window where pre-earnings IV expansion and crush matter most. */
const EARNINGS_WINDOW_DAYS = 14
/** Drawdown threshold from 52-week high for deep-value / turnaround LEAPS screening. */
const DRAWDOWN_THRESHOLD_RATIO = 0.7

type WatchFilter = 'all' | 'brief' | 'drawdown' | 'earnings' | 'cheap' | 'crush'
/** The filters that read tastytrade volatility metrics, so exist only with a connection. */
const QUOTE_FILTERS: ReadonlySet<WatchFilter> = new Set(['cheap', 'crush'])

function isDeepDrawdown(ticker: Pick<Ticker, 'price' | 'yearHigh'>): boolean {
  return ticker.price !== undefined && ticker.yearHigh !== undefined && ticker.yearHigh > 0 && ticker.price <= ticker.yearHigh * DRAWDOWN_THRESHOLD_RATIO
}

function hasUpcomingEarnings(ticker: Ticker, catalysts: readonly Catalyst[], marketDay: string): boolean {
  return catalysts.some((catalyst) => {
    if (catalyst.symbol !== ticker.symbol || catalyst.kind !== 'earnings') return false
    const days = calendarDaysBetween(marketDay, catalyst.date)
    return days !== undefined && days >= 0 && days <= EARNINGS_WINDOW_DAYS
  })
}

function matchesWatchFilter(
  ticker: Ticker,
  filter: WatchFilter,
  briefSymbols: ReadonlySet<string>,
  catalysts: readonly Catalyst[],
  marketDay: string,
): boolean {
  switch (filter) {
    case 'all': return true
    case 'brief': return briefSymbols.has(ticker.symbol)
    case 'drawdown': return isDeepDrawdown(ticker)
    case 'earnings': return hasUpcomingEarnings(ticker, catalysts, marketDay)
    case 'cheap': return volatilityVerdict(ticker) === 'cheap'
    case 'crush': return isCrushRisk(ticker)
  }
}

/** The table's empty state and the status line above a partial list say the same thing. */
const SYMBOL_SEARCH_FAILED = 'Symbol search unavailable; showing loaded list.'

/** What an empty table says depends on how far the search got, not just that it found nothing. */
function searchEmptyMessage(query: string, status: SymbolSearchState['status'], filter: WatchFilter): string {
  if (!query) return filter === 'all' ? 'The watchlist is empty.' : 'No symbols match this filter.'
  if (status === 'searching') return `Searching for "${query}"\u2026`
  if (status === 'failed') return SYMBOL_SEARCH_FAILED
  return 'No listed symbol matches.'
}

/**
 * An empty calendar is one whose search is running, one whose search or read did not finish, one
 * a search just confirmed has nothing on it, or one this browser has not seen searched -- and only
 * a confirmed search may say nothing is scheduled.
 */
function RunwayEmpty({
  confirmedEmpty,
  failed,
  readFailed,
  searching,
}: {
  confirmedEmpty: boolean
  failed: boolean
  readFailed: boolean
  searching: boolean
}) {
  const [heading, detail] = searching
    ? ['Searching for catalysts\u2026', '']
    : failed
    ? ['Catalyst search failed.', ' Calendar unknown.']
    : readFailed
    ? ['Calendar didn’t load.', ' Status unknown.']
    : confirmedEmpty
    ? ['Searched; no catalysts scheduled.', '']
    : ['No catalysts on file.', '']
  return (
    <div className="runway-empty" aria-live="polite">
      <p><strong>{heading}</strong>{detail}</p>
    </div>
  )
}

function CatalystRunway({
  catalysts,
  confirmedEmpty,
  failed,
  now,
  readFailed,
  searching,
  symbol,
}: {
  catalysts: readonly Catalyst[]
  confirmedEmpty: boolean
  failed: boolean
  now: Date
  /** The symbol's full rows could not be read, so the calendar shown may be missing some. */
  readFailed: boolean
  searching: boolean
  symbol: string
}) {
  const upcoming = upcomingCatalystsForSymbol(symbol, catalysts, now)

  return (
    <section className="focus-runway" aria-label="What&rsquo;s coming">
      {upcoming.length
        ? (
            <>
              <ol className="runway">
                {upcoming.map((catalyst, index) => {
                  const source = catalystSourceLink(catalyst)
                  return (
                    <li className={cn('runway-event', catalyst.confidence, index === 0 && 'next')} key={catalyst.id}>
                      <div className="runway-when">
                        <strong>{catalystCountdown(catalyst, now)}</strong>
                        <time dateTime={catalyst.date}>
                          {formatCalendarDay(catalyst.date)}
                        </time>
                      </div>
                      <span aria-hidden="true" className="runway-mark" />
                      <div className="runway-body">
                        {/* The date the source last stated this, so an estimate that has not been
                            revisited in months reads as exactly that. */}
                        <p className="runway-kind">
                          <span>
                            {[catalystKindName(catalyst.kind), catalystTimingLabel(catalyst.timing)]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                          <span>
                            {catalyst.confidence} · as of{' '}
                            <time dateTime={catalyst.updatedAt}>{nyDate.format(new Date(catalyst.updatedAt))}</time>
                          </span>
                        </p>
                        <strong>{catalyst.title}</strong>
                        {catalyst.description && <p className="runway-detail">{catalyst.description}</p>}
                        {source && (
                          <a href={source.url} rel="noreferrer" target="_blank">
                            {source.host}<ArrowUpRight aria-hidden="true" />
                          </a>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ol>
              {searching && (
                <p className="runway-searching" aria-live="polite">
                  <span aria-hidden="true" /> Searching for more catalysts…
                </p>
              )}
              {failed && !searching && (
                <p className="runway-searching" aria-live="polite">
                  Catalyst search didn’t finish.
                </p>
              )}
              {readFailed && (
                <p className="runway-searching" aria-live="polite">
                  Full calendar didn’t load; showing stored dates.
                </p>
              )}
            </>
          )
        : (
            <RunwayEmpty
              confirmedEmpty={confirmedEmpty}
              failed={failed}
              readFailed={readFailed}
              searching={searching}
            />
          )}
    </section>
  )
}

/** A durable active thesis for this symbol, shown in the Watch focus inspector across days. */
function ActiveThesisFocusSection({
  thesis,
}: {
  thesis: ThesisWithUpdates
}) {
  const { score } = thesis
  const checkIn = latestThesisCheckIn(thesis.updates)
  return (
    <section aria-labelledby="focus-recommendation-title" className="focus-recommendation">
      <header className="focus-eyebrow">
        <h3 id="focus-recommendation-title">
          Active DD <time dateTime={thesis.openedDate}>{formatCalendarDay(thesis.openedDate)}</time>
        </h3>
        <a className="focus-dd-link" href={thesisPagePath(thesis.id)}>Full dossier →</a>
      </header>
      <div className="brief-card">
        <div className="brief-card-head">
          <a className="trade-line trade-link" href={thesisPagePath(thesis.id)}>{thesis.trade}</a>
          <div className="brief-card-tags">
            <span className="brief-dir-pill" data-direction={thesis.direction}>
              {BRIEF_DIRECTION_LABELS[thesis.direction]}
            </span>
            {thesis.horizon && <span className="brief-horizon-pill">{thesis.horizon}</span>}
          </div>
        </div>
        {score && (
          <div className="thesis-score-strip">
            <span className="thesis-score-metric">
              <em>Move to <time dateTime={score.asOf}>{formatCalendarDay(score.asOf)}</time></em>
              <strong data-tone={thesisTone(thesis)}>{formatSignedMetric(score.movePercent, '%')}</strong>
            </span>
            {score.vsSpyPercent !== null && (
              <span className="thesis-score-metric">
                <em>vs SPY</em>
                <strong data-tone={changeTone(score.vsSpyPercent)}>{formatSignedMetric(score.vsSpyPercent, '%')}</strong>
              </span>
            )}
          </div>
        )}
        {(thesis.variant || thesis.killSwitch) && (
          <dl className="brief-dossier">
            {thesis.variant && (
              <div data-kind="variant">
                <dt>Variant view</dt>
                <dd>{thesis.variant}</dd>
              </div>
            )}
            {thesis.killSwitch && (
              <div data-kind="kill-switch">
                <dt>Kill switch</dt>
                <dd>{thesis.killSwitch}</dd>
              </div>
            )}
          </dl>
        )}
        {checkIn && (
          <div className="thesis-checkin" data-kind={checkIn.kind}>
            <span className="thesis-checkin-tag">
              {THESIS_UPDATE_LABELS[checkIn.kind]} ·{' '}
              <time dateTime={checkIn.marketDate}>{formatCalendarDay(checkIn.marketDate)}</time>
            </span>
            <p>{checkIn.note}</p>
          </div>
        )}
      </div>
      <Disclaimer className="focus-disclaimer" />
    </section>
  )
}

/** Persistent Trigger Radar setup for this symbol when it sits on Watch. */
function PersistentWatchFocusSection({ watch }: { watch: WatchingSetup }) {
  return (
    <section aria-labelledby="focus-watch-title" className="focus-watch">
      <header className="focus-eyebrow">
        <h3 id="focus-watch-title">
          On watch since <time dateTime={watch.firstWatchedDate}>{formatCalendarDay(watch.firstWatchedDate)}</time>
        </h3>
      </header>
      <p className="brief-watch-thesis">{watch.thesis}</p>
      <p className="brief-watch-trigger">
        <span>Trigger</span>
        {watch.trigger}
      </p>
      <Disclaimer className="focus-disclaimer" />
    </section>
  )
}

/**
 * The trade the standing brief argues for this name, under that brief's date. Only the standing
 * brief is read: an older morning's call is in the brief archive, on the page of the day it was
 * argued, and is not carried forward here as if it still stood.
 */
function RecommendationSection({ marketDate, recommendation }: { marketDate: string; recommendation: BriefRecommendation }) {
  return (
    <section aria-labelledby="focus-recommendation-title" className="focus-recommendation">
      <header className="focus-eyebrow">
        <h3 id="focus-recommendation-title">
          DD play <time dateTime={marketDate}>{formatCalendarDay(marketDate)}</time>
        </h3>
      </header>
      <RecommendationCard recommendation={recommendation} />
      <Disclaimer className="focus-disclaimer" />
    </section>
  )
}

/** A setup from the standing DD's Watching tier, shown when the reader inspects that name on Watch. */
function WatchSetupSection({ marketDate, watch }: { marketDate: string; watch: BriefWatch }) {
  return (
    <section aria-labelledby="focus-watch-title" className="focus-watch">
      <header className="focus-eyebrow">
        <h3 id="focus-watch-title">
          On watch <time dateTime={marketDate}>{formatCalendarDay(marketDate)}</time>
        </h3>
      </header>
      <p className="brief-watch-thesis">{watch.thesis}</p>
      <p className="brief-watch-trigger">
        <span>Trigger</span>
        {watch.trigger}
      </p>
      <Disclaimer className="focus-disclaimer" />
    </section>
  )
}

/**
 * What members' agents have quoted under this name.
 *
 * Every card is a passage the server re-read on the page it cites, so the quote is the source's
 * own words; the note beside it is the recorder's reading and is labelled as theirs. Nothing
 * renders when nothing has been recorded: an empty state here would explain a surface a reader
 * has no way to fill, and the runway already says what is known about the name. A failed read is
 * not a name nothing has been recorded under, so it says so in one muted line.
 */
function EvidenceCards({ symbol }: { symbol: string }) {
  const read = useSymbolRead(symbol, loadSymbolEvidence)
  if (read.status === 'failed') {
    return (
      <section className="focus-evidence" aria-label="Evidence">
        <p className="evidence-unavailable">Evidence unavailable</p>
      </section>
    )
  }
  const cards = read.status === 'ready' ? read.value : []
  if (!cards.length) return null
  return (
    <section className="focus-evidence" aria-labelledby="focus-evidence-title">
      <header className="focus-eyebrow">
        <h3 id="focus-evidence-title">Evidence</h3>
      </header>
      <ol className="evidence-cards">
        {cards.map((card) => (
          <li className="evidence-card" data-stance={card.stance ?? 'neutral'} key={card.id}>
            {card.stance && card.stance !== 'neutral' && (
              <div className="evidence-card-top">
                <span className="evidence-stance-pill" data-stance={card.stance}>
                  {EVIDENCE_STANCE_LABELS[card.stance]}
                </span>
              </div>
            )}
            <blockquote>{card.quote}</blockquote>
            {card.note && <p className="evidence-note">{card.note}</p>}
            <p className="evidence-meta">
              {card.byline && <span>{card.byline}</span>}
              <a href={card.sourceUrl} rel="noreferrer" target="_blank">
                {sourceHost(card.sourceUrl)}<ArrowUpRight aria-hidden="true" />
              </a>
              <time dateTime={card.recordedAt}>{nyDate.format(new Date(card.recordedAt))}</time>
            </p>
          </li>
        ))}
      </ol>
    </section>
  )
}

/** The pin affordance, shared by the table row, the phone row and the focus sheet. */
function PinButton({
  className,
  onToggle,
  pinned,
  symbol,
}: {
  className?: string
  onToggle: (symbol: string) => void
  pinned: boolean
  symbol: string
}) {
  return (
    <Button
      aria-label={`${pinned ? 'Unpin' : 'Pin'} ${symbol}`}
      aria-pressed={pinned}
      className={cn('pin-button', pinned && 'pinned', className)}
      onClick={() => onToggle(symbol)}
      size="icon-sm"
      type="button"
      variant="ghost"
    >
      <Star aria-hidden="true" weight={pinned ? 'fill' : 'regular'} />
    </Button>
  )
}

/**
 * The row's own control: symbol, asset type, issuer and next catalyst, with the reading a
 * screen reader hears in place of the columns it cannot see. One definition, so the table row
 * and the phone row can never announce a name differently.
 */
function InstrumentButton({
  catalyst,
  isSelected,
  now,
  onSelect,
  ticker,
}: {
  catalyst: Catalyst | undefined
  isSelected: boolean
  now: Date
  onSelect: (symbol: string) => void
  ticker: Ticker
}) {
  const type = assetLabel(ticker)
  const verdict = volatilityVerdict(ticker)
  const rank = formatIfReported(ticker.ivRank, formatMarketMetric)
  const premium = verdict === 'unavailable' && rank === undefined
    ? ''
    : `, ${verdictCopy[verdict]} option premium, IV rank ${rank ?? '—'}`
  const issuer = issuerName(ticker.name)

  return (
    <Button
      aria-label={`${ticker.symbol}, ${issuer}${premium}`}
      aria-pressed={isSelected}
      className="ticker-table-button"
      onClick={() => onSelect(ticker.symbol)}
      type="button"
      variant="ghost"
    >
      <span>
        <strong>{ticker.symbol}</strong>
        {type ? <small>{type}</small> : null}
      </span>
      <small>{issuer}</small>
      {catalyst ? <small>{catalystLabel(catalyst, now)}</small> : null}
    </Button>
  )
}

// A live quote replaces one ticker object at a time, so memoizing on the default shallow
// prop compare keeps every other row off the render path. The screen passes only
// referentially stable props, `now` included.
const MarketTickerRow = memo(function MarketTickerRow({
  catalyst,
  commonMetricsAge,
  isPinned,
  isSelected,
  now,
  onSelectTicker,
  onTogglePinned,
  showLiquidity,
  showMarketCap,
  showPremium,
  ticker,
  yearCloses,
  yearCandlesAsOf,
}: {
  catalyst: Catalyst | undefined
  commonMetricsAge?: string
  isPinned: boolean
  isSelected: boolean
  now: Date
  onSelectTicker: (symbol: string) => void
  onTogglePinned: (symbol: string) => void
  showLiquidity: boolean
  showMarketCap: boolean
  showPremium: boolean
  ticker: Ticker
  yearCloses: readonly number[] | undefined
  yearCandlesAsOf: string | undefined
}) {
  const verdict = volatilityVerdict(ticker)
  const rangePosition = fiftyTwoWeekPosition(ticker)
  const dayTone = changeTone(ticker.changePercent)
  const oneYearMove = yearReturn(ticker)
  const oneYearTone = changeTone(oneYearMove)
  const chartCloses = yearClosesWithLivePrice(yearCloses, yearCandlesAsOf, ticker.price, ticker.updatedAt)
  const rowMetricsAge = metricsAgeLabel(ticker)
  const distinctMetricsAge = rowMetricsAge && rowMetricsAge !== commonMetricsAge ? rowMetricsAge : undefined

  return (
    <TableRow className={`market-row ${verdict}`} data-state={isSelected ? 'selected' : undefined}>
      <TableCell className="pin-cell">
        <PinButton onToggle={onTogglePinned} pinned={isPinned} symbol={ticker.symbol} />
      </TableCell>
      <TableCell className="instrument-cell">
        <InstrumentButton
          catalyst={catalyst}
          isSelected={isSelected}
          now={now}
          onSelect={onSelectTicker}
          ticker={ticker}
        />
      </TableCell>
      {showMarketCap && (
        <TableCell className="market-cap-cell">
          <strong>{compactMetric(ticker.marketCap, '$')}</strong>
        </TableCell>
      )}
      <TableCell className="price-cell">
        <div className="price-session">
          <span>
            <strong>{formatIfReported(ticker.price, formatMarketPrice) ?? '—'}</strong>
            <small data-tone={dayTone}>{formatSignedMetric(ticker.changePercent, '%')}</small>
          </span>
        </div>
        {/* An unreported reading is left out rather than announced, as the focus tape does. */}
        {rangePosition === undefined
          ? null
          : <Progress className="price-range" aria-label={`${Math.round(rangePosition)}% of 52-week range`} value={rangePosition} />}
      </TableCell>
      <TableCell className="year-cell">
        {chartCloses && chartCloses.length >= 2 && (
          <YearSparkline closes={chartCloses} tone={oneYearTone} />
        )}
        <strong data-tone={oneYearTone}>{formatSignedMetric(oneYearMove, '%')}</strong>
      </TableCell>
      <TableCell className="volume-cell">
        <strong>{compactMetric(ticker.volume)}</strong>
      </TableCell>
      {showPremium && (
        /* The IV level rides on the verdict's line and IV rank on the next, rather than columns
           of their own, so the verdict keeps the readings that produced it beside it. */
        <TableCell className={`premium-cell ${verdict}`}>
          <span className="premium-reading">
            <small>{formatIfReported(ticker.ivIndex, (iv) => `${formatMarketMetric(iv)}% IV`) ?? '—'}</small>
            <strong className="verdict-badge">{verdictCopy[verdict]}</strong>
          </span>
          <span className="premium-rank-row">
            {ticker.ivRank !== undefined && (
              <SegmentMeter
                filled={segmentsFromPercent(ticker.ivRank)}
                tone={verdict === 'unavailable' ? 'neutral' : verdict}
              />
            )}
            <small>
              {[formatIfReported(ticker.ivRank, (rank) => `${formatMarketMetric(rank)} rank`) ?? '—', distinctMetricsAge]
                .filter(Boolean)
                .join(' · ')}
            </small>
          </span>
        </TableCell>
      )}
      {showLiquidity && (
        <TableCell className="liquidity-cell">
          <span className="liquidity-reading">
            {ticker.liquidity !== undefined && (
              <SegmentMeter
                filled={segmentsFromLiquidity(ticker.liquidity)}
                tone={ticker.liquidity >= 4 ? 'cheap' : ticker.liquidity >= 3 ? 'fair' : 'rich'}
                variant="dots"
              />
            )}
            <strong>{liquidityLabel(ticker) ?? '—'}</strong>
          </span>
        </TableCell>
      )}
    </TableRow>
  )
})

const MarketListRow = memo(function MarketListRow({
  catalyst,
  isPinned,
  isSelected,
  metric,
  now,
  onSelectTicker,
  onTogglePinned,
  ticker,
  yearCloses,
  yearCandlesAsOf,
}: {
  catalyst: Catalyst | undefined
  isPinned: boolean
  isSelected: boolean
  metric: ListMetric
  now: Date
  onSelectTicker: (symbol: string) => void
  onTogglePinned: (symbol: string) => void
  ticker: Ticker
  yearCloses: readonly number[] | undefined
  yearCandlesAsOf: string | undefined
}) {
  const pill = listPill(ticker, metric)
  const dayTone = changeTone(ticker.changePercent)
  const oneYearTone = changeTone(yearReturn(ticker))
  const chartCloses = yearClosesWithLivePrice(yearCloses, yearCandlesAsOf, ticker.price, ticker.updatedAt)
  const verdict = volatilityVerdict(ticker)

  return (
    <li className={`watch-row ${verdict}`} data-state={isSelected ? 'selected' : undefined}>
      <PinButton onToggle={onTogglePinned} pinned={isPinned} symbol={ticker.symbol} />
      <InstrumentButton
        catalyst={catalyst}
        isSelected={isSelected}
        now={now}
        onSelect={onSelectTicker}
        ticker={ticker}
      />
      {chartCloses && chartCloses.length >= 2 && (
        <YearSparkline closes={chartCloses} tone={oneYearTone} />
      )}
      {ticker.price !== undefined && <div className="watch-row-quote">
        <span className="watch-row-price">
          <strong>{formatIfReported(ticker.price, formatMarketPrice) ?? '—'}</strong>
          <small data-tone={dayTone}>{formatSignedMetric(ticker.changePercent, '%')}</small>
        </span>
        <span className="watch-row-sub">
          {metric !== 'premium' && ticker.ivIndex !== undefined && (
            <em className={`watch-iv-dot ${verdict}`} title={`${verdictCopy[verdict]} · ${formatMarketMetric(ticker.ivIndex)}% IV`}>
              {formatMarketMetric(ticker.ivIndex)}%
            </em>
          )}
          <span className="watch-pill" data-tone={pill.tone} title={LIST_METRIC_LABELS[metric]}>
            {pill.value}
          </span>
        </span>
      </div>}
    </li>
  )
})

/** The table's sortable headers, as one control a phone has room for. */
function SortControl({
  columns,
  relevance,
  onChange,
  sort,
}: {
  columns: readonly SortColumn[]
  relevance: boolean
  onChange: (sort: Sort) => void
  sort: Sort
}) {
  const flipped = sort.direction === 'asc' ? 'desc' : 'asc'
  return (
    <div className="watch-sort">
      <select
        aria-label="Sort by"
        id="watch-sort-by"
        name="sort-by"
        onChange={(event) => {
          const column = columns.find((candidate) => candidate.key === event.target.value)
          if (column) onChange({ direction: column.defaultDirection, key: column.key })
        }}
        value={relevance ? 'relevance' : sort.key}
      >
        {relevance && <option value="relevance">Relevance</option>}
        {columns.map((column) => <option key={column.key} value={column.key}>{column.label}</option>)}
      </select>
      <button
        disabled={relevance}
        aria-label={`Sort ${flipped === 'asc' ? 'ascending' : 'descending'}`}
        className="sort-button"
        onClick={() => onChange({ direction: flipped, key: sort.key })}
        type="button"
      >
        {sort.direction === 'asc' ? <ArrowUp aria-hidden="true" /> : <ArrowDown aria-hidden="true" />}
      </button>
    </div>
  )
}

function isSubsequence(haystack: string, needle: string): boolean {
  let cursor = 0
  for (let index = 0; index < haystack.length && cursor < needle.length; index += 1) {
    if (haystack[index] === needle[cursor]) cursor += 1
  }
  return cursor === needle.length
}

function matchRank(field: string, needle: string): number {
  if (field === needle) return 5
  if (field.startsWith(needle)) return 4
  if (field.includes(` ${needle}`) || field.includes(`-${needle}`) || field.includes(`/${needle}`)) return 3
  if (field.includes(needle)) return 2
  return isSubsequence(field, needle) ? 1 : 0
}

/** Rank loaded tickers against a search query: exact symbol first, then prefix, word, contains, fuzzy. */
function rankMatchedTickers(tickers: readonly Ticker[], query: string): Ticker[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...tickers]
  const scored: Array<{ index: number; rank: number; ticker: Ticker }> = []
  for (let index = 0; index < tickers.length; index += 1) {
    const ticker = tickers[index]!
    const symbolRank = matchRank(ticker.symbol.toLowerCase(), needle)
    const nameRank = matchRank(ticker.name.toLowerCase(), needle)
    // Prefer a symbol hit over an equal-tier name hit (e.g. exact symbol META over name prefix).
    const rank = Math.max(symbolRank * 2, nameRank * 2 - 1)
    if (rank > 0) scored.push({ index, rank, ticker })
  }
  scored.sort((left, right) => right.rank - left.rank || left.index - right.index)
  return scored.map((entry) => entry.ticker)
}

export function MarketScreen({
  catalysts,
  connected,
  onSelectTicker,
  onTogglePinned,
  pinnedSymbols,
  brief,
  quotesFailed,
  selected,
  signedIn,
  theses,
  tickers,
}: {
  catalysts: readonly Catalyst[]
  /** Whether this reader has a tastytrade login here, and so quotes of their own. */
  connected: boolean
  onSelectTicker: (symbol: string, lookup?: PublicSymbolLookup) => void
  onTogglePinned: (symbol: string, lookup?: PublicSymbolLookup) => void
  pinnedSymbols: readonly string[]
  brief?: DailyBrief
  quotesFailed: boolean
  selected: Ticker
  signedIn: boolean
  theses?: PublicThesesResponse
  tickers: readonly Ticker[]
}) {
  const marketDay = marketDate()
  // Every catalyst label here is day-granular, so the screen's clock advances only with the
  // New York market date: a `now` rebuilt on each render would re-render every memoized row
  // for labels that cannot have changed. Midday UTC falls on the same New York day, so this
  // anchor reads back as `marketDay`.
  const now = useMemo(() => new Date(`${marketDay}T12:00:00Z`), [marketDay])
  const [chosenSort, setSort] = useState<Sort>({ direction: 'desc', key: 'volume' })
  const [chosenFilter, setFilter] = useState<WatchFilter>('all')
  const [query, setQuery] = useState('')
  const [searchSort, setSearchSort] = useState(false)
  // On a phone the focus card lives in a sheet over the list, so the list is the screen.
  const [detailOpen, setDetailOpen] = useState(false)
  const narrow = useMediaQuery(NARROW_VIEWPORT)
  const wide = useMediaQuery(WIDE_VIEWPORT)
  const expectedYearCandles = useMemo(
    () => tickers.reduce((count, ticker) => count + (ticker.yearAgoClose === undefined ? 0 : 1), 0),
    [tickers],
  )
  const yearCandles = useYearCandles(expectedYearCandles)
  const hasAnyPrice = useMemo(() => tickers.some((ticker) => ticker.price !== undefined), [tickers])
  // Columns and filters that depend on tastytrade metrics appear only while at least one row
  // carries a reading for them, so an upstream metrics outage or initial load drops empty
  // columns instead of filling the table with placeholders, and brings them back on refresh.
  const { hasLiquidity, hasLiveQuotes, hasMarketCap, hasPremium, hasVolFilters } = useMemo(() => {
    if (!connected) {
      return { hasLiquidity: false, hasLiveQuotes: false, hasMarketCap: false, hasPremium: false, hasVolFilters: false }
    }
    let liveQuotes = false
    let marketCap = false
    let premium = false
    let liquidity = false
    let crush = false
    for (const ticker of tickers) {
      if (!liveQuotes && ticker.updatedAt !== undefined) liveQuotes = true
      if (!marketCap && ticker.marketCap !== undefined) marketCap = true
      if (!premium && hasPremiumReading(ticker)) premium = true
      if (!liquidity && ticker.liquidity !== undefined) liquidity = true
      if (!crush && isCrushRisk(ticker)) crush = true
      if (liveQuotes && marketCap && premium && liquidity) break
    }
    return {
      hasLiquidity: liquidity,
      hasLiveQuotes: liveQuotes,
      hasMarketCap: marketCap,
      hasPremium: premium,
      hasVolFilters: premium || crush,
    }
  }, [connected, tickers])
  const listed = narrow || !hasAnyPrice
  const visibleColumns = useMemo(() => (
    MARKET_COLUMNS
      .filter((column) => {
        if (column.key === 'marketCap') return hasMarketCap
        if (column.key === 'premium') return hasPremium
        if (column.key === 'liquidity') return hasLiquidity
        return true
      })
      .map((column) => (!hasLiveQuotes && column.key === 'price' ? { ...column, label: 'Close' } : column))
  ), [hasLiquidity, hasLiveQuotes, hasMarketCap, hasPremium])
  const visibleSortColumns = useMemo(() => visibleColumns.filter(isSortColumn), [visibleColumns])
  const sort = useMemo<Sort>(
    () => (visibleSortColumns.some((column) => column.key === chosenSort.key)
      ? chosenSort
      : { direction: 'desc', key: 'volume' }),
    [chosenSort, visibleSortColumns],
  )
  // A disconnect or metrics outage takes a filter's chip away, and must not leave the list filtered by it.
  const filter = !hasVolFilters && QUOTE_FILTERS.has(chosenFilter) ? 'all' : chosenFilter
  const pinned = useMemo(() => new Set(pinnedSymbols), [pinnedSymbols])
  const briefSymbols = useMemo(() => new Set([
    ...(theses?.active.map((entry) => entry.symbol) ?? []),
    ...(theses?.watching.map((entry) => entry.symbol) ?? []),
    ...(brief?.recommendations.map((entry) => entry.symbol) ?? []),
    ...(brief?.watching?.map((entry) => entry.symbol) ?? []),
    ...(brief?.reviewed?.map((entry) => entry.symbol) ?? []),
  ]), [brief, theses])
  const tickersBySymbol = useMemo(() => {
    const index = new Map<string, Ticker>()
    for (const ticker of tickers) {
      if (!index.has(ticker.symbol)) index.set(ticker.symbol, ticker)
    }
    return index
  }, [tickers])
  const trimmedQuery = equitySymbolFromModelText(query) ?? query.trim()
  const matched = useMemo(() => trimmedQuery
    ? rankMatchedTickers(tickers, trimmedQuery)
    : tickers, [tickers, trimmedQuery])
  // A fuzzy local match is not proof that the catalog lacks the exact requested symbol.
  const unlisted = Boolean(trimmedQuery) && !tickersBySymbol.has(trimmedQuery)
  const search = useSymbolSearch(trimmedQuery, unlisted)
  const lookup = search.status === 'found' ? search.lookup : undefined
  const found: Ticker | undefined = lookup?.ticker
  const relevance = Boolean(trimmedQuery) && !searchSort
  const selectResult = useCallback((symbol: string) => {
    onSelectTicker(symbol, lookup?.ticker.symbol === symbol ? lookup : undefined)
  }, [onSelectTicker, lookup])
  const toggleResultPinned = useCallback((symbol: string) => {
    onTogglePinned(symbol, lookup?.ticker.symbol === symbol ? lookup : undefined)
  }, [onTogglePinned, lookup])
  // Looking at a symbol checks whether its research is due, even with events already listed.
  // What comes back joins the calendar on this visit rather than waiting for the next snapshot.
  const catalystSearch = useCatalystSearch(selected.symbol)
  const focusedRead = usePublicCatalysts(selected.symbol)
  // A tap on a phone both selects and opens the detail, as a stocks app does; a wide screen
  // keeps the card beside the list and only selects.
  const selectFromList = useCallback((symbol: string) => {
    selectResult(symbol)
    if (narrow) setDetailOpen(true)
  }, [narrow, selectResult])
  // The search state is a new object on every render, so the merge watches the catalysts a
  // found symbol carried rather than the state that carried them, and holds between searches.
  const looked = lookup?.catalysts
  const visibleCatalysts = useMemo(() => {
    // A successful full read replaces that symbol's calendar, including removals and moved
    // dates whose ids changed. Partial search results and snapshots cannot restore retired rows.
    const partial = [...catalysts, ...(looked ?? []), ...catalystSearch.catalysts]
      .filter((row) => row.symbol !== focusedRead.symbol)
    const merged = new Map([...partial, ...focusedRead.catalysts].map((row) => [row.id, row]))
    return [...merged.values()]
  }, [catalysts, catalystSearch.catalysts, focusedRead.catalysts, focusedRead.symbol, looked])
  const nextCatalysts = useMemo(() => nextCatalystsBySymbol(visibleCatalysts, now), [now, visibleCatalysts])
  const filterCounts = useMemo(() => {
    let briefCount = 0
    let drawdownCount = 0
    let earningsCount = 0
    let cheapCount = 0
    let crushCount = 0
    for (const ticker of tickers) {
      if (briefSymbols.has(ticker.symbol)) briefCount += 1
      if (isDeepDrawdown(ticker)) drawdownCount += 1
      if (hasUpcomingEarnings(ticker, visibleCatalysts, marketDay)) earningsCount += 1
      if (volatilityVerdict(ticker) === 'cheap') cheapCount += 1
      if (isCrushRisk(ticker)) crushCount += 1
    }
    return {
      all: tickers.length,
      brief: briefCount,
      cheap: cheapCount,
      crush: crushCount,
      drawdown: drawdownCount,
      earnings: earningsCount,
    }
  }, [briefSymbols, marketDay, tickers, visibleCatalysts])
  // Favorites always lead, under every sort and search; the metric or relevance orders within
  // each group. Keeping the reader's own picks on top is the point of favoriting.
  const watchTickers = useMemo(() => {
    const universe = found && !matched.some((ticker) => ticker.symbol === found.symbol)
      ? [found, ...matched]
      : matched
    const filtered = trimmedQuery || filter === 'all'
      ? universe
      : universe.filter((ticker) => matchesWatchFilter(ticker, filter, briefSymbols, visibleCatalysts, marketDay))
    return [...filtered].sort((left, right) =>
      Number(pinned.has(right.symbol)) - Number(pinned.has(left.symbol))
      || (relevance ? 0 : compareBySort(left, right, sort)
        || left.symbol.localeCompare(right.symbol)))
  }, [briefSymbols, filter, found, marketDay, matched, pinned, relevance, sort, trimmedQuery, visibleCatalysts])
  // Choosing a sort, from a header or the phone's control, leaves search relevance behind.
  const applySort = (next: Sort) => {
    setSort(next)
    setSearchSort(true)
  }
  const toggleSort = (column: SortColumn) => applySort(sort.key === column.key
    ? { direction: sort.direction === 'asc' ? 'desc' : 'asc', key: column.key }
    : { direction: column.defaultDirection, key: column.key })
  const pinnedTickers = useMemo(() => tickers.filter((ticker) => pinned.has(ticker.symbol)), [pinned, tickers])
  const selectedVerdict = volatilityVerdict(selected)
  const selectedAsset = assetLabel(selected)
  const activeThesis = theses?.active.find((entry) => entry.symbol === selected.symbol)
  const persistentWatch = activeThesis ? undefined : theses?.watching.find((entry) => entry.symbol === selected.symbol)
  const briefRecommendation = activeThesis ? undefined : brief?.recommendations.find((recommendation) => recommendation.symbol === selected.symbol)
  const briefWatch = (activeThesis || persistentWatch || briefRecommendation)
    ? undefined
    : brief?.watching?.find((entry) => entry.symbol === selected.symbol)
  const selectedTape = focusTape(selected, marketDay)
  // Two ages, because they are two facts: the quote moves with the market, while the provider
  // recomputes volatility and liquidity on its own schedule and can leave them hours behind.
  // One "updated" label for the card would let the newer of the two vouch for the older.
  const quoteAge = useElapsedLabel(selected.updatedAt)
  const metricsAge = useElapsedLabel(selected.metricsUpdatedAt)
  const selectedRangePosition = fiftyTwoWeekPosition(selected)
  const selectedDayTone = changeTone(selected.changePercent)
  const selectedYearMove = yearReturn(selected)
  const selectedYearCloses = yearClosesWithLivePrice(
    yearCandles.series.get(selected.symbol),
    yearCandles.asOf,
    selected.price,
    selected.updatedAt,
  )
  // Factor out the shared IV metrics age into the table header when the majority of visible rows agree,
  // avoiding repeating "· 5h" on every row while still surfacing any row with a different timestamp.
  const commonMetricsAge = useMemo(() => {
    const counts = new Map<string, number>()
    for (const ticker of watchTickers) {
      const age = metricsAgeLabel(ticker)
      if (age) counts.set(age, (counts.get(age) ?? 0) + 1)
    }
    let best: string | undefined
    let bestCount = 0
    for (const [age, count] of counts) {
      if (count > bestCount) {
        best = age
        bestCount = count
      }
    }
    return bestCount >= 2 ? best : undefined
  }, [watchTickers])

  const focusCard = (
      <Card className={cn('instrument-focus', selectedVerdict)} aria-labelledby="selected-instrument-title">
        <CardHeader>
          <div className="selected-summary">
            <div className="selected-instrument">
              <div className="selected-title-row">
                <h2 className="selected-symbol" id="selected-instrument-title">{selected.symbol}</h2>
                {selectedAsset && <span className="asset-chip">{selectedAsset}</span>}
                <a className="focus-workbench-link" href={symbolPagePath(selected.symbol)}>DD Workbench →</a>
              </div>
              <p>{issuerName(selected.name)}</p>
            </div>
            {selected.price !== undefined && (
              <div className="selected-price">
                <strong>{formatMarketPrice(selected.price)}</strong>
                <span data-tone={selectedDayTone}>{formatSignedMetric(selected.changePercent, '%')}</span>
              </div>
            )}
          </div>
          {selectedYearCloses && selectedYearCloses.length >= 2 && (!wide || narrow) && (
            <FocusYearChart closes={selectedYearCloses} movePercent={selectedYearMove} />
          )}
          {/* Only show the 52-week dollar range (the table draws only an unlabeled bar). Option
              premium verdict, IV, and IV rank already live in the table's IV rank column. */}
          {selectedRangePosition !== undefined && selected.yearLow !== undefined && selected.yearHigh !== undefined && (
            <div className="focus-gauges">
              <div className="range-gauge">
                <span>52-week range</span>
                <strong className="range-position">{Math.round(selectedRangePosition)}%</strong>
                <Progress
                  aria-label={`${Math.round(selectedRangePosition)}% of 52-week range, ${formatMarketPrice(selected.yearLow)} to ${formatMarketPrice(selected.yearHigh)}`}
                  className="range-axis"
                  value={selectedRangePosition}
                />
                <div className="range-bounds">
                  <span>{formatMarketPrice(selected.yearLow)}</span>
                  <span>{formatMarketPrice(selected.yearHigh)}</span>
                </div>
              </div>
            </div>
          )}
        </CardHeader>
        <CardContent className="focus-narrative">
          {/* What a reader reads, in reading order: the recommendation, what is coming, then the
              evidence, flowed through as many balanced columns as the width holds (see .focus-flow
              in styles.css). One column stacks it above the numbers; the wide layout puts the
              numbers in a band beside the instrument instead. */}
          <div className="focus-flow">
            {activeThesis && (
              <ActiveThesisFocusSection thesis={activeThesis} />
            )}
            {persistentWatch && <PersistentWatchFocusSection watch={persistentWatch} />}
            {brief && briefRecommendation && <RecommendationSection marketDate={brief.marketDate} recommendation={briefRecommendation} />}
            {brief && briefWatch && <WatchSetupSection marketDate={brief.marketDate} watch={briefWatch} />}
            <CatalystRunway
              catalysts={visibleCatalysts}
              confirmedEmpty={catalystSearch.confirmedEmpty}
              failed={catalystSearch.failed}
              now={now}
              readFailed={focusedRead.failed}
              searching={catalystSearch.searching}
              symbol={selected.symbol}
            />
            <EvidenceCards symbol={selected.symbol} />
          </div>
          {selected.price !== undefined && <section aria-label={`${selected.symbol} metrics`} className="focus-metrics">
            {selectedTape.length > 0 && (
              <dl className="focus-tape" data-count={selectedTape.length} style={tapeColumnsStyle(selectedTape.length)}>
                {selectedTape.map((cell) => (
                  <div key={cell.label} title={cell.title}>
                    <dt>{cell.label}</dt>
                    <dd data-tone={cell.tone}>
                      <span>{cell.value}</span>
                      {cell.meter && (
                        <SegmentMeter
                          filled={cell.meter.filled}
                          tone={cell.meter.tone}
                          variant={cell.meter.variant}
                        />
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
            <p className="focus-freshness">
              {selected.updatedAt !== undefined ? (
                <>
                  <span>Quote <time dateTime={selected.updatedAt}>{quoteAge}</time></span>
                  {(hasPremiumReading(selected) || selected.liquidity !== undefined || selected.metricsUpdatedAt !== undefined) && (
                    <span>
                      {'IV & liquidity '}
                      {selected.metricsUpdatedAt
                        ? <time dateTime={selected.metricsUpdatedAt}>{metricsAge}</time>
                        : 'age not reported'}
                    </span>
                  )}
                </>
              ) : (
                <span>
                  {selected.priceAsOf
                    ? <>Close <time dateTime={selected.priceAsOf}>{formatCalendarDay(selected.priceAsOf)}</time> · Yahoo Finance</>
                    : 'Yahoo Finance EOD close'}
                </span>
              )}
            </p>
          </section>}
        </CardContent>
      </Card>
  )

  const emptyResult = (
    <Empty className="watch-empty">
      <EmptyHeader>
        <EmptyDescription>
          {searchEmptyMessage(trimmedQuery, search.status, filter)}
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  )

  const filterChips: ReadonlyArray<{ count: number; id: WatchFilter; label: string }> = [
    { count: filterCounts.all, id: 'all', label: 'All' },
    ...(briefSymbols.size > 0 ? [{ count: filterCounts.brief, id: 'brief' as const, label: "Today's DD" }] : []),
    ...(hasAnyPrice ? [{ count: filterCounts.drawdown, id: 'drawdown' as const, label: 'Drawdown 30%+' }] : []),
    { count: filterCounts.earnings, id: 'earnings', label: `Earnings < ${EARNINGS_WINDOW_DAYS}d` },
    ...(hasVolFilters ? [
      { count: filterCounts.cheap, id: 'cheap' as const, label: 'Cheap vol' },
      { count: filterCounts.crush, id: 'crush' as const, label: 'Crush risk' },
    ] : []),
  ]

  return (
    <div className="market-screen">
      {/* No screen spends a band on an empty rail; the star on every row says what pinning does. */}
      {pinnedTickers.length > 0 && (
        <CatalystStories nextCatalysts={nextCatalysts} now={now} onSelect={selectFromList} tickers={pinnedTickers} />
      )}

      {narrow ? (
        <Drawer onOpenChange={setDetailOpen} open={detailOpen} showSwipeHandle>
          <DrawerContent className="focus-sheet">
            <DrawerTitle className="sr-only">{selected.symbol} detail</DrawerTitle>
            {/* Dock actions in a dedicated header bar above the scroll area so scrolled content
                never slides behind the pin and close buttons. */}
            <div className="focus-sheet-bar">
              <PinButton
                className="focus-sheet-pin"
                onToggle={onTogglePinned}
                pinned={pinned.has(selected.symbol)}
                symbol={selected.symbol}
              />
              <DrawerClose aria-label="Close detail" className="focus-sheet-close">
                <X aria-hidden="true" />
              </DrawerClose>
            </div>
            <div className="focus-sheet-scroll">{focusCard}</div>
          </DrawerContent>
        </Drawer>
      ) : focusCard}

      <section
        className="watch-table"
        aria-labelledby="watch-title"
      >
        <header className="section-header">
          <h1 className="watchlist-title" id="watch-title">Watchlist</h1>
          <div className="watch-search">
            <MagnifyingGlass aria-hidden="true" />
            <input
              aria-label="Search all symbols"
              id="watch-symbol-search"
              name="symbol-search"
              onChange={(event) => {
                setQuery(event.target.value)
                setSearchSort(false)
              }}
              placeholder="Search all symbols"
              type="search"
              value={query}
            />
          </div>
          {!wide && hasAnyPrice && <SortControl columns={visibleSortColumns} onChange={applySort} sort={sort} relevance={relevance} />}
          {!trimmedQuery && (
            <div aria-label="Watchlist filters" className="watch-filters" role="group">
              {filterChips.map((chip) => {
                const active = filter === chip.id
                return (
                  <button
                    aria-pressed={active}
                    className="watch-filter-chip"
                    key={chip.id}
                    onClick={() => setFilter(active && chip.id !== 'all' ? 'all' : chip.id)}
                    type="button"
                  >
                    <span>{chip.label}</span>
                    <small>{chip.count}</small>
                  </button>
                )
              })}
            </div>
          )}
        </header>
        {!connected && <ConnectTastytrade signedIn={signedIn} />}
        {quotesFailed && (
          <p className="watch-status" role="status">Your tastytrade quotes didn’t refresh; prices may be old.</p>
        )}
        {watchTickers.length > 0 && search.status === 'failed' && (
          <p className="watch-status" role="status">{SYMBOL_SEARCH_FAILED}</p>
        )}
        {listed ? (
          <ol className="watch-list" data-names={hasAnyPrice ? undefined : 'true'}>
            {watchTickers.map((ticker) => (
              <MarketListRow
                catalyst={nextCatalysts.get(ticker.symbol)}
                isPinned={pinned.has(ticker.symbol)}
                isSelected={ticker.symbol === selected.symbol}
                key={ticker.symbol}
                metric={relevance ? 'change' : sort.key}
                now={now}
                onSelectTicker={selectFromList}
                onTogglePinned={toggleResultPinned}
                ticker={ticker}
                yearCandlesAsOf={yearCandles.asOf}
                yearCloses={yearCandles.series.get(ticker.symbol)}
              />
            ))}
            {!watchTickers.length && (
              <li>{emptyResult}</li>
            )}
          </ol>
        ) : (
        <Table className="premium-data-table">
          <TableHeader>
            <TableRow>
              <TableHead className="pin-cell"><span className="sr-only">Pinned</span></TableHead>
              {visibleColumns.map((column) => (
                <TableHead
                  aria-sort={!relevance && sort.key === column.key ? (sort.direction === 'asc' ? 'ascending' : 'descending') : undefined}
                  className={column.cellClass}
                  key={column.key}
                >
                  {!isSortColumn(column) ? column.label : (
                  <button className="sort-button" onClick={() => toggleSort(column)} type="button">
                    {column.label}
                    {column.key === 'premium' && commonMetricsAge && (
                      <span className="head-meta">· {commonMetricsAge}</span>
                    )}
                    {!relevance && sort.key === column.key && (sort.direction === 'asc'
                      ? <ArrowUp aria-hidden="true" />
                      : <ArrowDown aria-hidden="true" />)}
                  </button>
                  )}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {watchTickers.map((ticker) => (
              <MarketTickerRow
                catalyst={nextCatalysts.get(ticker.symbol)}
                commonMetricsAge={commonMetricsAge}
                isPinned={pinned.has(ticker.symbol)}
                isSelected={ticker.symbol === selected.symbol}
                key={ticker.symbol}
                now={now}
                onSelectTicker={selectResult}
                onTogglePinned={toggleResultPinned}
                showLiquidity={hasLiquidity}
                showMarketCap={hasMarketCap}
                showPremium={hasPremium}
                ticker={ticker}
                yearCandlesAsOf={yearCandles.asOf}
                yearCloses={yearCandles.series.get(ticker.symbol)}
              />
            ))}
            {!watchTickers.length && (
              <TableRow>
                <TableCell colSpan={visibleColumns.length + 1}>{emptyResult}</TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
        )}
      </section>
    </div>
  )
}
