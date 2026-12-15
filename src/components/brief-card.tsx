import { BRIEF_DIRECTION_LABELS, type BriefRecommendation } from '../domain/brief'
import { ThesisMarkdown } from './thesis-markdown'

/**
 * One high-conviction play as the published DD carries it: the trade line, optional direction and
 * horizon pills, optional Variant View and Kill Switch strips, and the Markdown thesis.
 */
export function RecommendationCard({ onSymbol, recommendation }: { onSymbol?: ((symbol: string) => void) | undefined; recommendation: BriefRecommendation }) {
  const hasDossier = Boolean(recommendation.variant || recommendation.killSwitch)
  return (
    <article className="brief-card">
      <div className="brief-card-head">
        {/* The trade line is the way into the market for this name: it opens the symbol in Watch.
            Its visible text stays its accessible name, so a spoken command matches what is read. */}
        {onSymbol
          ? (
            <button className="trade-line trade-link" onClick={() => onSymbol(recommendation.symbol)} title={`Open ${recommendation.symbol} in Watch`} type="button">
              {recommendation.trade}
            </button>
          )
          : <strong className="trade-line">{recommendation.trade}</strong>}
        {(recommendation.direction || recommendation.horizon) && (
          <div className="brief-card-tags">
            {recommendation.direction && (
              <span className="brief-dir-pill" data-direction={recommendation.direction}>
                {BRIEF_DIRECTION_LABELS[recommendation.direction]}
              </span>
            )}
            {recommendation.horizon && (
              <span className="brief-horizon-pill">{recommendation.horizon}</span>
            )}
          </div>
        )}
      </div>
      {hasDossier && (
        <dl className="brief-dossier">
          {recommendation.variant && (
            <div data-kind="variant">
              <dt>Variant view</dt>
              <dd>{recommendation.variant}</dd>
            </div>
          )}
          {recommendation.killSwitch && (
            <div data-kind="kill-switch">
              <dt>Kill switch</dt>
              <dd>{recommendation.killSwitch}</dd>
            </div>
          )}
        </dl>
      )}
      <ThesisMarkdown text={recommendation.thesis} />
    </article>
  )
}
