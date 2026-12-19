import { useEffect, useState } from 'react'

import { PublicThesesResponseSchema, type PublicThesesResponse } from '../domain/thesis'
import { loadPublicJson } from './public-json'
import { useRetryOnFocus } from './retry-on-focus'

export type ThesesRead = {
  data?: PublicThesesResponse
  failed: boolean
  loading: boolean
}

let inFlight: Promise<ThesesRead> | undefined
let cached: PublicThesesResponse | undefined

function fetchPublicTheses(force = false): Promise<ThesesRead> {
  if (!force && cached) return Promise.resolve({ data: cached, failed: false, loading: false })
  if (inFlight) return inFlight
  const pending = loadPublicJson('/api/public-theses', PublicThesesResponseSchema)
    .then((data): ThesesRead => {
      cached = data
      return { data, failed: false, loading: false }
    })
    .catch((): ThesesRead => ({ data: cached, failed: true, loading: false }))
    .finally(() => {
      if (inFlight === pending) inFlight = undefined
    })
  inFlight = pending
  return pending
}

/**
 * Loads the durable DD hub state (active theses, trigger-radar watch setups, and closed track
 * record) once for the app shell and refreshes quietly on window focus.
 */
export function useTheses(): ThesesRead {
  const [read, setRead] = useState<ThesesRead>(() => (
    cached ? { data: cached, failed: false, loading: false } : { failed: false, loading: true }
  ))
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    void fetchPublicTheses(attempt > 0).then((loaded) => {
      if (!cancelled) setRead(loaded)
    })
    return () => { cancelled = true }
  }, [attempt])

  useRetryOnFocus(true, () => {
    setAttempt((current) => current + 1)
  })

  return read
}
