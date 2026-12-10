import type { ReactNode } from 'react'

import type { BriefReview } from '../domain/brief'

/** What each decision is called beside the name. */
const DECISION_LABELS = { hold: 'Held', pass: 'No trade' } as const satisfies Record<BriefReview['decision'], string>

/**
 * The day's review, shared by the brief screen and a brief's own server-rendered page: every
 * name looked at and left alone, with the reason. The reason is model text and React escapes it.
 * `name` draws the symbol, so each surface links it its own way.
 */
export function BriefReviewed({ name, reviewed }: { name: (symbol: string) => ReactNode; reviewed: readonly BriefReview[] | undefined }) {
  if (!reviewed?.length) return null
  return (
    <section aria-labelledby="brief-reviewed-title" className="brief-reviewed-section">
      <h2 id="brief-reviewed-title">Reviewed</h2>
      <ul className="brief-reviewed">
        {reviewed.map((review, index) => (
          <li key={`${review.symbol}-${index}`}>
            <h3>{name(review.symbol)}<span>{DECISION_LABELS[review.decision]}</span></h3>
            <p>{review.reason}</p>
          </li>
        ))}
      </ul>
    </section>
  )
}
