import type { ReactNode } from 'react'

import type { BriefReview } from '../domain/brief'

/** What each decision is called beside the name. */
const DECISION_LABELS = { hold: 'Held', pass: 'Pass' } as const satisfies Record<BriefReview['decision'], string>

/**
 * Names researched and left alone (or open ledger positions held), shared by `/dd` and
 * `/briefs/$date`. Styled compactly below Plays and Watching so passes stay scannable without
 * overshadowing actionable setups.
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
  const hasHolds = reviewed.some((entry) => entry.decision === 'hold')
  return (
    <section aria-labelledby="brief-reviewed-title" className="brief-reviewed-section">
      <div className="brief-section-head">
        <h2 id="brief-reviewed-title">{hasHolds ? 'Held & passed' : 'Passed'}</h2>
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
