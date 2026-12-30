import { Link } from '@tanstack/react-router'

import { BRIEF_DIRECTION_LABELS } from '../domain/brief'
import { catalystCountdown } from '../domain/catalyst'
import {
  catalystKindName,
  catalystSourceLink,
  catalystTimingLabel,
  formatMarketMetric,
  formatMarketPrice,
  formatSignedMarketMetric,
  signedMetricTone,
} from '../domain/display-format'
import { frontExpectedMove, thirtyDayExpectedMove } from '../domain/expected-move'
import { fiftyTwoWeekPosition, volatilityVerdict, type VolatilityVerdict } from '../domain/market'
import type { OptionStructureKind } from '../domain/option-payoff'
import type { ThesisPageData } from '../domain/public-page'
import {
  THESIS_STATUS_LABELS,
  THESIS_UPDATE_LABELS,
  thesisTone,
  type Thesis,
} from '../domain/thesis'
import { useMemberQuote } from '../data/member-quotes'
import { AgentDdKit } from './agent-dd-kit'
import { Disclaimer } from './disclaimer'
import { EvidenceLocker } from './evidence-locker'
import { ArrowUpRight } from './icons'
import { formatCalendarDay } from './ny-time'
import { StructureExplorer } from './payoff-explorer'
import { SitePage } from './site-page'
import { ThesisMarkdown } from './thesis-markdown'

const VERDICT_NAMES = {
  cheap: 'Cheap',
  fair: 'Fair',
  rich: 'Expensive',
  unavailable: 'Unavailable',
} satisfies Record<VolatilityVerdict, string>

const signedPercent = (value: number) => formatSignedMarketMetric(value, '%')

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
 * Permanent server-rendered Thesis Dossier (`/dd/$slug`): Variant View, Kill Switch,
 * scored move vs SPY, full Markdown thesis, chronological monitoring timeline,
 * upcoming catalysts, verified evidence, and, for a reader with
 * quotes of their own, the current price and an interactive payoff explorer.
 */
export function ThesisPage({ page }: { page: ThesisPageData }) {
  const { catalysts, evidence, hasSymbolPage, readAt, thesis } = page
  const { score } = thesis
  const baseTicker = page.ticker ?? { name: thesis.symbol, symbol: thesis.symbol }
  const ticker = useMemberQuote(baseTicker)
  const today = readAt.slice(0, 10)
  const expectedMovePct = frontExpectedMove(ticker, today)?.percent ?? thirtyDayExpectedMove(ticker)?.impliedPercent
  const verdict = volatilityVerdict(ticker)
  const rangePos = fiftyTwoWeekPosition(ticker)
  const now = new Date(readAt)
  const latestUpdatePrice = thesis.updates.find((update) => update.underlyingPrice != null)?.underlyingPrice ?? undefined
  const referencePrice = thesis.status === 'active'
    ? (ticker.price ?? latestUpdatePrice)
    : (thesis.exitPrice ?? latestUpdatePrice ?? undefined)
  const referenceLabel = thesis.status !== 'active'
    ? 'Exit'
    : ticker.updatedAt !== undefined
      ? 'Now'
      : ticker.priceAsOf
        ? `Close ${formatCalendarDay(ticker.priceAsOf)}`
        : 'Close'
  const payoffPrice = ticker.price ?? latestUpdatePrice ?? thesis.entryPrice ?? undefined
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
        {thesis.entryPrice != null && (
          <div className="thesis-score-cell">
            <span>Entry</span>
            <strong>{formatMarketPrice(thesis.entryPrice)}</strong>
          </div>
        )}
        {referencePrice !== undefined && (
          <div className="thesis-score-cell">
            <span>{referenceLabel}</span>
            <strong>{formatMarketPrice(referencePrice)}</strong>
          </div>
        )}
        {score && (
          <div className="thesis-score-cell">
            <span>Move to <time dateTime={score.asOf}>{formatCalendarDay(score.asOf)}</time></span>
            <strong data-tone={thesisTone(thesis)}>{signedPercent(score.movePercent)}</strong>
          </div>
        )}
        {score && score.vsSpyPercent !== null && (
          <div className="thesis-score-cell">
            <span>vs SPY</span>
            <strong data-tone={signedMetricTone(score.vsSpyPercent)}>{signedPercent(score.vsSpyPercent)}</strong>
          </div>
        )}
        {ticker.ivRank !== undefined && (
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
        {hasSymbolPage && (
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
                      {update.underlyingPrice != null && (
                        <span className="thesis-timeline-price">{formatMarketPrice(update.underlyingPrice)}</span>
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

          <EvidenceLocker
            initialEvidence={evidence}
            symbol={thesis.symbol}
            thesisId={thesis.id}
          />
        </div>

        <div className="symbol-studio-aside">
          {payoffPrice !== undefined && payoffPrice > 0 && (
            <StructureExplorer
              expectedMovePct={expectedMovePct}
              initialKind={defaultKindForThesis(thesis)}
              price={payoffPrice}
              symbol={thesis.symbol}
            />
          )}
          <AgentDdKit
            killSwitch={thesis.killSwitch}
            symbol={thesis.symbol}
            thesisSlug={thesis.id}
          />
        </div>
      </div>
      <Disclaimer className="public-page-disclaimer" />
    </SitePage>
  )
}
