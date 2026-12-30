import { useEffect, useState } from 'react'

import { Alert, AlertDescription } from '#/components/ui/alert'
import { Button } from '#/components/ui/button'
import { positionLabel, type WatchedPosition, WatchedPositionsSchema } from '../domain/watched-position'

const LOAD_FAILED = 'Watched positions could not be loaded. Reload the page to try again.'
const REMOVE_FAILED = 'That position could not be deleted. Try again.'

async function readPositions(response: Response): Promise<WatchedPosition[]> {
  if (!response.ok) throw new Error('WatchedPositions:request-failed')
  return WatchedPositionsSchema.parse(await response.json()).positions
}

/** What the member's agent saved, for them to see and delete. Renders only once something is saved. */
export function WatchedPositions() {
  const [positions, setPositions] = useState<WatchedPosition[]>([])
  const [error, setError] = useState<string>()
  const [removing, setRemoving] = useState<string>()

  useEffect(() => {
    const controller = new AbortController()
    void fetch('/api/watched-positions', { credentials: 'same-origin', signal: controller.signal })
      .then(readPositions)
      .then(setPositions)
      .catch(() => { if (!controller.signal.aborted) setError(LOAD_FAILED) })
    return () => controller.abort()
  }, [])

  const remove = async (id: string) => {
    setRemoving(id)
    try {
      setPositions(await readPositions(await fetch('/api/watched-positions', {
        body: JSON.stringify({ id }),
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        method: 'DELETE',
      })))
      setError(undefined)
    } catch {
      setError(REMOVE_FAILED)
    } finally {
      setRemoving(undefined)
    }
  }

  if (!positions.length && !error) return null
  return (
    <section className="connect-card">
      <h2>Watched positions</h2>
      {positions.length > 0 && (
        <ul className="connect-tokens">
          {positions.map((position) => (
            <li key={position.id}>
              <div>
                <strong>{positionLabel(position)}</strong>
                <span>{position.reason}</span>
                {position.alerts.map((alert) => (
                  <p className="watched-alert" key={alert.id}>
                    {alert.sourceUrl
                      ? <a href={alert.sourceUrl} rel="noreferrer" target="_blank">{alert.title}</a>
                      : alert.title}
                  </p>
                ))}
              </div>
              <Button
                aria-label={`Delete ${positionLabel(position)}`}
                disabled={removing !== undefined}
                onClick={() => void remove(position.id)}
                size="sm"
                variant="ghost"
              >
                Delete
              </Button>
            </li>
          ))}
        </ul>
      )}
      {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
    </section>
  )
}
