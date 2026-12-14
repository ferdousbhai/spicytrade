import type { ReactNode } from 'react'

import type { BriefReview } from '../domain/brief'

/** What each decision is called beside the name. */
const DECISION_LABELS = { hold: 'Held', pass: 'No trade' } as const satisfies Record<BriefReview['decision'], string>

/**
 * The day's review, shared by the brief screen and a brief's own server-rendered page: every
 * name looked at and left alone, with the reason. The reason is model text and React escapes it.
 * `name` draws the symbol, so each surface links it its own way.
 */
export function BriefReviewed({
  name,
  quote,
  reviewed,
}: {
  name: (symbol: string) => ReactNode
  quote?: (symbol: string) => ReactNode
  reviewed: readonly BriefReview[] | undefined
}) {
  if (!reviewed?.length) return null
  return (
    <section aria-labelledby="brief-reviewed-title" className="brief-reviewed-section">
      <div className="brief-section-head">
        <h2 id="brief-reviewed-title">Reviewed</h2>
        <span className="brief-count-pill">{reviewed.length}</span>
      </div>
      <ul className="brief-reviewed">
        {reviewed.map((review, index) => (
          <li data-decision={review.decision} key={`${review.symbol}-${index}`}>
            <div className="brief-review-head">
              <h3>{name(review.symbol)}<span>{DECISION_LABELS[review.decision]}</span></h3>
              {quote ? quote(review.symbol) : null}
            </div>
            <p>{review.reason}</p>
          </li>
        ))}
      </ul>
    </section>
  )
}
