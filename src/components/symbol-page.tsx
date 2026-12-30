import { Link } from '@tanstack/react-router'

import { BRIEF_DIRECTION_LABELS } from '../domain/brief'
import { catalystCountdown, marketDate, type Catalyst } from '../domain/catalyst'
import {
  catalystKindName,
  catalystSourceLink,
  catalystTimingLabel,
  formatMarketMetric,
  formatMarketPrice,
  formatSignedMarketMetric,
} from '../domain/display-format'
import { frontExpectedMove, thirtyDayExpectedMove } from '../domain/expected-move'
import { issuerName } from '../domain/issuer-name'
import { fiftyTwoWeekPosition, volatilityVerdict, type QuotedTicker, type Ticker, type VolatilityVerdict } from '../domain/market'
import type { SymbolPageData } from '../domain/public-page'
import { latestThesisCheckIn, THESIS_STATUS_LABELS, THESIS_UPDATE_LABELS } from '../domain/thesis'
import { useMemberQuote } from '../data/member-quotes'
import { Disclaimer } from './disclaimer'
import { AgentDdKit } from './agent-dd-kit'
import { DdWorkbenchPanels } from './dd-workbench-panels'
import { EvidenceLocker } from './evidence-locker'
import { ArrowUpRight } from './icons'
import { formatCalendarDay, nyDateTime, nyTime } from './ny-time'
import { StructureExplorer } from './payoff-explorer'
import { SitePage } from './site-page'

const compact = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1, notation: 'compact' })
const signed = (value: number, format: (magnitude: number) => string, decimals = 2) => {
  const scale = 10 ** decimals
  const rounded = Math.round(value * scale) / scale
  if (rounded === 0) return format(0)
  return `${rounded > 0 ? '+' : '−'}${format(Math.abs(rounded))}`
}
const percent = (value: number) => `${formatMarketMetric(value)}%`

/** A stored instant in New York time; omits the repeated calendar date when it matches `sameDay`. */
function Instant({ at, sameDay }: { at: string; sameDay?: string }) {
  const date = new Date(at)
  const label = sameDay && marketDate(date) === sameDay ? nyTime.format(date) : nyDateTime.format(date)
  return <time dateTime={at}>{label}</time>
}

/**
 * Volatility, liquidity, and fundamental readings beyond the headline figures already shown in
 * the hero bar. A reading the provider did not report is left out rather than printed as a zero.
 */
function readings(
  ticker: QuotedTicker,
  today: string,
  includeRange: boolean,
): Array<[label: string, value: string]> {
  const frontMove = frontExpectedMove(ticker, today)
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
    ['IV 5-day change', ticker.ivIndex5DayChange === undefined ? undefined : formatSignedMarketMetric(ticker.ivIndex5DayChange, ' pts')],
    ['30-day historical volatility', ticker.historicalVolatility30Day === undefined ? undefined : percent(ticker.historicalVolatility30Day)],
    ['IV term structure', ticker.ivTermStructure === undefined
      ? undefined
      : `${percent(ticker.ivTermStructure.frontIv)} for ${formatCalendarDay(ticker.ivTermStructure.frontExpiration)}, ${percent(ticker.ivTermStructure.backIv)} for ${formatCalendarDay(ticker.ivTermStructure.backExpiration)}`],
    ['Options liquidity', ticker.liquidity === undefined ? undefined : `${formatMarketMetric(ticker.liquidity)}/5`],
    ['Share volume', ticker.volume === undefined ? undefined : compact.format(ticker.volume)],
    ['Market cap', ticker.marketCap === undefined ? undefined : `$${compact.format(ticker.marketCap)}`],
    ['52-week range', includeRange && ticker.yearLow !== undefined && ticker.yearHigh !== undefined ? `${formatMarketPrice(ticker.yearLow)}–${formatMarketPrice(ticker.yearHigh)}` : undefined],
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

function QuoteHero({ ticker }: { ticker: Ticker & { price: number } }) {
  const verdict = volatilityVerdict(ticker)
  const rangePos = fiftyTwoWeekPosition(ticker)
  const roundedChangePercent = ticker.changePercent === undefined ? undefined : Math.round(ticker.changePercent * 100) / 100
  const dayTone = roundedChangePercent === undefined ? 'flat' : roundedChangePercent > 0 ? 'up' : roundedChangePercent < 0 ? 'down' : 'flat'
  const showHeroRange = rangePos !== undefined && ticker.yearLow !== undefined && ticker.yearHigh !== undefined
  const isEod = ticker.priceSource === 'yahoo-eod'
  return (
    <div className="symbol-hero-metrics">
      <div className="symbol-hero-price">
        <span className="symbol-hero-label">
          {isEod
            ? (ticker.priceAsOf ? `Close · ${formatCalendarDay(ticker.priceAsOf)}` : 'Last close')
            : 'Price'}
        </span>
        <strong>{formatMarketPrice(ticker.price)}</strong>
        {ticker.change !== undefined && ticker.changePercent !== undefined && (
          <span className="symbol-hero-change" data-tone={dayTone}>
            {`${signed(ticker.change, formatMarketPrice)} (${signed(ticker.changePercent, (value) => `${value.toFixed(2)}%`)})`}
          </span>
        )}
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
                {drawdown !== undefined && drawdown <= -1 ? ` (−${Math.abs(Math.round(drawdown))}% off high)` : ''}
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
}

function QuoteReadings({ ticker, today }: { ticker: QuotedTicker; today: string }) {
  const readingEntries = readings(ticker, today, fiftyTwoWeekPosition(ticker) === undefined)
  // Compute how many 3-col slots remain on the last row so the final metric spans cleanly with zero grey void.
  const totalSlots = readingEntries.reduce((sum, [, value]) => sum + (value.length > 22 ? 2 : 1), 0)
  const remainder = totalSlots % 3
  return (
    <section aria-labelledby="symbol-readings-title" className="symbol-card">
      <div className="symbol-card-head">
        <h2 id="symbol-readings-title">Price and volatility</h2>
        <p className="public-page-meta">
          {'Quote '}<Instant at={ticker.updatedAt} sameDay={today} />
          {ticker.metricsUpdatedAt ? <>{' · IV '}<Instant at={ticker.metricsUpdatedAt} sameDay={today} /></> : null}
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
    </section>
  )
}

/**
 * One symbol's server-rendered page (`/options/$symbol`): its research, theses, and the dated
 * events already on its calendar. It shows stored state only and says so where the calendar is
 * empty -- an empty calendar here is not a search that found nothing, because this page never
 * runs one. Prices appear only for a reader with a tastytrade login in this browser.
 */
export function SymbolPage({ page }: { page: SymbolPageData }) {
  const { catalysts } = page
  const ticker = useMemberQuote(page.ticker)
  const theses = page.theses ?? []
  const watching = page.watching ?? null
  const evidence = page.evidence ?? []
  const activeThesis = theses.find((thesis) => thesis.status === 'active')
  const priorTheses = theses.filter((thesis) => thesis.status !== 'active')
  const name = issuerName(ticker.name)
  const today = page.readAt.slice(0, 10)
  const expectedMovePct = frontExpectedMove(ticker, today)?.percent
    ?? thirtyDayExpectedMove(ticker)?.impliedPercent

  const liveQuote = ticker.updatedAt !== undefined ? ticker : undefined
  return (
    <SitePage
      activeNav="watch"
      hero={ticker.price === undefined ? undefined : <QuoteHero ticker={{ ...ticker, price: ticker.price }} />}
      intro={name}
      layout="wide"
      title={`${ticker.symbol} options`}
    >
      <div className="symbol-studio-grid">
        <div className="symbol-studio-main">
          {(activeThesis || watching || priorTheses.length > 0) && (
            <section aria-labelledby="symbol-dd-title" className="symbol-card symbol-dd-card">
              <div className="symbol-card-head">
                <h2 id="symbol-dd-title">spicytrade DD</h2>
                <Link to="/dd">All active DD →</Link>
              </div>
              {activeThesis && (() => {
                const checkIn = latestThesisCheckIn(activeThesis.updates)
                return (
                  <div className="symbol-dd-active">
                    <div className="brief-card-head">
                      <Link className="trade-line trade-link" params={{ slug: activeThesis.id }} to="/dd/$slug">
                        {activeThesis.trade}
                      </Link>
                      <div className="brief-card-tags">
                        <span className="thesis-status-pill" data-status={activeThesis.status}>
                          {THESIS_STATUS_LABELS[activeThesis.status]}
                        </span>
                        <span className="brief-dir-pill" data-direction={activeThesis.direction}>
                          {BRIEF_DIRECTION_LABELS[activeThesis.direction]}
                        </span>
                        {activeThesis.horizon && <span className="brief-horizon-pill">{activeThesis.horizon}</span>}
                      </div>
                    </div>
                    {(activeThesis.variant || activeThesis.killSwitch) && (
                      <dl className="brief-dossier">
                        {activeThesis.variant && (
                          <div data-kind="variant">
                            <dt>Variant view</dt>
                            <dd>{activeThesis.variant}</dd>
                          </div>
                        )}
                        {activeThesis.killSwitch && (
                          <div data-kind="kill-switch">
                            <dt>Kill switch</dt>
                            <dd>{activeThesis.killSwitch}</dd>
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
                    <div className="thesis-card-actions">
                      <Link className="thesis-action-link" params={{ slug: activeThesis.id }} to="/dd/$slug">
                        Read full dossier &amp; monitoring log →
                      </Link>
                    </div>
                  </div>
                )
              })()}
              {!activeThesis && watching && (
                <div className="symbol-dd-watch">
                  <div className="brief-watch-head">
                    <span className="brief-dir-pill" data-direction={watching.direction}>
                      On watch · {BRIEF_DIRECTION_LABELS[watching.direction]}
                    </span>
                    <span className="watch-since-pill">
                      Since <time dateTime={watching.firstWatchedDate}>{formatCalendarDay(watching.firstWatchedDate)}</time>
                    </span>
                  </div>
                  <p className="brief-watch-thesis">{watching.thesis}</p>
                  <p className="brief-watch-trigger">
                    <span>Trigger</span>
                    {watching.trigger}
                  </p>
                </div>
              )}
              {priorTheses.length > 0 && (
                <ul className="symbol-dd-history">
                  {priorTheses.map((thesis) => (
                    <li key={thesis.id}>
                      <Link params={{ slug: thesis.id }} to="/dd/$slug">
                        <span>{THESIS_STATUS_LABELS[thesis.status]}</span>
                        <strong>{thesis.trade}</strong>
                        <time dateTime={thesis.openedDate}>{formatCalendarDay(thesis.openedDate)}</time>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          <DdWorkbenchPanels initialResearch={page.research} symbol={ticker.symbol} />
          {liveQuote && <QuoteReadings ticker={liveQuote} today={today} />}
          <section aria-labelledby="symbol-catalysts-title" className="symbol-card">
            <h2 id="symbol-catalysts-title">Upcoming catalysts</h2>
            {catalysts.length
              ? (
                <ol className="public-catalysts runway">
                  {catalysts.map((catalyst, index) => (
                    <CatalystRow catalyst={catalyst} index={index} key={catalyst.id} now={new Date(page.readAt)} />
                  ))}
                </ol>
              )
              : <p>None on file; this page does not run a search.</p>}
          </section>
          <EvidenceLocker
            initialEvidence={evidence}
            symbol={ticker.symbol}
            thesisId={activeThesis?.id}
          />
        </div>
        <div className="symbol-studio-aside">
          {ticker.price !== undefined && ticker.price > 0 && (
            <StructureExplorer expectedMovePct={expectedMovePct} price={ticker.price} symbol={ticker.symbol} />
          )}
          <AgentDdKit
            killSwitch={activeThesis?.killSwitch}
            symbol={ticker.symbol}
            thesisSlug={activeThesis?.id}
          />
        </div>
      </div>
      <Disclaimer className="public-page-disclaimer" />
    </SitePage>
  )
}
