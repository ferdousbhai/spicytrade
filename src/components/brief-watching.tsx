import type { ReactNode } from 'react'

import { BRIEF_DIRECTION_LABELS, type BriefWatch } from '../domain/brief'

/**
 * Asymmetric setups with a genuine thesis waiting on one concrete entry trigger (a price level,
 * IV reset, or filing confirmation). Shared by `/dd` and `/briefs/$date`; React escapes all
 * model text.
 */
export function BriefWatching({
  name,
  quote,
  watching,
}: {
  name: (symbol: string) => ReactNode
  quote?: (symbol: string) => ReactNode
  watching: readonly BriefWatch[] | undefined
}) {
  if (!watching?.length) return null
  return (
    <section aria-labelledby="brief-watching-title" className="brief-watching-section">
      <div className="brief-section-head">
        <h2 id="brief-watching-title">Watching</h2>
        <span className="brief-count-pill">{watching.length}</span>
      </div>
      <ul className="brief-watching">
        {watching.map((entry, index) => (
          <li data-direction={entry.direction} key={`${entry.symbol}-${index}`}>
            <div className="brief-watch-head">
              <h3>
                {name(entry.symbol)}
                <span className="brief-dir-pill" data-direction={entry.direction}>
                  {BRIEF_DIRECTION_LABELS[entry.direction]}
                </span>
              </h3>
              {quote ? quote(entry.symbol) : null}
            </div>
            <p className="brief-watch-thesis">{entry.thesis}</p>
            <p className="brief-watch-trigger">
              <span>Trigger</span>
              {entry.trigger}
            </p>
          </li>
        ))}
      </ul>
    </section>
  )
}
