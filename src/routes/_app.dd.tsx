import { useMemo } from 'react'
import { createFileRoute } from '@tanstack/react-router'

import { BriefScreen } from '../components/brief-screen'
import { SnapshotPending, useWorkspace } from '../components/spice-app'
import { DdSkeleton } from '../components/view-skeletons'
import { appViewHead } from '../domain/site'

export const Route = createFileRoute('/_app/dd')({
  component: DdView,
  head: () => appViewHead('/dd'),
})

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
