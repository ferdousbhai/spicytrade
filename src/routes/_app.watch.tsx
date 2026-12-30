import { createFileRoute } from '@tanstack/react-router'

import { Alert, AlertDescription, AlertTitle } from '#/components/ui/alert'
import { Skeleton } from '#/components/ui/skeleton'
import { FULL_TAPE_LENGTH, MarketScreen, tapeColumnsStyle } from '../components/market-screen'
import { MarketState, SnapshotPending, useWorkspace } from '../components/spice-app'
import { appViewHead } from '../domain/site'

export const Route = createFileRoute('/_app/watch')({
  component: WatchView,
  head: () => appViewHead('/watch'),
})

function WatchSkeleton() {
  return (
    <section aria-busy="true" aria-live="polite" className="page-skeleton page-skeleton-watch">
      <p className="sr-only" role="status">Loading market data…</p>
      <div className="skeleton-focus" aria-hidden="true">
        <div className="skeleton-rail">
          <Skeleton className="skeleton-symbol" />
          <Skeleton className="skeleton-name" />
          <Skeleton className="skeleton-price" />
          <Skeleton className="skeleton-gauge" />
          <Skeleton className="skeleton-gauge" />
        </div>
        {/* The loaded card's metric band, laid out as the card lays out a full tape. */}
        <div className="skeleton-main" style={tapeColumnsStyle(FULL_TAPE_LENGTH)}>
          {Array.from({ length: FULL_TAPE_LENGTH }, (_, metric) => <Skeleton className="skeleton-metric" key={metric} />)}
        </div>
      </div>
      <div className="skeleton-rows" aria-hidden="true">
        {[0, 1, 2, 3, 4, 5].map((row) => <Skeleton className="skeleton-row" key={row} />)}
      </div>
    </section>
  )
}

function WatchView() {
  const {
    brief,
    catalysts,
    chooseSymbol,
    connected,
    favorites,
    quotesFailed,
    selected,
    selectionError,
    snapshotReady,
    theses,
    tickers,
    viewer,
  } = useWorkspace()
  return (
    <>
      {selectionError && (
        <Alert variant="destructive">
          <AlertTitle>Selection failed</AlertTitle>
          <AlertDescription>{selectionError}</AlertDescription>
        </Alert>
      )}
      {favorites.error && (
        <Alert variant="destructive">
          <AlertTitle>Favorite update failed</AlertTitle>
          <AlertDescription>{favorites.error}</AlertDescription>
        </Alert>
      )}
      <SnapshotPending skeleton={<WatchSkeleton />} />
      {snapshotReady && selected && (
        <MarketScreen
          catalysts={catalysts}
          connected={connected}
          onSelectTicker={chooseSymbol}
          onTogglePinned={favorites.togglePinned}
          pinnedSymbols={favorites.pinnedSymbols}
          brief={brief}
          quotesFailed={quotesFailed}
          selected={selected}
          signedIn={Boolean(viewer)}
          theses={theses}
          tickers={tickers}
        />
      )}
      {snapshotReady && !selected && (
        <MarketState message="No market symbols are available." />
      )}
    </>
  )
}
