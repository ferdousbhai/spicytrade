import { type DailyBrief } from '../domain/brief'
import { marketDate } from '../domain/catalyst'
import { formatMarketMetric, formatMarketPrice, volatilityVerdict, type Ticker, type VolatilityVerdict } from '../domain/market'
import { BRIEF_ARCHIVE_PATH } from '../domain/site'
import { RecommendationCard } from './brief-card'
import { BriefHeadlines } from './brief-headlines'
import { BriefReviewed } from './brief-review'
import { BriefWatching } from './brief-watching'
import { Disclaimer } from './disclaimer'
import { formatCalendarDay, nyDateTime, nyTime } from './ny-time'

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
  return `${value > 0 ? '+' : ''}${formatMarketMetric(value)}%`
}

function directionTone(value: number): 'up' | 'down' | 'flat' {
  return value > 0 ? 'up' : value < 0 ? 'down' : 'flat'
}

/**
 * The latest DD (`/dd`): three clear tiers (Plays, Watching with concrete entry triggers, and
 * Passed) alongside a sticky live-quote rail and primary source links. Earlier issues live in
 * `/briefs`.
 *
 * A name opens in Watch only when it is in `listed`, the market this tab holds: a DD can name
 * a symbol the watchlist does not carry, and selecting that one would fail.
 */
export function BriefScreen({ latest, listed, onSymbol, tickers }: {
  latest?: DailyBrief
  listed: ReadonlySet<string>
  onSymbol: (symbol: string) => void
  tickers?: readonly Ticker[]
}) {
  if (!latest) {
    return (
      <div className="brief-screen">
        <section className="brief-empty">
          <h2>No DD yet</h2>
          <p>
            Publishes on the next trading morning.{' '}
            <a href={BRIEF_ARCHIVE_PATH}>Browse archived briefs</a>
          </p>
        </section>
      </div>
    )
  }
  const bySymbol = new Map((tickers ?? []).map((ticker) => [ticker.symbol, ticker]))
  const decisionBySymbol = new Map<string, string>()
  for (const rec of latest.recommendations) decisionBySymbol.set(rec.symbol, 'Play')
  for (const watch of latest.watching ?? []) {
    if (!decisionBySymbol.has(watch.symbol)) decisionBySymbol.set(watch.symbol, 'Watch')
  }
  for (const rev of latest.reviewed ?? []) {
    if (!decisionBySymbol.has(rev.symbol)) decisionBySymbol.set(rev.symbol, rev.decision === 'hold' ? 'Held' : 'Pass')
  }
  const mentionedSymbols = [...decisionBySymbol.keys()]
  const showBriefIndex = Boolean(tickers && mentionedSymbols.length > 0)
  const watchingCount = latest.watching?.length ?? 0
  const reviewedCount = latest.reviewed?.length ?? 0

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
          <h2 className="brief-date">
            <time dateTime={latest.marketDate}>{formatCalendarDay(latest.marketDate)}</time>
          </h2>
          <div className="brief-status-pills">
            <span className="brief-stat-pill" data-active={latest.recommendations.length > 0 ? 'true' : undefined}>
              {latest.recommendations.length} {latest.recommendations.length === 1 ? 'play' : 'plays'}
            </span>
            {watchingCount > 0 && (
              <span className="brief-stat-pill" data-active="watch">
                {watchingCount} watching
              </span>
            )}
            {reviewedCount > 0 && (
              <span className="brief-stat-pill">{reviewedCount} passed</span>
            )}
            {latest.links.length > 0 && (
              <span className="brief-stat-pill">{latest.links.length} sources</span>
            )}
          </div>
        </div>
        {/* One quiet line under the day: when it was published, by which model, and the way to
            earlier issues. The cover already names the day, so a same-day publication shows only
            its time; a later republication keeps its own date. */}
        <p className="brief-meta">
          <time dateTime={latest.publishedAt} title="Published">{publishedLabel(latest)}</time>
          <span aria-hidden="true"> · </span>
          <span title="Generated by">{latest.model}</span>
          <span aria-hidden="true"> · </span>
          <a href={BRIEF_ARCHIVE_PATH}>Archive</a>
        </p>
      </header>
      <div className="brief-main">
        {/* Plays come first; on a day with none, keep the notice slim so Watching stays above the fold. */}
        <section aria-label="Plays" className="brief-trades" data-empty={latest.recommendations.length === 0 ? 'true' : undefined}>
          {latest.recommendations.length === 0 && (
            <div className="brief-no-trades">
              <h2>No active plays</h2>
              <p>
                {watchingCount > 0
                  ? `${watchingCount} asymmetric ${watchingCount === 1 ? 'setup' : 'setups'} on watch below.`
                  : 'No setups cleared risk/reward at the open.'}
              </p>
            </div>
          )}
          {latest.recommendations.map((recommendation, index) => (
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
          watching={latest.watching}
        />
        <BriefReviewed
          name={renderSymbolControl}
          quote={renderQuote}
          reviewed={latest.reviewed}
        />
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
        <BriefHeadlines links={latest.links} />
      </div>
      {/* Said once, at the foot of the DD. */}
      <Disclaimer className="brief-footer" />
    </div>
  )
}
