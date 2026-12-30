import { useCallback, useEffect, useState } from 'react'

import { PUBLIC_RESPONSE_MAX_AGE_SECONDS } from '../domain/deployment'
import { toError } from '../domain/failure'
import { type PublicSymbolLookup } from '../domain/market'
import { DeploymentMismatchError, reloadForDeployment } from './deployment'
import {
  offlineSnapshotCollection,
  preferenceCollection,
  restoreOfflineSnapshot,
  selectTicker,
  syncFromCloud,
} from './collections'
import { type PollResult, startPoller } from './poller'
import { useCollection } from './reactive-store'

/** A visible tab refetches on the public snapshot's max-age, so a new observation lands. */
export const SNAPSHOT_REFETCH_MS = PUBLIC_RESPONSE_MAX_AGE_SECONDS * 1_000

export function applySnapshotQueryResult(
  result: PollResult,
  setWarning: (warning: string | undefined) => void,
): void {
  if (!result.isFetched) return
  const failure = result.error
  if (failure instanceof DeploymentMismatchError) {
    // The snapshot has already been hydrated when it could be read, so a reload that is
    // declined costs the reader nothing and is not worth a banner -- nor is one an earlier,
    // unreadable payload raised, since the data it apologized for is now on screen. Only a
    // payload this bundle could not parse leaves the screen empty, and the message names the
    // one thing that actually clears it — closing the tab, not the app, which iOS restores.
    const reloading = reloadForDeployment()
    if (failure.hydrated) setWarning(undefined)
    else if (!reloading) setWarning('spicytrade needs a newer version. Close this tab and open the site again.')
    return
  }
  // A failed sync is not something to interrupt a reader over: the saved data is still on
  // screen and the last-updated time already says how old it is. Only a failure the reader
  // must act on gets a banner.
  setWarning(undefined)
}

/**
 * Selections save one after another, so an earlier one can fail after a later one started. Only
 * the latest selection may report: its failure shows, and its success clears whatever an earlier
 * one left, so an alert never describes a choice the screen has already moved past.
 */
export function latestSelectionReporter(
  setError: (message: string | undefined) => void,
): (save: () => Promise<void>) => Promise<void> {
  let latest = 0
  return async (save) => {
    const request = ++latest
    try {
      await save()
      if (request === latest) setError(undefined)
    } catch (cause: unknown) {
      if (request === latest) setError(toError(cause)?.message ?? 'The market selection could not be saved')
    }
  }
}

export function useMarket() {
  const snapshotQuery = useCollection(offlineSnapshotCollection)
  const preferenceQuery = useCollection(preferenceCollection)
  const [bootstrapComplete, setBootstrapComplete] = useState(false)
  const [warning, setWarning] = useState<string>()
  // A selection that could not be saved is not stale market data, so it keeps its own state
  // rather than borrowing the snapshot warning.
  const [selectionError, setSelectionError] = useState<string>()
  const [selectionReporter] = useState(() => latestSelectionReporter(setSelectionError))

  useEffect(() => {
    let cancelled = false
    let stopPoller = () => {}

    void (async () => {
      // Local storage is only one bootstrap source. A corrupt or unavailable offline
      // snapshot must not prevent the independent network recovery path.
      try {
        await restoreOfflineSnapshot()
      } catch {
        if (!cancelled) setWarning('Saved market data could not be restored. Trying the network instead.')
      }
      if (cancelled) return
      stopPoller = startPoller(
        async (signal) => { await syncFromCloud(signal) },
        (result) => {
          if (cancelled) return
          applySnapshotQueryResult(result, setWarning)
          if (result.isFetched) setBootstrapComplete(true)
        },
        SNAPSHOT_REFETCH_MS,
      )
    })()

    return () => {
      cancelled = true
      stopPoller()
    }
  }, [])

  const chooseSymbol = useCallback(
    (symbol: string, lookup?: PublicSymbolLookup): Promise<void> => selectionReporter(() => selectTicker(symbol, lookup)),
    [selectionReporter],
  )

  return {
    bootstrapComplete,
    chooseSymbol,
    collectionFailed: snapshotQuery.isError || preferenceQuery.isError,
    preference: preferenceQuery.data[0],
    selectionError,
    snapshot: snapshotQuery.data[0]?.snapshot,
    warning,
  }
}
