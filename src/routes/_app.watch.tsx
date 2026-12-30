import { createFileRoute } from '@tanstack/react-router'

import { Alert, AlertDescription, AlertTitle } from '#/components/ui/alert'
import { MarketScreen } from '../components/market-screen'
import { MarketState, SnapshotPending, useWorkspace } from '../components/spice-app'
import { WatchSkeleton } from '../components/view-skeletons'
import { appViewHead } from '../domain/site'

export const Route = createFileRoute('/_app/watch')({
  component: WatchView,
  head: () => appViewHead('/watch'),
})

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
