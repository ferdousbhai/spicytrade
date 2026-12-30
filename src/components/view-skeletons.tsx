import { Skeleton } from '#/components/ui/skeleton'

/*
 * One skeleton per market-reading view, shared by the view (until its snapshot arrives) and the
 * server-rendered shell placeholder (until the app hydrates). Each wears the loaded screen's own
 * layout classes, so the boxes sit where the content will land and nothing jumps on the way in.
 */

const WATCH_ROWS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]
const DD_TRADES = [0, 1, 2]
const DD_RAIL_ROWS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]

export function WatchSkeleton() {
  return (
    <section aria-busy="true" aria-live="polite" className="market-screen page-skeleton page-skeleton-watch">
      <p className="sr-only" role="status">Loading market data…</p>
      <div className="watch-table" aria-hidden="true">
        <div className="skeleton-toolbar">
          <Skeleton className="skeleton-title" />
          <Skeleton className="skeleton-chips" />
          <Skeleton className="skeleton-search" />
        </div>
        <Skeleton className="skeleton-caption" />
        <div className="skeleton-rows">
          {WATCH_ROWS.map((row) => (
            <div className="skeleton-row" key={row}>
              <Skeleton className="skeleton-ticker" />
              <Skeleton className="skeleton-quote" />
            </div>
          ))}
        </div>
      </div>
      <div className="instrument-focus skeleton-focus" aria-hidden="true">
        <div className="skeleton-summary">
          <div className="skeleton-stack">
            <Skeleton className="skeleton-symbol" />
            <Skeleton className="skeleton-name" />
          </div>
          <Skeleton className="skeleton-price" />
        </div>
        <Skeleton className="skeleton-gauge" />
        <Skeleton className="skeleton-caption" />
        <Skeleton className="skeleton-panel" />
      </div>
    </section>
  )
}

export function DdSkeleton() {
  return (
    <section aria-busy="true" aria-live="polite" className="brief-screen page-skeleton page-skeleton-brief">
      <p className="sr-only" role="status">Loading market data…</p>
      <div className="brief-cover" aria-hidden="true">
        <Skeleton className="skeleton-heading" />
        <Skeleton className="skeleton-caption" />
      </div>
      <div className="brief-main" aria-hidden="true">
        {DD_TRADES.map((trade) => (
          <div className="skeleton-card skeleton-trade" key={trade}>
            <Skeleton className="skeleton-heading" />
            <Skeleton className="skeleton-strip" />
            <Skeleton className="skeleton-block" />
            <Skeleton className="skeleton-block" />
          </div>
        ))}
      </div>
      <div className="brief-rail" aria-hidden="true">
        <div className="brief-rail-panels">
          <div className="skeleton-card skeleton-list">
            {DD_RAIL_ROWS.map((row) => <Skeleton className="skeleton-line" key={row} />)}
          </div>
        </div>
      </div>
    </section>
  )
}
