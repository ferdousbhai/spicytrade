import { useId, useState } from 'react'
import { Link } from '@tanstack/react-router'

import { catalystCountdown, marketDate, type Catalyst } from '../domain/catalyst'
import {
  catalystKindName,
  catalystSourceLink,
  catalystTimingLabel,
  formatMarketMetric,
  formatMarketPrice,
  MARKET_STATE_LABELS,
} from '../domain/display-format'
import { frontExpectedMove, thirtyDayExpectedMove } from '../domain/expected-move'
import { issuerName } from '../domain/issuer-name'
import { fiftyTwoWeekPosition, volatilityVerdict, type PublicTicker, type VolatilityVerdict } from '../domain/market'
import {
  agentEvaluationPrompt,
  computeOptionPayoff,
  defaultStructureInputs,
  OPTION_STRUCTURE_LABELS,
  type OptionStructureKind,
} from '../domain/option-payoff'
import type { SymbolPageData } from '../domain/public-page'
import { CopyBlock } from './copy-block'
import { Disclaimer } from './disclaimer'
import { ArrowUpRight } from './icons'
import { formatCalendarDay, nyDateTime, nyTime } from './ny-time'
import { SitePage } from './site-page'

const compact = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1, notation: 'compact' })
const signed = (value: number, format: (magnitude: number) => string) => `${value > 0 ? '+' : value < 0 ? '−' : ''}${format(Math.abs(value))}`
const percent = (value: number) => `${formatMarketMetric(value)}%`
const points = (value: number) => `${formatMarketMetric(value)} pts`

/** A stored instant in New York time; omits the repeated calendar date when it matches `sameDay`. */
function Instant({ at, sameDay }: { at: string; sameDay?: string }) {
  const date = new Date(at)
  const label = sameDay && marketDate(date) === sameDay ? nyTime.format(date) : nyDateTime.format(date)
  return <time dateTime={at}>{label}</time>
}

/**
 * Volatility, liquidity, and fundamental readings beyond the headline figures already shown in
 * the hero bar. A reading the provider did not report is left out rather than printed as a zero
 * or a dash a crawler would index as a value.
 */
function readings(
  ticker: PublicTicker,
  syncedDay: string,
  includeRange: boolean,
): Array<[label: string, value: string]> {
  const frontMove = frontExpectedMove(ticker, syncedDay)
  const thirtyDayMove = thirtyDayExpectedMove(ticker)
  const rows: Array<[string, string | undefined]> = [
    ['Implied volatility', ticker.ivIndex === undefined ? undefined : percent(ticker.ivIndex)],
    ['Implied move', frontMove === undefined
      ? undefined
      : `±${formatMarketMetric(frontMove.percent)}%${frontMove.dollars === undefined ? '' : ` (±${formatMarketPrice(frontMove.dollars)})`} by ${formatCalendarDay(frontMove.expiration)}`],
    ['30-day move', thirtyDayMove === undefined
      ? undefined
      : thirtyDayMove.realizedPercent === undefined
        ? `±${formatMarketMetric(thirtyDayMove.impliedPercent)}% implied${thirtyDayMove.impliedDollars === undefined ? '' : ` (±${formatMarketPrice(thirtyDayMove.impliedDollars)})`}`
        : `±${formatMarketMetric(thirtyDayMove.impliedPercent)}% implied vs ±${formatMarketMetric(thirtyDayMove.realizedPercent)}% realized`],
    ['IV 5-day change', ticker.ivIndex5DayChange === undefined ? undefined : signed(ticker.ivIndex5DayChange, points)],
    ['30-day historical volatility', ticker.historicalVolatility30Day === undefined ? undefined : percent(ticker.historicalVolatility30Day)],
    ['IV minus HV', ticker.ivHistoricalVolatility30DayDifference === undefined ? undefined : signed(ticker.ivHistoricalVolatility30DayDifference, points)],
    ['IV term structure', ticker.ivTermStructure === undefined
      ? undefined
      : `${percent(ticker.ivTermStructure.frontIv)} for ${formatCalendarDay(ticker.ivTermStructure.frontExpiration)}, ${percent(ticker.ivTermStructure.backIv)} for ${formatCalendarDay(ticker.ivTermStructure.backExpiration)}`],
    ['Options liquidity', ticker.liquidity === undefined ? undefined : `${formatMarketMetric(ticker.liquidity)}/5`],
    ['Share volume', ticker.volume === undefined ? undefined : compact.format(ticker.volume)],
    ['Market cap', ticker.marketCap === undefined ? undefined : `$${compact.format(ticker.marketCap)}`],
    ['52-week range', includeRange && ticker.yearLow !== undefined && ticker.yearHigh !== undefined ? `${formatMarketPrice(ticker.yearLow)}–${formatMarketPrice(ticker.yearHigh)}` : undefined],
    ['Lendability', ticker.lendability],
    ['Next earnings', ticker.earningsDate ? formatCalendarDay(ticker.earningsDate) : undefined],
  ]
  return rows.flatMap(([label, value]) => (value === undefined ? [] : [[label, value]]))
}

function CatalystRow({ catalyst, index, now }: { catalyst: Catalyst; index: number; now: Date }) {
  const source = catalystSourceLink(catalyst)
  const timing = catalystTimingLabel(catalyst.timing)
  return (
    <li className={`runway-event ${catalyst.confidence}${index === 0 ? ' next' : ''}`}>
      <div className="runway-when">
        <strong>{catalystCountdown(catalyst, now)}</strong>
      </div>
      <span aria-hidden="true" className="runway-mark" />
      <div className="runway-body">
        <p className="public-catalyst-when">
          <time dateTime={catalyst.date}>{formatCalendarDay(catalyst.date)}</time>
          {` · ${catalystKindName(catalyst.kind)} · ${catalyst.confidence}`}
          {timing ? ` · ${timing}` : null}
        </p>
        {/* Title and description are provider or research text: React escapes them. */}
        <h3>{catalyst.title}</h3>
        {catalyst.description ? <p className="runway-detail">{catalyst.description}</p> : null}
        {source ? (
          <a href={source.url} rel="noreferrer" target="_blank">
            {source.host}<ArrowUpRight aria-hidden="true" />
          </a>
        ) : null}
      </div>
    </li>
  )
}

const STRUCTURE_KINDS: readonly OptionStructureKind[] = ['call_spread', 'put_spread', 'leaps_call', 'long_call', 'long_put']

function parsePositiveInput(raw: string): number {
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : Number.NaN
}

/** Exact expiration P/L per contract (100 shares) at underlying price `s`. */
function expirationPnl(
  s: number,
  kind: OptionStructureKind,
  longStrike: number,
  shortStrike: number | undefined,
  debit: number,
): number {
  const longIntrinsic = kind === 'long_call' || kind === 'leaps_call' || kind === 'call_spread'
    ? Math.max(0, s - longStrike)
    : Math.max(0, longStrike - s)
  const shortIntrinsic = shortStrike === undefined
    ? 0
    : kind === 'call_spread'
      ? Math.max(0, s - shortStrike)
      : Math.max(0, shortStrike - s)
  return (longIntrinsic - shortIntrinsic - debit) * 100
}

/**
 * Interactive SVG payoff diagram at expiration: exact piecewise P/L curve colored green above
 * breakeven and crimson below, with spot price line, breakeven marker, and optional implied-move band.
 */
function PayoffDiagram({
  breakevenPrice,
  debit,
  expectedMovePct,
  kind,
  longStrike,
  shortStrike,
  spotPrice,
}: {
  breakevenPrice: number
  debit: number
  expectedMovePct: number | undefined
  kind: OptionStructureKind
  longStrike: number
  shortStrike: number | undefined
  spotPrice: number
}) {
  const profitGrad = useId()
  const lossGrad = useId()
  const moveSpan = expectedMovePct !== undefined ? spotPrice * (expectedMovePct / 100) : spotPrice * 0.18
  const anchors = [spotPrice, longStrike, breakevenPrice, ...(shortStrike !== undefined ? [shortStrike] : [])]
  const minAnchor = Math.min(...anchors, spotPrice - moveSpan)
  const maxAnchor = Math.max(...anchors, spotPrice + moveSpan)
  const padPrice = Math.max((maxAnchor - minAnchor) * 0.18, spotPrice * 0.04)
  const minPrice = Math.max(0.01, minAnchor - padPrice)
  const maxPrice = maxAnchor + padPrice
  const priceSpan = maxPrice - minPrice || 1

  const samples = 64
  const points = Array.from({ length: samples + 1 }, (_, index) => {
    const s = minPrice + (index / samples) * priceSpan
    return [s, expirationPnl(s, kind, longStrike, shortStrike, debit)] as const
  })
  const pnls = points.map(([, p]) => p)
  const minPnl = Math.min(...pnls, -debit * 100)
  const maxPnl = Math.max(...pnls, debit * 100)
  const pnlSpan = maxPnl - minPnl || 1

  const w = 360
  const h = 112
  const padY = 10
  const toX = (s: number) => ((s - minPrice) / priceSpan) * w
  const toY = (p: number) => h - padY - ((p - minPnl) / pnlSpan) * (h - 2 * padY)
  const zeroY = toY(0)
  const spotX = toX(spotPrice)
  const beX = toX(breakevenPrice)

  const profitPath: string[] = []
  const lossPath: string[] = []
  const profitFill: string[] = []
  const lossFill: string[] = []
  for (const [s, p] of points) {
    const x = toX(s)
    const y = toY(p)
    const pt = `${x.toFixed(1)},${y.toFixed(1)}`
    if (p >= 0) {
      profitPath.push(pt)
      profitFill.push(pt)
    } else {
      lossPath.push(pt)
      lossFill.push(pt)
    }
  }
  // Ensure curve joins seamlessly at breakeven on the zero line.
  const bePt = `${beX.toFixed(1)},${zeroY.toFixed(1)}`
  const fullLine = points.map(([s, p]) => `${toX(s).toFixed(1)},${toY(p).toFixed(1)}`).join(' ')
  const bandLeft = expectedMovePct !== undefined ? Math.max(0, toX(spotPrice - moveSpan)) : undefined
  const bandRight = expectedMovePct !== undefined ? Math.min(w, toX(spotPrice + moveSpan)) : undefined

  const buildArea = (pts: string[]) => {
    if (pts.length < 2) return ''
    const firstX = pts[0]!.split(',')[0]
    const lastX = pts[pts.length - 1]!.split(',')[0]
    return `${firstX},${zeroY.toFixed(1)} ${pts.join(' ')} ${lastX},${zeroY.toFixed(1)}`
  }
  const profitArea = buildArea(kind === 'long_put' || kind === 'put_spread' ? [...profitFill, bePt] : [bePt, ...profitFill])
  const lossArea = buildArea(kind === 'long_put' || kind === 'put_spread' ? [bePt, ...lossFill] : [...lossFill, bePt])

  return (
    <div className="payoff-diagram">
      <div className="payoff-diagram-head">
        <span>Expiration P/L</span>
        <span>
          {`Spot ${formatMarketPrice(spotPrice)}`}
          {expectedMovePct !== undefined ? ` · ±${formatMarketMetric(expectedMovePct)}% band` : ''}
        </span>
      </div>
      <svg aria-hidden="true" preserveAspectRatio="none" viewBox={`0 0 ${w} ${h}`}>
        <defs>
          <linearGradient id={profitGrad} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="var(--up)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="var(--up)" stopOpacity="0.02" />
          </linearGradient>
          <linearGradient id={lossGrad} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="var(--down)" stopOpacity="0.02" />
            <stop offset="100%" stopColor="var(--down)" stopOpacity="0.26" />
          </linearGradient>
        </defs>
        {bandLeft !== undefined && bandRight !== undefined && bandRight > bandLeft && (
          <rect className="payoff-move-band" height={h} width={bandRight - bandLeft} x={bandLeft} y="0" />
        )}
        <line className="payoff-zero" x1="0" x2={w} y1={zeroY} y2={zeroY} />
        <line className="payoff-spot" x1={spotX} x2={spotX} y1="4" y2={h - 4} />
        {profitArea && <polygon fill={`url(#${profitGrad})`} points={profitArea} />}
        {lossArea && <polygon fill={`url(#${lossGrad})`} points={lossArea} />}
        <polyline className="payoff-curve-base" points={fullLine} />
        {profitPath.length > 1 && <polyline className="payoff-curve-profit" points={profitPath.join(' ')} />}
        {lossPath.length > 1 && <polyline className="payoff-curve-loss" points={lossPath.join(' ')} />}
        <circle className="payoff-be-dot" cx={beX} cy={zeroY} r="3.5" />
      </svg>
      <div className="payoff-axis">
        <span>{formatMarketPrice(minPrice)}</span>
        <span>BE {formatMarketPrice(breakevenPrice)}</span>
        <span>{formatMarketPrice(maxPrice)}</span>
      </div>
    </div>
  )
}

function StructureExplorer({
  expectedMovePct,
  price,
  symbol,
}: {
  expectedMovePct: number | undefined
  price: number
  symbol: string
}) {
  const initial = defaultStructureInputs(price, 'call_spread', expectedMovePct)
  const [kind, setKind] = useState<OptionStructureKind>('call_spread')
  const [longStrikeText, setLongStrikeText] = useState(String(initial.longStrike))
  const [shortStrikeText, setShortStrikeText] = useState(initial.shortStrike === undefined ? '' : String(initial.shortStrike))
  const [debitText, setDebitText] = useState(String(initial.debit))

  const selectKind = (next: OptionStructureKind) => {
    const seeded = defaultStructureInputs(price, next, expectedMovePct)
    setKind(next)
    setLongStrikeText(String(seeded.longStrike))
    setShortStrikeText(seeded.shortStrike === undefined ? '' : String(seeded.shortStrike))
    setDebitText(String(seeded.debit))
  }

  const isSpread = kind === 'call_spread' || kind === 'put_spread'
  const longStrike = parsePositiveInput(longStrikeText)
  const shortStrike = isSpread ? parsePositiveInput(shortStrikeText) : undefined
  const debit = parsePositiveInput(debitText)
  const payoff = computeOptionPayoff({ debit, kind, longStrike, shortStrike, spotPrice: price })
  const prompt = agentEvaluationPrompt(
    symbol,
    kind,
    Number.isFinite(longStrike) ? longStrike : initial.longStrike,
    isSpread && shortStrike !== undefined && Number.isFinite(shortStrike) ? shortStrike : undefined,
  )

  return (
    <section aria-labelledby="symbol-payoff-title" className="structure-explorer">
      <h2 id="symbol-payoff-title">Payoff calculator</h2>
      <p className="public-page-meta">At expiration, 100 shares per contract; not live quotes.</p>
      <div aria-label="Option structure" className="watch-filters" role="group">
        {STRUCTURE_KINDS.map((option) => (
          <button
            aria-pressed={kind === option}
            className="watch-filter-chip"
            key={option}
            onClick={() => selectKind(option)}
            type="button"
          >
            {OPTION_STRUCTURE_LABELS[option]}
          </button>
        ))}
      </div>
      <div className="structure-inputs">
        <label>
          <span>Long strike</span>
          <input inputMode="decimal" onChange={(event) => setLongStrikeText(event.target.value)} step="0.5" type="number" value={longStrikeText} />
        </label>
        {isSpread && (
          <label>
            <span>Short strike</span>
            <input inputMode="decimal" onChange={(event) => setShortStrikeText(event.target.value)} step="0.5" type="number" value={shortStrikeText} />
          </label>
        )}
        <label>
          <span>Debit per share</span>
          <input inputMode="decimal" onChange={(event) => setDebitText(event.target.value)} step="0.05" type="number" value={debitText} />
        </label>
      </div>
      {payoff ? (
        <>
          <PayoffDiagram
            breakevenPrice={payoff.breakevenPrice}
            debit={debit}
            expectedMovePct={expectedMovePct}
            kind={kind}
            longStrike={longStrike}
            shortStrike={shortStrike}
            spotPrice={price}
          />
          <dl className="public-readings payoff-kpis">
            <div>
              <dt>Max loss</dt>
              <dd data-tone="down">{formatMarketPrice(payoff.maxLossDollars)}</dd>
            </div>
            <div>
              <dt>Max profit</dt>
              <dd data-tone="up">
                {payoff.maxProfitDollars === undefined
                  ? 'Unlimited'
                  : `${formatMarketPrice(payoff.maxProfitDollars)}${payoff.returnOnRiskPercent === undefined ? '' : ` (${formatMarketMetric(payoff.returnOnRiskPercent)}% on risk)`}`}
              </dd>
            </div>
            <div>
              <dt>Breakeven</dt>
              <dd>
                {`${formatMarketPrice(payoff.breakevenPrice)} (${signed(payoff.breakevenMovePercent, (value) => `${formatMarketMetric(value)}%`)})`}
                {expectedMovePct === undefined ? '' : ` · implied move ±${formatMarketMetric(expectedMovePct)}%`}
              </dd>
            </div>
          </dl>
        </>
      ) : (
        <p>{isSpread ? 'Enter valid strikes and a debit below spread width.' : 'Enter a debit above $0.'}</p>
      )}
      <CopyBlock label="Agent prompt" value={prompt} />
    </section>
  )
}

const VERDICT_NAMES = {
  cheap: 'Cheap',
  fair: 'Fair',
  rich: 'Expensive',
  unavailable: 'Unavailable',
} satisfies Record<VolatilityVerdict, string>

const SYMBOL_SEGMENTS = [0, 1, 2, 3, 4] as const

function SymbolSegments({ filled, tone }: { filled: number; tone: 'cheap' | 'fair' | 'rich' | 'neutral' }) {
  return (
    <span aria-hidden="true" className="segment-meter segment-meter-bars" data-tone={tone}>
      {SYMBOL_SEGMENTS.map((segment) => (
        <span data-filled={segment < filled ? 'true' : undefined} key={segment} />
      ))}
    </span>
  )
}

/**
 * One symbol's server-rendered page (`/options/$symbol`): what the stored public snapshot holds
 * for it and the dated events already on its calendar. It
 * shows stored state only and says so where the calendar is empty -- an empty calendar here is
 * not a search that found nothing, because this page never runs one.
 */
export function SymbolPage({ page }: { page: SymbolPageData }) {
  const { catalysts, ticker } = page
  const name = issuerName(ticker.name)
  const syncedDay = page.syncedAt.slice(0, 10)
  const expectedMovePct = frontExpectedMove(ticker, syncedDay)?.percent
    ?? thirtyDayExpectedMove(ticker)?.impliedPercent
  const verdict = volatilityVerdict(ticker)
  const rangePos = fiftyTwoWeekPosition(ticker)
  const dayTone = ticker.changePercent > 0 ? 'up' : ticker.changePercent < 0 ? 'down' : 'flat'
  const syncedInstant = new Date(page.syncedAt)
  const showHeroRange = rangePos !== undefined && ticker.yearLow !== undefined && ticker.yearHigh !== undefined
  const readingEntries = readings(ticker, syncedDay, !showHeroRange)
  // Compute how many 3-col slots remain on the last row so the final metric spans cleanly with zero grey void.
  const totalSlots = readingEntries.reduce((sum, [, value]) => sum + (value.length > 22 ? 2 : 1), 0)
  const remainder = totalSlots % 3

  const hero = (
    <div className="symbol-hero-metrics">
      <div className="symbol-hero-price">
        <span className="symbol-hero-label">Price</span>
        <strong>{formatMarketPrice(ticker.price)}</strong>
        <span className="symbol-hero-change" data-tone={dayTone}>
          {`${signed(ticker.change, formatMarketPrice)} (${signed(ticker.changePercent, (value) => `${value.toFixed(2)}%`)})`}
        </span>
      </div>
      <div className="symbol-hero-pills">
        {ticker.ivRank !== undefined && (
          <div className={`symbol-hero-stat ${verdict}`}>
            <span className="symbol-hero-label">IV rank</span>
            <div className="symbol-hero-val">
              <strong>{formatMarketMetric(ticker.ivRank)}</strong>
              <span className="symbol-hero-verdict">{VERDICT_NAMES[verdict]}</span>
              <SymbolSegments
                filled={Math.max(0, Math.min(5, Math.round(ticker.ivRank / 20)))}
                tone={verdict === 'unavailable' ? 'neutral' : verdict}
              />
            </div>
          </div>
        )}
        {ticker.ivPercentile !== undefined && (
          <div className="symbol-hero-stat">
            <span className="symbol-hero-label">IV percentile</span>
            <div className="symbol-hero-val">
              <strong>{formatMarketMetric(ticker.ivPercentile)}</strong>
              <SymbolSegments filled={Math.max(0, Math.min(5, Math.round(ticker.ivPercentile / 20)))} tone="neutral" />
            </div>
          </div>
        )}
        {showHeroRange && (() => {
          const drawdown = ticker.yearHigh! > 0 ? ((ticker.price - ticker.yearHigh!) / ticker.yearHigh!) * 100 : undefined
          return (
            <div className="symbol-hero-stat">
              <span className="symbol-hero-label">
                52-week range · {Math.round(rangePos)}%
                {drawdown !== undefined && drawdown <= -1 ? ` (${Math.round(drawdown)}% off high)` : ''}
              </span>
              <div className="symbol-hero-range">
                <span>{formatMarketPrice(ticker.yearLow!)}</span>
                <span className="symbol-range-bar" aria-hidden="true">
                  <span style={{ width: `${Math.max(0, Math.min(100, rangePos))}%` }} />
                </span>
                <span>{formatMarketPrice(ticker.yearHigh!)}</span>
              </div>
            </div>
          )
        })()}
      </div>
    </div>
  )

  return (
    <SitePage
      activeNav="watch"
      hero={hero}
      intro={name}
      layout="wide"
      title={`${ticker.symbol} options`}
    >
      <div className="symbol-studio-grid">
        <div className="symbol-studio-main">
          <section aria-labelledby="symbol-readings-title" className="symbol-card">
            <div className="symbol-card-head">
              <h2 id="symbol-readings-title">Price and volatility</h2>
              <p className="public-page-meta">
                {`${formatCalendarDay(syncedDay)} · ${MARKET_STATE_LABELS[page.marketState]}`}
                {' · Quote '}<Instant at={ticker.updatedAt} sameDay={syncedDay} />
                {ticker.metricsUpdatedAt ? <>{' · IV '}<Instant at={ticker.metricsUpdatedAt} sameDay={syncedDay} /></> : null}
                {page.syncedAt !== ticker.updatedAt ? <>{' · Snapshot '}<Instant at={page.syncedAt} sameDay={syncedDay} /></> : null}
              </p>
            </div>
            <dl className="public-readings symbol-readings-grid">
              {readingEntries.map(([label, value], index) => {
                const isLast = index === readingEntries.length - 1
                const baseSpan = value.length > 22 ? 2 : 1
                const span = isLast && remainder !== 0 ? Math.min(3, baseSpan + (3 - remainder)) : baseSpan
                return (
                  <div data-span={span > 1 ? String(span) : undefined} key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                )
              })}
            </dl>
            <p className="symbol-live-link">Delayed snapshot; <Link to="/watch">open live watchlist</Link>.</p>
          </section>
          <section aria-labelledby="symbol-catalysts-title" className="symbol-card">
            <h2 id="symbol-catalysts-title">Upcoming catalysts</h2>
            {catalysts.length
              ? (
                <ol className="public-catalysts runway">
                  {catalysts.map((catalyst, index) => (
                    <CatalystRow catalyst={catalyst} index={index} key={catalyst.id} now={syncedInstant} />
                  ))}
                </ol>
              )
              : <p>None on file; this page does not run a search.</p>}
          </section>
        </div>
        {ticker.price > 0 && (
          <div className="symbol-studio-aside">
            <StructureExplorer expectedMovePct={expectedMovePct} price={ticker.price} symbol={ticker.symbol} />
          </div>
        )}
      </div>
      <Disclaimer className="public-page-disclaimer" />
    </SitePage>
  )
}
