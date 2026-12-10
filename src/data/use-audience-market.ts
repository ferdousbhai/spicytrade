import { useCallback, useEffect, useState } from 'react'

import { PUBLIC_RESPONSE_MAX_AGE_SECONDS } from '../domain/deployment'
import { toError } from '../domain/failure'
import { type MarketSnapshot, type PublicSymbolLookup, type Ticker } from '../domain/market'
import { DeploymentMismatchError, reloadForDeployment } from './deployment'
import {
  offlineSnapshotCollection,
  preferenceCollection,
  previewPublicSnapshot,
  restoreOfflineSnapshot,
  selectTicker,
  syncFromCloud,
  tickerCollection,
  type SnapshotAudience,
} from './collections'
import { useCollection } from './reactive-store'

/** A visible tab refetches on the public snapshot's max-age, so a new observation lands. */
export const SNAPSHOT_REFETCH_MS = PUBLIC_RESPONSE_MAX_AGE_SECONDS * 1_000

/** Attempts after the first, and the wait before each. */
const SNAPSHOT_RETRY_LIMIT = 1
const SNAPSHOT_RETRY_DELAY_MS = 1_000

type SnapshotPollResult = {
  error: Error | undefined
  isFetched: boolean
}

/**
 * Drives periodic, focus, visibility, and reconnect syncs for one mounted audience without pulling
 * a general query-cache runtime into the bundle.
 */
export function startSnapshotPoller(
  sync: (signal: AbortSignal) => Promise<void>,
  onResult: (result: SnapshotPollResult) => void,
): () => void {
  let stopped = false
  let inFlight = false
  let controller: AbortController | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined

  const run = async (attempt = 0): Promise<void> => {
    if (stopped || inFlight) return
    inFlight = true
    controller = new AbortController()
    const signal = controller.signal
    try {
      await sync(signal)
      if (!stopped && !signal.aborted) onResult({ error: undefined, isFetched: true })
    } catch (cause) {
      if (stopped || signal.aborted) return
      const error = toError(cause) ?? new Error('Snapshot sync failed')
      if (attempt < SNAPSHOT_RETRY_LIMIT && !(error instanceof DeploymentMismatchError)) {
        inFlight = false
        retryTimer = setTimeout(() => { void run(attempt + 1) }, SNAPSHOT_RETRY_DELAY_MS)
        return
      }
      onResult({ error, isFetched: true })
    } finally {
      inFlight = false
    }
  }

  void run()

  // Visibility, not window focus: a sitting tab on a second screen is still open.
  const interval = setInterval(() => {
    if (globalThis.document?.visibilityState !== 'hidden') void run()
  }, SNAPSHOT_REFETCH_MS)

  const onRefetch = () => {
    if (globalThis.document?.visibilityState !== 'hidden') void run()
  }

  globalThis.window?.addEventListener('focus', onRefetch)
  globalThis.window?.addEventListener('online', onRefetch)
  globalThis.document?.addEventListener('visibilitychange', onRefetch)

  return () => {
    stopped = true
    clearInterval(interval)
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    controller?.abort()
    globalThis.window?.removeEventListener('focus', onRefetch)
    globalThis.window?.removeEventListener('online', onRefetch)
    globalThis.document?.removeEventListener('visibilitychange', onRefetch)
  }
}

type AudienceSnapshotRecord = {
  audience: SnapshotAudience
  id: string
  snapshot: MarketSnapshot
}

export function audienceMarketView(
  audience: SnapshotAudience,
  snapshots: readonly AudienceSnapshotRecord[],
  tickers: readonly Ticker[],
) {
  const storedSnapshot = snapshots.find((candidate) => candidate.id === 'snapshot')
  // The live ticker collection can still hold the prior audience during a transition.
  // Never expose those rows until the atomic snapshot proves the matching audience.
  const snapshot = storedSnapshot?.audience === audience ? storedSnapshot.snapshot : undefined
  return { snapshot, tickers: snapshot ? [...tickers] : [] }
}

export function applySnapshotQueryResult(
  result: { error: Error | undefined; isFetched: boolean },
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

/**
 * `audience` is undefined until the session check resolves. Guessing "public" in the meantime
 * cost the owner their whole view on every refresh: the stored snapshot belongs to one
 * audience, and restoring for the other discards it, so a page that already had the market on
 * disk went blank and refetched. Waiting one session check is cheaper than that, and it also
 * spares the owner a full public sync they never see.
 */
export function useAudienceMarket(audience: SnapshotAudience | undefined) {
  const tickerQuery = useCollection(tickerCollection)
  const snapshotQuery = useCollection(offlineSnapshotCollection)
  const preferenceQuery = useCollection(preferenceCollection)
  const [bootstrappedAudience, setBootstrappedAudience] = useState<SnapshotAudience>()
  const [warning, setWarning] = useState<string>()
  // A selection that could not be saved is not stale market data, so it keeps its own state
  // rather than borrowing the snapshot warning.
  const [selectionError, setSelectionError] = useState<string>()
  const [selectionReporter] = useState(() => latestSelectionReporter(setSelectionError))
  const { snapshot, tickers } = audienceMarketView(
    audience ?? 'public',
    snapshotQuery.data,
    tickerQuery.data,
  )
  const preference = preferenceQuery.data[0]

  // A visitor's own cached market has no bearing on who they turn out to be, so it is drawn
  // while the session check runs. An owner's cache waits for the answer.
  useEffect(() => {
    if (audience) return
    void previewPublicSnapshot().catch(() => undefined)
  }, [audience])

  useEffect(() => {
    if (!audience) return
    let cancelled = false
    let stopPoller = () => {}

    void (async () => {
      // Local storage is only one bootstrap source. A corrupt or unavailable offline
      // snapshot must not prevent the independent network recovery path.
      try {
        await restoreOfflineSnapshot(audience)
      } catch {
        if (!cancelled) setWarning('Saved market data could not be restored. Trying the network instead.')
      }
      if (cancelled) return
      stopPoller = startSnapshotPoller(
        async (signal) => { await syncFromCloud(audience, signal) },
        (result) => {
          if (cancelled) return
          applySnapshotQueryResult(result, setWarning)
          if (result.isFetched) setBootstrappedAudience(audience)
        },
      )
    })()

    return () => {
      cancelled = true
      stopPoller()
    }
  }, [audience])

  const chooseSymbol = useCallback(
    (symbol: string, lookup?: PublicSymbolLookup): Promise<void> => selectionReporter(() => selectTicker(symbol, lookup)),
    [selectionReporter],
  )

  return {
    // An unknown audience has not bootstrapped anything. Comparing two undefined values read
    // as finished, which would report an empty market as unavailable during the session check.
    bootstrapComplete: audience !== undefined && bootstrappedAudience === audience,
    chooseSymbol,
    collectionFailed: tickerQuery.isError || snapshotQuery.isError || preferenceQuery.isError,
    preference,
    selectionError,
    snapshot,
    tickers,
    warning,
  }
}
