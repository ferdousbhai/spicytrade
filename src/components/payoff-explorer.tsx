import { useId, useState } from 'react'

import { formatMarketMetric, formatMarketPrice, formatSignedMarketMetric } from '../domain/display-format'
import {
  agentEvaluationPrompt,
  computeOptionPayoff,
  defaultStructureInputs,
  OPTION_STRUCTURE_LABELS,
  type OptionStructureKind,
} from '../domain/option-payoff'
import { CopyBlock } from './copy-block'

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
  const isPut = kind === 'long_put' || kind === 'put_spread'
  const profitStroke = profitPath.length > 0 ? (isPut ? [...profitPath, bePt] : [bePt, ...profitPath]) : []
  const lossStroke = lossPath.length > 0 ? (isPut ? [bePt, ...lossPath] : [...lossPath, bePt]) : []
  const profitArea = buildArea(isPut ? [...profitFill, bePt] : [bePt, ...profitFill])
  const lossArea = buildArea(isPut ? [bePt, ...lossFill] : [...lossFill, bePt])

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
        {profitStroke.length > 1 && <polyline className="payoff-curve-profit" points={profitStroke.join(' ')} />}
        {lossStroke.length > 1 && <polyline className="payoff-curve-loss" points={lossStroke.join(' ')} />}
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

function roundCents(value: number): number {
  return Math.round(value * 100) / 100
}

function spreadDebit(width: number, intrinsic: number): number {
  const target = Math.min(width * 0.9, Math.max(width * 0.4, intrinsic + (width - intrinsic) * 0.3))
  const rounded = roundCents(target)
  return rounded > 0 && rounded < width ? rounded : roundCents(width / 2)
}

function seededStructureInputs(
  spotPrice: number,
  kind: OptionStructureKind,
  expectedMovePct: number | undefined,
  longStrike?: number,
  shortStrike?: number,
) {
  const base = defaultStructureInputs(spotPrice, kind, expectedMovePct)
  if (longStrike === undefined || !Number.isFinite(longStrike) || longStrike <= 0) return base

  if (kind === 'call_spread') {
    if (shortStrike === undefined || !Number.isFinite(shortStrike) || shortStrike <= longStrike) return base
    const width = roundCents(shortStrike - longStrike)
    const intrinsic = Math.max(0, Math.min(spotPrice, shortStrike) - longStrike)
    return { debit: spreadDebit(width, intrinsic), longStrike, shortStrike }
  }

  if (kind === 'put_spread') {
    if (shortStrike === undefined || !Number.isFinite(shortStrike) || shortStrike <= 0 || shortStrike >= longStrike) return base
    const width = roundCents(longStrike - shortStrike)
    const intrinsic = Math.max(0, longStrike - Math.max(spotPrice, shortStrike))
    return { debit: spreadDebit(width, intrinsic), longStrike, shortStrike }
  }

  if (kind === 'long_put') {
    const intrinsic = Math.max(0, longStrike - spotPrice)
    const raw = intrinsic > 0 ? intrinsic + base.debit * 0.5 : base.debit
    const rounded = roundCents(Math.min(longStrike * 0.85, Math.max(0.05, raw)))
    const debit = rounded > 0 && rounded < longStrike ? rounded : roundCents(longStrike / 2)
    return { debit, longStrike }
  }

  const intrinsic = Math.max(0, spotPrice - longStrike)
  return { debit: roundCents(Math.max(base.debit, intrinsic + base.debit * 0.5)), longStrike }
}

/**
 * Interactive defined-risk options payoff calculator shared by `/options/$symbol` and `/dd/$slug`.
 */
export function StructureExplorer({
  expectedMovePct,
  initialKind = 'call_spread',
  initialLongStrike,
  initialShortStrike,
  price,
  symbol,
}: {
  expectedMovePct: number | undefined
  initialKind?: OptionStructureKind
  initialLongStrike?: number
  initialShortStrike?: number
  price: number
  symbol: string
}) {
  const fieldPrefix = useId()
  const initial = seededStructureInputs(price, initialKind, expectedMovePct, initialLongStrike, initialShortStrike)
  const [kind, setKind] = useState<OptionStructureKind>(initialKind)
  const [longStrikeText, setLongStrikeText] = useState(String(initial.longStrike))
  const [shortStrikeText, setShortStrikeText] = useState(initial.shortStrike === undefined ? '' : String(initial.shortStrike))
  const [debitText, setDebitText] = useState(String(initial.debit))

  const selectKind = (next: OptionStructureKind) => {
    const seeded = next === initialKind
      ? initial
      : defaultStructureInputs(price, next, expectedMovePct)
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
        <label htmlFor={`${fieldPrefix}-long-strike`}>
          <span>Long strike</span>
          <input id={`${fieldPrefix}-long-strike`} inputMode="decimal" name="longStrike" onChange={(event) => setLongStrikeText(event.target.value)} step="0.5" type="number" value={longStrikeText} />
        </label>
        {isSpread && (
          <label htmlFor={`${fieldPrefix}-short-strike`}>
            <span>Short strike</span>
            <input id={`${fieldPrefix}-short-strike`} inputMode="decimal" name="shortStrike" onChange={(event) => setShortStrikeText(event.target.value)} step="0.5" type="number" value={shortStrikeText} />
          </label>
        )}
        <label htmlFor={`${fieldPrefix}-debit`}>
          <span>Debit per share</span>
          <input id={`${fieldPrefix}-debit`} inputMode="decimal" name="debit" onChange={(event) => setDebitText(event.target.value)} step="0.05" type="number" value={debitText} />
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
                {`${formatMarketPrice(payoff.breakevenPrice)} (${formatSignedMarketMetric(payoff.breakevenMovePercent, '%')})`}
                {expectedMovePct === undefined ? '' : ` · implied move ±${formatMarketMetric(expectedMovePct)}%`}
              </dd>
            </div>
          </dl>
        </>
      ) : (
        <p>
          {isSpread
            ? 'Enter valid strikes and a debit below spread width.'
            : kind === 'long_put' && Number.isFinite(longStrike) && Number.isFinite(debit) && debit >= longStrike
              ? 'Debit must be below the strike.'
              : 'Enter a debit above $0.'}
        </p>
      )}
      <CopyBlock label="Agent prompt" value={prompt} />
    </section>
  )
}
