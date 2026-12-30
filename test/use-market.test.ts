// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest'

import { DEPLOYMENT_RELOAD_STORAGE_KEY, DeploymentMismatchError } from '../src/data/deployment'
import { applySnapshotQueryResult, latestSelectionReporter } from '../src/data/use-market'

describe('the newer-version notice', () => {
  it('clears once a newer build\'s snapshot hydrates, even while the reload is cooling down', () => {
    // A reload attempted moments ago holds the next one back.
    sessionStorage.setItem(DEPLOYMENT_RELOAD_STORAGE_KEY, String(Date.now()))
    const setWarning = vi.fn()
    try {
      applySnapshotQueryResult({ error: new DeploymentMismatchError('next', false), isFetched: true }, setWarning)
      expect(setWarning).toHaveBeenLastCalledWith(expect.stringContaining('needs a newer version'))

      // The next poll read the newer payload and put it on screen; the notice has nothing left
      // to apologize for.
      applySnapshotQueryResult({ error: new DeploymentMismatchError('next', true), isFetched: true }, setWarning)
      expect(setWarning).toHaveBeenLastCalledWith(undefined)
    } finally {
      sessionStorage.removeItem(DEPLOYMENT_RELOAD_STORAGE_KEY)
    }
  })
})

describe('a symbol selection that cannot be saved', () => {
  it('reports the failure and clears it once a later selection saves', async () => {
    const errors: Array<string | undefined> = []
    const report = latestSelectionReporter((message) => errors.push(message))

    await report(async () => { throw new Error('Selected market symbol is unavailable') })
    expect(errors.at(-1)).toBe('Selected market symbol is unavailable')

    await report(async () => undefined)
    expect(errors.at(-1)).toBeUndefined()
  })

  it('never lets an earlier selection that fails late outlive a later one that saved', async () => {
    const errors: Array<string | undefined> = []
    const report = latestSelectionReporter((message) => errors.push(message))
    let failEarlier: (error: Error) => void = () => undefined
    const earlier = report(() => new Promise<void>((_resolve, reject) => { failEarlier = reject }))

    await report(async () => undefined)
    failEarlier(new Error('Selected market symbol is unavailable'))
    await earlier

    expect(errors).toEqual([undefined])
  })
})
