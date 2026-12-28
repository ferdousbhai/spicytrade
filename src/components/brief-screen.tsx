import type { ReactNode } from 'react'

import { BRIEF_DIRECTION_LABELS, type DailyBrief } from '../domain/brief'
import { marketDate } from '../domain/catalyst'
import { formatSignedMarketMetric, signedMetricTone } from '../domain/display-format'
import {
  fiftyTwoWeekPosition,
  formatMarketMetric,
  formatMarketPrice,
  volatilityVerdict,
  type Ticker,
  type VolatilityVerdict,
} from '../domain/market'
import { BRIEF_ARCHIVE_PATH, symbolPagePath, thesisPagePath } from '../domain/site'
import {
  latestThesisCheckIn,
  THESIS_STATUS_LABELS,
  THESIS_UPDATE_LABELS,
  thesisScoreboard,
  type PublicThesesResponse,
  type ThesisWithUpdates,
  type WatchingSetup,
} from '../domain/thesis'
import { RecommendationCard } from './brief-card'
import { BriefHeadlines } from './brief-headlines'
import { BriefReviewed } from './brief-review'
import { BriefWatching } from './brief-watching'
import { Disclaimer } from './disclaimer'
import { formatCalendarDay, nyDateTime, nyTime } from './ny-time'
import { ThesisMarkdown } from './thesis-markdown'

const VERDICT_LABELS = {
  cheap: 'Cheap',
  fair: 'Fair',
  rich: 'Expensive',
  unavailable: '—',
} satisfies Record<VolatilityVerdict, string>

export function publishedLabel(brief: Pick<DailyBrief, 'marketDate' | 'publishedAt'>): string {
  const published = new Date(brief.publishedAt)
  return marketDate(published) === brief.marketDate ? nyTime.format(published) : nyDateTime.format(published)
}

function signedPercent(value: number): string {
  return formatSignedMarketMetric(value, '%')
}

function directionTone(value: number): 'up' | 'down' | 'flat' {
  return signedMetricTone(value)
}

/**
 * One durable active thesis card on the Living DD Hub: stays visible across days until closed or
 * expired, showing live scoreboard vs SPY, Variant View, Kill Switch, latest monitoring check-in,
 * expandable full thesis, and direct links to the permanent dossier (`/dd/$slug`) and Ticker DD
 * Workbench (`/options/$symbol`).
 */
function ActiveThesisCard({
  listed,
  onSymbol,
  spyPrice,
  thesis,
  ticker,
  today,
}: {
  listed: boolean
  onSymbol: (symbol: string) => void
  spyPrice?: number
  thesis: ThesisWithUpdates
  ticker?: Ticker
  today: string
}) {
  const scoreboard = thesisScoreboard(thesis, ticker?.price, spyPrice, today)
  const checkIn = latestThesisCheckIn(thesis.updates)
  const verdict = ticker ? volatilityVerdict(ticker) : 'unavailable'
  const rangePos = ticker ? fiftyTwoWeekPosition(ticker) : undefined
  const hasDossier = Boolean(thesis.variant || thesis.killSwitch)

  return (
    <article className="brief-card thesis-hub-card" data-direction={thesis.direction}>
      <div className="brief-card-head">
        <div className="thesis-card-title">
          <a className="trade-line trade-link" href={thesisPagePath(thesis.id)}>
            {thesis.trade}
          </a>
          <span className="thesis-opened-meta">
            Opened <time dateTime={thesis.openedDate}>{formatCalendarDay(thesis.openedDate)}</time>
            {scoreboard.holdingDays !== undefined && scoreboard.holdingDays > 0
              ? ` · ${scoreboard.holdingDays}d`
              : ''}
          </span>
        </div>
        <div className="brief-card-tags">
          <span className="brief-dir-pill" data-direction={thesis.direction}>
            {BRIEF_DIRECTION_LABELS[thesis.direction]}
          </span>
          {thesis.horizon && <span className="brief-horizon-pill">{thesis.horizon}</span>}
        </div>
      </div>

      {(scoreboard.entryPrice !== undefined || ticker) && (
        <div className="thesis-score-strip" aria-label={`${thesis.symbol} live scoreboard`}>
          {scoreboard.entryPrice !== undefined && (
            <span className="thesis-score-metric">
              <em>Entry</em>
              <strong>{formatMarketPrice(scoreboard.entryPrice)}</strong>
            </span>
          )}
          {ticker && (
            <span className="thesis-score-metric">
              <em>Live</em>
              <strong>{formatMarketPrice(ticker.price)}</strong>
            </span>
          )}
          {scoreboard.underlyingMovePercent !== undefined && (
            <span className="thesis-score-metric">
              <em>Move</em>
              <strong data-tone={scoreboard.tone}>{signedPercent(scoreboard.underlyingMovePercent)}</strong>
            </span>
          )}
          {scoreboard.excessVsSpyPercent !== undefined && (
            <span className="thesis-score-metric">
              <em>vs SPY</em>
              <strong data-tone={directionTone(scoreboard.excessVsSpyPercent)}>
                {signedPercent(scoreboard.excessVsSpyPercent)}
              </strong>
            </span>
          )}
          {ticker?.ivRank !== undefined && (
            <span className={`brief-iv-chip ${verdict}`}>
              IVR {formatMarketMetric(ticker.ivRank)} · {VERDICT_LABELS[verdict]}
            </span>
          )}
          {rangePos !== undefined && (
            <span className="thesis-score-metric">
              <em>52w</em>
              <strong>{Math.round(rangePos)}%</strong>
            </span>
          )}
        </div>
      )}

      {hasDossier && (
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

      {hasDossier
        ? (
          <details className="thesis-expand">
            <summary>Read full thesis</summary>
            <ThesisMarkdown text={thesis.thesisMarkdown} />
          </details>
        )
        : <ThesisMarkdown text={thesis.thesisMarkdown} />}

      <div className="thesis-card-actions">
        <a className="thesis-action-link" href={thesisPagePath(thesis.id)}>
          Full dossier &amp; log ({thesis.updates.length}) →
        </a>
        {listed && (
          <a className="thesis-action-link" href={symbolPagePath(thesis.symbol)}>
            {thesis.symbol} DD Workbench →
          </a>
        )}
        {listed && (
          <button
            className="thesis-action-button"
            onClick={() => onSymbol(thesis.symbol)}
            title={`Open ${thesis.symbol} in Watch`}
            type="button"
          >
            Inspect in Watch
          </button>
        )}
      </div>
    </article>
  )
}

/** Persistent deduplicated Trigger Radar rendered from `watching_setups`. */
function PersistentWatchingSection({
  listed,
  onSymbol,
  quote,
  watching,
}: {
  listed: ReadonlySet<string>
  onSymbol: (symbol: string) => void
  quote: (symbol: string) => ReactNode
  watching: readonly WatchingSetup[]
}) {
  if (!watching.length) return null
  return (
    <section aria-labelledby="brief-watching-title" className="brief-watching-section">
      <div className="brief-section-head">
        <h2 id="brief-watching-title">On watch</h2>
        <span className="brief-count-pill">{watching.length}</span>
      </div>
      <ul className="brief-watching">
        {watching.map((entry) => (
          <li data-direction={entry.direction} key={entry.symbol}>
            <div className="brief-watch-head">
              <h3>
                {listed.has(entry.symbol)
                  ? (
                    <button
                      className="trade-link"
                      onClick={() => onSymbol(entry.symbol)}
                      title={`Open ${entry.symbol} in Watch`}
                      type="button"
                    >
                      {entry.symbol}
                    </button>
                  )
                  : entry.symbol}
                <span className="brief-dir-pill" data-direction={entry.direction}>
                  {BRIEF_DIRECTION_LABELS[entry.direction]}
                </span>
                <span className="watch-since-pill">
                  Since <time dateTime={entry.firstWatchedDate}>{formatCalendarDay(entry.firstWatchedDate)}</time>
                </span>
              </h3>
              {quote(entry.symbol)}
            </div>
            <p className="brief-watch-thesis">{entry.thesis}</p>
            <p className="brief-watch-trigger">
              <span>Trigger</span>
              {entry.trigger}
            </p>
            {listed.has(entry.symbol) && (
              <div className="thesis-watch-links">
                <a href={symbolPagePath(entry.symbol)}>{entry.symbol} DD Workbench →</a>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

/** Public track record of closed and expired theses. */
function TrackRecordSection({ closed }: { closed: readonly ThesisWithUpdates[] }) {
  if (!closed.length) return null
  return (
    <section aria-labelledby="dd-track-record-title" className="track-record-section">
      <div className="brief-section-head">
        <h2 id="dd-track-record-title">Track record</h2>
        <span className="brief-count-pill">{closed.length}</span>
      </div>
      <ol className="track-record-list">
        {closed.map((thesis) => {
          const score = thesisScoreboard(thesis)
          return (
            <li data-status={thesis.status} key={thesis.id}>
              <div className="track-record-head">
                <a className="trade-link" href={thesisPagePath(thesis.id)}>
                  <strong>{thesis.symbol}</strong>
                  <span>{thesis.trade}</span>
                </a>
                <div className="brief-card-tags">
                  <span className="thesis-status-pill" data-status={thesis.status}>
                    {THESIS_STATUS_LABELS[thesis.status]}
                  </span>
                  <span className="brief-dir-pill" data-direction={thesis.direction}>
                    {BRIEF_DIRECTION_LABELS[thesis.direction]}
                  </span>
                </div>
              </div>
              <div className="track-record-stats">
                <span>
                  <time dateTime={thesis.openedDate}>{formatCalendarDay(thesis.openedDate)}</time>
                  {' → '}
                  {thesis.closedDate ? <time dateTime={thesis.closedDate}>{formatCalendarDay(thesis.closedDate)}</time> : '—'}
                  {score.holdingDays !== undefined ? ` (${score.holdingDays}d)` : ''}
                </span>
                {score.entryPrice !== undefined && score.referencePrice !== undefined && (
                  <span>
                    {formatMarketPrice(score.entryPrice)} → {formatMarketPrice(score.referencePrice)}
                  </span>
                )}
                {score.underlyingMovePercent !== undefined && (
                  <strong data-tone={score.tone}>{signedPercent(score.underlyingMovePercent)}</strong>
                )}
                {score.excessVsSpyPercent !== undefined && (
                  <span data-tone={directionTone(score.excessVsSpyPercent)}>
                    {signedPercent(score.excessVsSpyPercent)} vs SPY
                  </span>
                )}
              </div>
              {thesis.closeReason && <p className="track-record-reason">{thesis.closeReason}</p>}
            </li>
          )
        })}
      </ol>
    </section>
  )
}

/**
 * The Living DD Hub (`/dd`): persistent Active Theses monitored across days, deduplicated On Watch
 * setups with concrete entry triggers, public closed Track Record, and the latest run's passes &
 * cited sources. Falls back cleanly to a single `DailyBrief` view when `theses` is absent.
 */
export function BriefScreen({ latest, listed, onSymbol, theses, tickers }: {
  latest?: DailyBrief
  listed: ReadonlySet<string>
  onSymbol: (symbol: string) => void
  theses?: PublicThesesResponse
  tickers?: readonly Ticker[]
}) {
  const hasDurable = Boolean(theses && (theses.active.length > 0 || theses.watching.length > 0 || theses.closed.length > 0))
  if (!latest && !hasDurable) {
    return (
      <div className="brief-screen">
        <section className="brief-empty">
          <h1>No DD yet</h1>
          <p>
            Publishes on the next trading morning.{' '}
            <a href={BRIEF_ARCHIVE_PATH}>Browse archived briefs</a>
          </p>
        </section>
      </div>
    )
  }

  const bySymbol = new Map((tickers ?? []).map((ticker) => [ticker.symbol, ticker]))
  const spyPrice = bySymbol.get('SPY')?.price
  const today = latest?.marketDate ?? theses?.latestBriefDate ?? marketDate()
  const activeTheses = theses?.active ?? []
  const closedTheses = theses?.closed ?? []
  const persistentWatching = theses?.watching ?? []
  const useDurableHub = Boolean(theses && (activeTheses.length > 0 || persistentWatching.length > 0 || closedTheses.length > 0))

  // When active theses already display their latest `hold` check-in above, show only `pass` items
  // in the latest run's Passed section so holds are not repeated twice on the same screen.
  const activeSymbolSet = new Set(activeTheses.map((thesis) => thesis.symbol))
  const latestReviewed = useDurableHub
    ? (latest?.reviewed ?? []).filter((entry) => entry.decision === 'pass' || !activeSymbolSet.has(entry.symbol))
    : latest?.reviewed

  const decisionBySymbol = new Map<string, string>()
  if (useDurableHub) {
    for (const thesis of activeTheses) decisionBySymbol.set(thesis.symbol, 'Play')
    for (const watch of persistentWatching) {
      if (!decisionBySymbol.has(watch.symbol)) decisionBySymbol.set(watch.symbol, 'Watch')
    }
    for (const rev of latestReviewed ?? []) {
      if (!decisionBySymbol.has(rev.symbol)) decisionBySymbol.set(rev.symbol, rev.decision === 'hold' ? 'Held' : 'Pass')
    }
  } else if (latest) {
    for (const rec of latest.recommendations) decisionBySymbol.set(rec.symbol, 'Play')
    for (const watch of latest.watching ?? []) {
      if (!decisionBySymbol.has(watch.symbol)) decisionBySymbol.set(watch.symbol, 'Watch')
    }
    for (const rev of latest.reviewed ?? []) {
      if (!decisionBySymbol.has(rev.symbol)) decisionBySymbol.set(rev.symbol, rev.decision === 'hold' ? 'Held' : 'Pass')
    }
  }
  const mentionedSymbols = [...decisionBySymbol.keys()]
  const showBriefIndex = Boolean(tickers && mentionedSymbols.length > 0)
  const playCount = useDurableHub ? activeTheses.length : (latest?.recommendations.length ?? 0)
  const watchingCount = useDurableHub ? persistentWatching.length : (latest?.watching?.length ?? 0)
  const reviewedCount = latestReviewed?.length ?? 0

  const renderSymbolControl = (symbol: string) => (listed.has(symbol)
    ? <button className="trade-link" onClick={() => onSymbol(symbol)} title={`Open ${symbol} in Watch`} type="button">{symbol}</button>
    : symbol)

  const renderQuote = (symbol: string) => {
    const ticker = bySymbol.get(symbol)
    if (!ticker) return null
    const verdict = volatilityVerdict(ticker)
    return (
      <span className="brief-review-quote">
        <strong>{formatMarketPrice(ticker.price)}</strong>
        <span data-tone={directionTone(ticker.changePercent)}>{signedPercent(ticker.changePercent)}</span>
        {ticker.ivRank !== undefined && (
          <em className={`brief-iv-chip ${verdict}`}>IVR {formatMarketMetric(ticker.ivRank)}</em>
        )}
      </span>
    )
  }

  return (
    <div className="brief-screen">
      <header className="brief-cover">
        <div className="brief-cover-main">
          <h1 className="brief-date">
            {useDurableHub ? 'Active DD' : <time dateTime={latest!.marketDate}>{formatCalendarDay(latest!.marketDate)}</time>}
          </h1>
          <div className="brief-status-pills">
            <span className="brief-stat-pill" data-active={playCount > 0 ? 'true' : undefined}>
              {playCount} {useDurableHub ? 'active' : (playCount === 1 ? 'play' : 'plays')}
            </span>
            {watchingCount > 0 && (
              <span className="brief-stat-pill" data-active="watch">
                {watchingCount} watching
              </span>
            )}
            {closedTheses.length > 0 && (
              <span className="brief-stat-pill">{closedTheses.length} closed</span>
            )}
            {reviewedCount > 0 && (
              <span className="brief-stat-pill">{reviewedCount} passed</span>
            )}
            {latest && latest.links.length > 0 && (
              <span className="brief-stat-pill">{latest.links.length} sources</span>
            )}
          </div>
        </div>
        <p className="brief-meta">
          {latest && (
            <>
              {useDurableHub && (
                <>
                  <span>Latest check <time dateTime={latest.marketDate}>{formatCalendarDay(latest.marketDate)}</time></span>
                  <span aria-hidden="true"> · </span>
                </>
              )}
              <time dateTime={latest.publishedAt} title="Published">{publishedLabel(latest)}</time>
              <span aria-hidden="true"> · </span>
              <span title="Generated by">{latest.model}</span>
              <span aria-hidden="true"> · </span>
            </>
          )}
          <a href={BRIEF_ARCHIVE_PATH}>Archive</a>
        </p>
      </header>
      <div className="brief-main">
        {useDurableHub ? (
          <>
            <section aria-label="Active theses" className="brief-trades" data-empty={activeTheses.length === 0 ? 'true' : undefined}>
              {activeTheses.length === 0 && (
                <div className="brief-no-trades">
                  <h2>No active theses</h2>
                  <p>
                    {watchingCount > 0
                      ? `${watchingCount} asymmetric ${watchingCount === 1 ? 'setup' : 'setups'} on watch below.`
                      : 'Waiting on a clear mispricing.'}
                  </p>
                </div>
              )}
              {activeTheses.map((thesis) => (
                <ActiveThesisCard
                  key={thesis.id}
                  listed={listed.has(thesis.symbol)}
                  onSymbol={onSymbol}
                  spyPrice={spyPrice}
                  thesis={thesis}
                  ticker={bySymbol.get(thesis.symbol)}
                  today={today}
                />
              ))}
            </section>
            <PersistentWatchingSection
              listed={listed}
              onSymbol={onSymbol}
              quote={renderQuote}
              watching={persistentWatching}
            />
            <TrackRecordSection closed={closedTheses} />
            <BriefReviewed
              name={renderSymbolControl}
              quote={renderQuote}
              reviewed={latestReviewed}
            />
          </>
        ) : (
          <>
            <section aria-label="Plays" className="brief-trades" data-empty={latest!.recommendations.length === 0 ? 'true' : undefined}>
              {latest!.recommendations.length === 0 && (
                <div className="brief-no-trades">
                  <h2>No active plays</h2>
                  <p>
                    {watchingCount > 0
                      ? `${watchingCount} asymmetric ${watchingCount === 1 ? 'setup' : 'setups'} on watch below.`
                      : 'No setups cleared risk/reward at the open.'}
                  </p>
                </div>
              )}
              {latest!.recommendations.map((recommendation, index) => (
                <RecommendationCard
                  key={`${recommendation.symbol}-${index}`}
                  onSymbol={listed.has(recommendation.symbol) ? onSymbol : undefined}
                  recommendation={recommendation}
                />
              ))}
            </section>
            <BriefWatching
              name={renderSymbolControl}
              quote={renderQuote}
              watching={latest!.watching}
            />
            <BriefReviewed
              name={renderSymbolControl}
              quote={renderQuote}
              reviewed={latest!.reviewed}
            />
          </>
        )}
      </div>
      <div className="brief-rail">
        {showBriefIndex && (
          <section aria-label="DD tickers live snapshot" className="brief-tickers-panel">
            <div className="brief-section-head">
              <h2>In this DD</h2>
              <span className="brief-count-pill">{mentionedSymbols.length}</span>
            </div>
            <ul className="brief-tickers-list">
              {mentionedSymbols.map((symbol) => {
                const ticker = bySymbol.get(symbol)
                const decision = decisionBySymbol.get(symbol)
                if (!ticker) {
                  return (
                    <li className="brief-ticker-static" key={symbol}>
                      <span className="brief-ticker-sym">{symbol}</span>
                      <span className="brief-ticker-muted" />
                      <span className="brief-ticker-muted" />
                      <span className="brief-ticker-muted">{decision}</span>
                    </li>
                  )
                }
                const verdict = volatilityVerdict(ticker)
                return (
                  <li key={symbol}>
                    <button
                      className="brief-ticker-row"
                      onClick={() => onSymbol(symbol)}
                      title={`${symbol} · ${decision}`}
                      type="button"
                    >
                      <span className="brief-ticker-sym" data-tier={decision?.toLowerCase()}>{symbol}</span>
                      <span className="brief-ticker-price">{formatMarketPrice(ticker.price)}</span>
                      <span className="brief-ticker-change" data-tone={directionTone(ticker.changePercent)}>
                        {signedPercent(ticker.changePercent)}
                      </span>
                      <span className={`brief-ticker-iv ${verdict}`}>
                        {ticker.ivRank !== undefined ? `${formatMarketMetric(ticker.ivRank)} · ${VERDICT_LABELS[verdict]}` : VERDICT_LABELS[verdict]}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </section>
        )}
        {latest && <BriefHeadlines links={latest.links} />}
      </div>
      <Disclaimer className="brief-footer" />
    </div>
  )
}
