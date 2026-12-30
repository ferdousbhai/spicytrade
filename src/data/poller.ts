import { toError } from '../domain/failure'
import { DeploymentMismatchError } from './deployment'

/** Attempts after the first, and the wait before each. */
const POLL_RETRY_LIMIT = 1
const POLL_RETRY_DELAY_MS = 1_000

export type PollResult = {
  error: Error | undefined
  isFetched: boolean
}

/**
 * Drives periodic, focus, visibility, and reconnect reads for one mounted view without pulling
 * a general query-cache runtime into the bundle.
 */
export function startPoller(
  sync: (signal: AbortSignal) => Promise<void>,
  onResult: (result: PollResult) => void,
  intervalMs: number,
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
      const error = toError(cause) ?? new Error('Refresh failed')
      if (attempt < POLL_RETRY_LIMIT && !(error instanceof DeploymentMismatchError)) {
        inFlight = false
        retryTimer = setTimeout(() => { void run(attempt + 1) }, POLL_RETRY_DELAY_MS)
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
  }, intervalMs)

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
