import { useState } from 'react'
import { Link } from '@tanstack/react-router'

import type { Catalyst } from '../domain/catalyst'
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
import type { PublicTicker } from '../domain/market'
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
import { formatCalendarDay, nyDateTime } from './ny-time'
import { SitePage } from './site-page'

const compact = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1, notation: 'compact' })
const signed = (value: number, format: (magnitude: number) => string) => `${value > 0 ? '+' : value < 0 ? '−' : ''}${format(Math.abs(value))}`
const percent = (value: number) => `${formatMarketMetric(value)}%`
const points = (value: number) => `${formatMarketMetric(value)} pts`

/** A stored instant in New York time, marked up as the instant it is. */
function Instant({ at }: { at: string }) {
  return <time dateTime={at}>{nyDateTime.format(new Date(at))}</time>
}

/**
 * Every reading the public ticker carries, in the units the live table prints them in. A reading
 * the provider did not report is left out rather than printed as a zero or a dash a crawler
 * would index as a value.
 */
function readings(ticker: PublicTicker, syncedDay: string): Array<[label: string, value: string]> {
  const frontMove = frontExpectedMove(ticker, syncedDay)
  const thirtyDayMove = thirtyDayExpectedMove(ticker)
  const rows: Array<[string, string | undefined]> = [
    ['Price', formatMarketPrice(ticker.price)],
    ['Change', `${signed(ticker.change, formatMarketPrice)} (${signed(ticker.changePercent, (value) => `${value.toFixed(2)}%`)})`],
    ['IV rank', ticker.ivRank === undefined ? undefined : formatMarketMetric(ticker.ivRank)],
    ['IV percentile', ticker.ivPercentile === undefined ? undefined : formatMarketMetric(ticker.ivPercentile)],
    ['Implied volatility', ticker.ivIndex === undefined ? undefined : percent(ticker.ivIndex)],
    ['Implied move', frontMove === undefined
      ? undefined
      : `±${formatMarketMetric(frontMove.percent)}%${frontMove.dollars === undefined ? '' : ` (±${formatMarketPrice(frontMove.dollars)})`} by ${formatCalendarDay(frontMove.expiration)}`],
    ['30-day implied vs realized move', thirtyDayMove === undefined
      ? undefined
      : thirtyDayMove.realizedPercent === undefined
        ? `±${formatMarketMetric(thirtyDayMove.impliedPercent)}% implied${thirtyDayMove.impliedDollars === undefined ? '' : ` (±${formatMarketPrice(thirtyDayMove.impliedDollars)})`}`
        : `±${formatMarketMetric(thirtyDayMove.impliedPercent)}% implied vs ±${formatMarketMetric(thirtyDayMove.realizedPercent)}% realized`],
    ['Implied volatility, 5-day change', ticker.ivIndex5DayChange === undefined ? undefined : signed(ticker.ivIndex5DayChange, points)],
    ['Historical volatility, 30-day', ticker.historicalVolatility30Day === undefined ? undefined : percent(ticker.historicalVolatility30Day)],
    ['Implied minus historical volatility', ticker.ivHistoricalVolatility30DayDifference === undefined ? undefined : signed(ticker.ivHistoricalVolatility30DayDifference, points)],
    ['Implied volatility term structure', ticker.ivTermStructure === undefined
      ? undefined
      : `${percent(ticker.ivTermStructure.frontIv)} for ${formatCalendarDay(ticker.ivTermStructure.frontExpiration)}, ${percent(ticker.ivTermStructure.backIv)} for ${formatCalendarDay(ticker.ivTermStructure.backExpiration)}`],
    ['Options liquidity', ticker.liquidity === undefined ? undefined : `${formatMarketMetric(ticker.liquidity)}/5`],
    ['Share volume', ticker.volume === undefined ? undefined : compact.format(ticker.volume)],
    ['Market cap', ticker.marketCap === undefined ? undefined : `$${compact.format(ticker.marketCap)}`],
    ['52-week range', ticker.yearLow === undefined || ticker.yearHigh === undefined ? undefined : `${formatMarketPrice(ticker.yearLow)}–${formatMarketPrice(ticker.yearHigh)}`],
    ['Lendability', ticker.lendability],
    ['Next earnings', ticker.earningsDate ? formatCalendarDay(ticker.earningsDate) : undefined],
  ]
  return rows.flatMap(([label, value]) => (value === undefined ? [] : [[label, value]]))
}

function CatalystRow({ catalyst }: { catalyst: Catalyst }) {
  const source = catalystSourceLink(catalyst)
  const timing = catalystTimingLabel(catalyst.timing)
  return (
    <li>
      <p className="public-catalyst-when">
        <time dateTime={catalyst.date}>{formatCalendarDay(catalyst.date)}</time>
        {` · ${catalystKindName(catalyst.kind)} · ${catalyst.confidence}`}
        {timing ? ` · ${timing}` : null}
      </p>
      {/* Title and description are provider or research text: React escapes them. */}
      <h3>{catalyst.title}</h3>
      {catalyst.description ? <p>{catalyst.description}</p> : null}
      {source ? <p><a href={source.url} rel="noreferrer" target="_blank">{source.host}</a></p> : null}
    </li>
  )
}

const STRUCTURE_KINDS: readonly OptionStructureKind[] = ['call_spread', 'put_spread', 'long_call', 'long_put']

function parsePositiveInput(raw: string): number {
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : Number.NaN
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
      <h2 id="symbol-payoff-title">Defined-risk payoff calculator</h2>
      <p className="public-page-meta">Hypothetical expiration payoff at 100 shares per contract, not live option quotes.</p>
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
        <dl className="public-readings">
          <div>
            <dt>Max loss (defined risk)</dt>
            <dd>{formatMarketPrice(payoff.maxLossDollars)}</dd>
          </div>
          <div>
            <dt>Max profit</dt>
            <dd>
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
      ) : (
        <p>Enter a positive debit{isSpread ? ' smaller than the spread width with valid debit strikes' : ''} to calculate payoff.</p>
      )}
      <CopyBlock label="Evaluate with your agent" value={prompt} />
    </section>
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
  return (
    <SitePage
      intro={`${name}: implied volatility, options liquidity and upcoming catalysts, as the public market snapshot holds them.`}
      title={`${ticker.symbol} options`}
    >
      <section aria-labelledby="symbol-readings-title">
        <h2 id="symbol-readings-title">Price and volatility</h2>
        <p className="public-page-meta">
          {MARKET_STATE_LABELS[page.marketState]} · stored <Instant at={page.syncedAt} />
          {' · quote '}<Instant at={ticker.updatedAt} />
          {ticker.metricsUpdatedAt ? <>{' · volatility readings '}<Instant at={ticker.metricsUpdatedAt} /></> : null}
        </p>
        <dl className="public-readings">
          {readings(ticker, syncedDay).map(([label, value]) => (
            <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
          ))}
        </dl>
        <p>Data may be delayed. <Link to="/watch">Open the live watchlist</Link> for streaming quotes, the year chart and the option chain for {ticker.symbol}.</p>
      </section>
      {ticker.price > 0 && (
        <StructureExplorer expectedMovePct={expectedMovePct} price={ticker.price} symbol={ticker.symbol} />
      )}
      <section aria-labelledby="symbol-catalysts-title">
        <h2 id="symbol-catalysts-title">Upcoming catalysts</h2>
        {catalysts.length
          ? <ol className="public-catalysts">{catalysts.map((catalyst) => <CatalystRow catalyst={catalyst} key={catalyst.id} />)}</ol>
          : <p>No upcoming dated event is stored for {ticker.symbol}. This page shows what is already on the calendar and does not run a search.</p>}
      </section>
      <Disclaimer className="public-page-disclaimer" />
    </SitePage>
  )
}
