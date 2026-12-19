import { useMemo } from 'react'
import { createFileRoute } from '@tanstack/react-router'

import { Skeleton } from '#/components/ui/skeleton'
import { BriefScreen } from '../components/brief-screen'
import { SnapshotPending, useWorkspace } from '../components/spice-app'
import { appViewHead } from '../domain/site'

export const Route = createFileRoute('/_app/dd')({
  component: DdView,
  head: () => appViewHead('/dd'),
})

function DdSkeleton() {
  return (
    <section aria-busy="true" aria-live="polite" className="page-skeleton page-skeleton-brief">
      <p className="sr-only" role="status">Loading market data…</p>
      <div className="skeleton-brief" aria-hidden="true">
        <Skeleton className="skeleton-name" />
        {[0, 1].map((trade) => (
          <div className="skeleton-trade" key={trade}>
            <Skeleton className="skeleton-price" />
            {[0, 1, 2, 3].map((line) => <Skeleton className="skeleton-line" key={line} />)}
          </div>
        ))}
      </div>
    </section>
  )
}

function DdView() {
  const { brief, chooseSymbol, snapshotReady, theses, tickers } = useWorkspace()
  const listed = useMemo(() => new Set(tickers.map((ticker) => ticker.symbol)), [tickers])
  return (
    <>
      <SnapshotPending skeleton={<DdSkeleton />} />
      {snapshotReady && (
        <BriefScreen latest={brief} listed={listed} onSymbol={chooseSymbol} theses={theses} tickers={tickers} />
      )}
    </>
  )
}
