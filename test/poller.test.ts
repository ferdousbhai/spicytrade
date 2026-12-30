// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { DeploymentMismatchError } from '../src/data/deployment'
import { type PollResult, startPoller } from '../src/data/poller'

const INTERVAL_MS = 60_000
let visibility: DocumentVisibilityState
let stop: () => void

beforeEach(() => {
  vi.useFakeTimers()
  visibility = 'visible'
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
})

afterEach(() => {
  stop()
  vi.useRealTimers()
})

function start(sync: (signal: AbortSignal) => Promise<void>): PollResult[] {
  const results: PollResult[] = []
  stop = startPoller(sync, (result) => results.push(result), INTERVAL_MS)
  return results
}

it('reads at once, then on the interval while the tab is visible', async () => {
  const sync = vi.fn(async () => undefined)
  start(sync)
  await vi.advanceTimersByTimeAsync(INTERVAL_MS - 1)
  expect(sync).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(sync).toHaveBeenCalledTimes(2)
  visibility = 'hidden'
  await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3)
  expect(sync).toHaveBeenCalledTimes(2)
  visibility = 'visible'
  document.dispatchEvent(new Event('visibilitychange'))
  expect(sync).toHaveBeenCalledTimes(3)
})

it('retries a failure once before reporting it', async () => {
  const sync = vi.fn(async () => { throw new Error('offline') })
  const results = start(sync)
  await vi.advanceTimersByTimeAsync(0)
  expect(results).toEqual([])
  await vi.advanceTimersByTimeAsync(1_000)
  expect(sync).toHaveBeenCalledTimes(2)
  expect(results).toEqual([{ error: expect.objectContaining({ message: 'offline' }), isFetched: true }])
})

it('reports a newer build at once: asking again cannot help', async () => {
  const sync = vi.fn(async () => { throw new DeploymentMismatchError('next', false) })
  const results = start(sync)
  await vi.advanceTimersByTimeAsync(0)
  expect(results).toHaveLength(1)
  expect(sync).toHaveBeenCalledTimes(1)
})

it('aborts the read in flight and reports nothing once stopped', async () => {
  let seen: AbortSignal | undefined
  const results = start((signal) => {
    seen = signal
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError')))
    })
  })
  stop()
  await vi.advanceTimersByTimeAsync(INTERVAL_MS)
  expect(seen?.aborted).toBe(true)
  expect(results).toEqual([])
})
