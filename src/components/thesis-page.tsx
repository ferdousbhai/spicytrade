import { Link } from '@tanstack/react-router'

import { BRIEF_DIRECTION_LABELS } from '../domain/brief'
import { catalystCountdown, marketDate } from '../domain/catalyst'
import {
  catalystKindName,
  catalystSourceLink,
  catalystTimingLabel,
  formatMarketMetric,
  formatMarketPrice,
} from '../domain/display-format'
import { frontExpectedMove, thirtyDayExpectedMove } from '../domain/expected-move'
import { sourceHost } from '../domain/https-url'
import { fiftyTwoWeekPosition, volatilityVerdict, type VolatilityVerdict } from '../domain/market'
import type { OptionStructureKind } from '../domain/option-payoff'
import type { ThesisPageData } from '../domain/public-page'
import {
  THESIS_STATUS_LABELS,
  THESIS_UPDATE_LABELS,
  thesisScoreboard,
  type Thesis,
} from '../domain/thesis'
import { Disclaimer } from './disclaimer'
import { ArrowUpRight } from './icons'
import { formatCalendarDay, nyDate } from './ny-time'
import { StructureExplorer } from './payoff-explorer'
import { SitePage } from './site-page'
import { ThesisMarkdown } from './thesis-markdown'

const VERDICT_NAMES = {
  cheap: 'Cheap',
  fair: 'Fair',
  rich: 'Expensive',
  unavailable: 'Unavailable',
} satisfies Record<VolatilityVerdict, string>

const signedPercent = (value: number) => `${value > 0 ? '+' : value < 0 ? '−' : ''}${formatMarketMetric(Math.abs(value))}%`

function defaultKindForThesis(thesis: Pick<Thesis, 'direction' | 'horizon' | 'trade'>): OptionStructureKind {
  const tradeLower = thesis.trade.toLowerCase()
  const horizonLower = (thesis.horizon ?? '').toLowerCase()
  if (thesis.direction === 'bearish') {
    return tradeLower.includes('sell') ? 'put_spread' : 'long_put'
  }
  if (tradeLower.includes('sell')) return 'call_spread'
  if (horizonLower.includes('leaps') || horizonLower.includes('12m') || horizonLower.includes('18m')) return 'leaps_call'
  return 'long_call'
}

/**
 * Permanent server-rendered Thesis Dossier (`/dd/$slug`): Variant View, Kill Switch, live
 * performance scoreboard vs SPY, full Markdown thesis, chronological monitoring timeline,
 * upcoming catalysts, verified evidence, and interactive payoff explorer.
 */
export function ThesisPage({ page }: { page: ThesisPageData }) {
  const { catalysts, evidence, spyPrice, syncedAt, thesis, ticker } = page
  const today = syncedAt ? syncedAt.slice(0, 10) : marketDate()
  const scoreboard = thesisScoreboard(thesis, ticker?.price, spyPrice ?? undefined, today)
  const expectedMovePct = ticker
    ? (frontExpectedMove(ticker, today)?.percent ?? thirtyDayExpectedMove(ticker)?.impliedPercent)
    : undefined
  const verdict = ticker ? volatilityVerdict(ticker) : 'unavailable'
  const rangePos = ticker ? fiftyTwoWeekPosition(ticker) : undefined
  const payoffPrice = ticker?.price ?? thesis.entryPrice ?? undefined
  const now = syncedAt ? new Date(syncedAt) : new Date(`${today}T12:00:00Z`)
  const sourceBriefDate = thesis.sourceBriefId?.startsWith('brief-')
    ? thesis.sourceBriefId.slice('brief-'.length)
    : undefined

  const hero = (
    <div className="thesis-hero-meta">
      <div className="thesis-hero-tags">
        <span className="thesis-status-pill" data-status={thesis.status}>
          {THESIS_STATUS_LABELS[thesis.status]}
        </span>
        <span className="brief-dir-pill" data-direction={thesis.direction}>
          {BRIEF_DIRECTION_LABELS[thesis.direction]}
        </span>
        {thesis.horizon && <span className="brief-horizon-pill">{thesis.horizon}</span>}
        <span className="thesis-date-chip">
          Opened <time dateTime={thesis.openedDate}>{formatCalendarDay(thesis.openedDate)}</time>
        </span>
        {thesis.closedDate && (
          <span className="thesis-date-chip">
            {thesis.status === 'expired' ? 'Expired' : 'Closed'}{' '}
            <time dateTime={thesis.closedDate}>{formatCalendarDay(thesis.closedDate)}</time>
          </span>
        )}
      </div>
      <div className="thesis-scoreboard" aria-label="Thesis performance scoreboard">
        {scoreboard.entryPrice !== undefined && (
          <div className="thesis-score-cell">
            <span>Entry</span>
            <strong>{formatMarketPrice(scoreboard.entryPrice)}</strong>
          </div>
        )}
        {scoreboard.referencePrice !== undefined && (
          <div className="thesis-score-cell">
            <span>{thesis.status === 'active' ? 'Live' : 'Exit'}</span>
            <strong>{formatMarketPrice(scoreboard.referencePrice)}</strong>
          </div>
        )}
        {scoreboard.underlyingMovePercent !== undefined && (
          <div className="thesis-score-cell">
            <span>Stock move</span>
            <strong data-tone={scoreboard.tone}>{signedPercent(scoreboard.underlyingMovePercent)}</strong>
          </div>
        )}
        {scoreboard.excessVsSpyPercent !== undefined && (
          <div className="thesis-score-cell">
            <span>vs SPY</span>
            <strong data-tone={scoreboard.excessVsSpyPercent > 0 ? 'up' : scoreboard.excessVsSpyPercent < 0 ? 'down' : 'flat'}>
              {signedPercent(scoreboard.excessVsSpyPercent)}
            </strong>
          </div>
        )}
        {ticker?.ivRank !== undefined && (
          <div className="thesis-score-cell">
            <span>IV rank</span>
            <strong className={`brief-iv-chip ${verdict}`}>
              {formatMarketMetric(ticker.ivRank)} · {VERDICT_NAMES[verdict]}
            </strong>
          </div>
        )}
        {rangePos !== undefined && (
          <div className="thesis-score-cell">
            <span>52w pos</span>
            <strong>{Math.round(rangePos)}%</strong>
          </div>
        )}
      </div>
    </div>
  )

  return (
    <SitePage
      activeNav="dd"
      hero={hero}
      intro={thesis.trade}
      layout="wide"
      title={`${thesis.symbol} DD`}
    >
      <nav aria-label="Thesis links" className="public-brief-nav thesis-nav">
        <Link to="/dd">← All DD</Link>
        {ticker && (
          <Link params={{ symbol: thesis.symbol }} to="/options/$symbol">
            {thesis.symbol} DD Workbench →
          </Link>
        )}
        {sourceBriefDate && (
          <Link params={{ date: sourceBriefDate }} to="/briefs/$date">
            Issue {formatCalendarDay(sourceBriefDate)}
          </Link>
        )}
      </nav>

      <div className="symbol-studio-grid">
        <div className="symbol-studio-main">
          {(thesis.variant || thesis.killSwitch) && (
            <section aria-label="Thesis summary" className="symbol-card">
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
            </section>
          )}

          <section aria-labelledby="thesis-body-title" className="symbol-card">
            <div className="symbol-card-head">
              <h2 id="thesis-body-title">Thesis</h2>
              <p className="public-page-meta">
                {thesis.authorKind === 'house'
                  ? (thesis.model ? `House DD · ${thesis.model}` : 'House DD')
                  : (thesis.byline ?? 'Member DD')}
                {' · Last reviewed '}
                <time dateTime={thesis.lastReviewedDate}>{formatCalendarDay(thesis.lastReviewedDate)}</time>
              </p>
            </div>
            <ThesisMarkdown text={thesis.thesisMarkdown} />
          </section>

          {thesis.updates.length > 0 && (
            <section aria-labelledby="thesis-timeline-title" className="symbol-card">
              <div className="symbol-card-head">
                <h2 id="thesis-timeline-title">Monitoring log</h2>
                <span className="brief-count-pill">{thesis.updates.length}</span>
              </div>
              <ol className="thesis-timeline">
                {thesis.updates.map((update) => (
                  <li data-kind={update.kind} key={update.id}>
                    <div className="thesis-timeline-head">
                      <span className="thesis-update-kind" data-kind={update.kind}>
                        {THESIS_UPDATE_LABELS[update.kind]}
                      </span>
                      <time dateTime={update.marketDate}>{formatCalendarDay(update.marketDate)}</time>
                      {update.underlyingPrice !== null && (
                        <span className="thesis-timeline-price">
                          {thesis.symbol} {formatMarketPrice(update.underlyingPrice)}
                        </span>
                      )}
                    </div>
                    {update.trade && <p className="thesis-timeline-trade">{update.trade}</p>}
                    <p className="thesis-timeline-note">{update.note}</p>
                  </li>
                ))}
              </ol>
            </section>
          )}

          {catalysts.length > 0 && (
            <section aria-labelledby="thesis-catalysts-title" className="symbol-card">
              <h2 id="thesis-catalysts-title">Upcoming catalysts</h2>
              <ol className="public-catalysts runway">
                {catalysts.map((catalyst, index) => {
                  const source = catalystSourceLink(catalyst)
                  const timing = catalystTimingLabel(catalyst.timing)
                  return (
                    <li className={`runway-event ${catalyst.confidence}${index === 0 ? ' next' : ''}`} key={catalyst.id}>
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
                })}
              </ol>
            </section>
          )}

          {evidence.length > 0 && (
            <section aria-labelledby="thesis-evidence-title" className="symbol-card">
              <h2 id="thesis-evidence-title">Verified evidence</h2>
              <ol className="evidence-cards">
                {evidence.map((card) => (
                  <li className="evidence-card" key={card.id}>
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
          )}
        </div>

        {payoffPrice !== undefined && payoffPrice > 0 && (
          <div className="symbol-studio-aside">
            <StructureExplorer
              expectedMovePct={expectedMovePct}
              initialKind={defaultKindForThesis(thesis)}
              price={payoffPrice}
              symbol={thesis.symbol}
            />
          </div>
        )}
      </div>
      <Disclaimer className="public-page-disclaimer" />
    </SitePage>
  )
}
