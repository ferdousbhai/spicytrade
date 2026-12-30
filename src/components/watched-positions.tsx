import { type SubmitEvent, useEffect, useState } from 'react'
import { z } from 'zod'

import { Alert, AlertDescription } from '#/components/ui/alert'
import { Button } from '#/components/ui/button'
import { Input } from '#/components/ui/input'
import { formatMarketPrice } from '../domain/display-format'
import { MAX_POSITION_TEXT_LENGTH, positionLabel, type WatchedPosition, type WatchedPositions as Watched, WatchedPositionsSchema } from '../domain/watched-position'

const LOAD_FAILED = 'Watched positions could not be loaded. Reload the page to try again.'
const REMOVE_FAILED = 'That position could not be deleted. Try again.'

const SAVE_FAILED = 'That position could not be saved. Try again.'
const RefusalSchema = z.object({ error: z.string() })

async function readPositions(response: Response): Promise<Watched> {
  if (!response.ok) throw new Error('WatchedPositions:request-failed')
  return WatchedPositionsSchema.parse(await response.json())
}

const text = (form: FormData, name: string) => String(form.get(name) ?? '')
const price = (form: FormData, name: string) => Number(text(form, name))
const optionalNumber = (form: FormData, name: string) => (text(form, name).trim() ? price(form, name) : undefined)

function priceAlertsSummary(position: WatchedPosition): string | undefined {
  const parts: string[] = []
  if (position.priceAbove !== undefined) parts.push(`above ${formatMarketPrice(position.priceAbove)}`)
  if (position.priceBelow !== undefined) parts.push(`below ${formatMarketPrice(position.priceBelow)}`)
  if (position.movePercent !== undefined) parts.push(`±${position.movePercent}% day move`)
  return parts.length ? `EOD alerts: ${parts.join(' · ')}` : undefined
}

/** The website's way to add a position, for a member with no agent connected. */
function AddPosition({ onSaved }: { onSaved: (watched: Watched) => void }) {
  const [instrument, setInstrument] = useState<'C' | 'P' | 'shares'>('shares')
  const [error, setError] = useState<string>()
  const [saving, setSaving] = useState(false)

  const save = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setSaving(true)
    setError(undefined)
    try {
      const response = await fetch('/api/watched-positions', {
        body: JSON.stringify({
          contract: instrument === 'shares' ? undefined : {
            expiry: text(form, 'expiry'),
            optionType: instrument,
            shortStrike: text(form, 'shortStrike') ? price(form, 'shortStrike') : undefined,
            strike: price(form, 'strike'),
          },
          entryPrice: price(form, 'entryPrice'),
          kind: 'watch',
          movePercent: optionalNumber(form, 'movePercent'),
          priceAbove: optionalNumber(form, 'priceAbove'),
          priceBelow: optionalNumber(form, 'priceBelow'),
          provesWrong: text(form, 'provesWrong'),
          reason: text(form, 'reason'),
          symbol: text(form, 'symbol'),
        }),
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      })
      if (!response.ok) {
        setError(RefusalSchema.safeParse(await response.json().catch(() => null)).data?.error ?? SAVE_FAILED)
        return
      }
      onSaved(await readPositions(response))
    } catch {
      setError(SAVE_FAILED)
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="watch-form" onSubmit={(event) => void save(event)}>
      <label>Ticker<Input autoCapitalize="characters" autoComplete="off" name="symbol" required /></label>
      <label>
        Position
        <select
          onChange={(event) => {
            const { value } = event.target
            setInstrument(value === 'C' || value === 'P' ? value : 'shares')
          }}
          value={instrument}
        >
          <option value="shares">Shares</option>
          <option value="C">Call</option>
          <option value="P">Put</option>
        </select>
      </label>
      {instrument !== 'shares' && (
        <>
          <label>Expiry<Input name="expiry" required type="date" /></label>
          <label>Strike<Input inputMode="decimal" min="0" name="strike" required step="any" type="number" /></label>
          <label>Short strike, if a spread<Input inputMode="decimal" min="0" name="shortStrike" step="any" type="number" /></label>
        </>
      )}
      <label>Entry price<Input inputMode="decimal" min="0" name="entryPrice" required step="any" type="number" /></label>
      <label>Alert above (EOD $)<Input inputMode="decimal" min="0" name="priceAbove" placeholder="Optional" step="any" type="number" /></label>
      <label>Alert below (EOD $)<Input inputMode="decimal" min="0" name="priceBelow" placeholder="Optional" step="any" type="number" /></label>
      <label>Daily move alert (%)<Input inputMode="decimal" max="100" min="1" name="movePercent" placeholder="e.g. 8" step="any" type="number" /></label>
      <label className="watch-form-wide">
        Why you hold it
        <textarea maxLength={MAX_POSITION_TEXT_LENGTH} name="reason" required rows={2} />
      </label>
      <label className="watch-form-wide">
        What would prove you wrong
        <textarea maxLength={MAX_POSITION_TEXT_LENGTH} name="provesWrong" required rows={2} />
      </label>
      {error && <Alert className="watch-form-wide" variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
      <Button className="watch-form-wide" disabled={saving} type="submit">Watch position</Button>
    </form>
  )
}

/** What the member saved here or through their agent. Hidden from a member who can add nothing and saved nothing. */
export function WatchedPositions() {
  const [{ canWatch, positions }, setWatched] = useState<Watched>({ canWatch: false, positions: [] })
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string>()
  const [removing, setRemoving] = useState<string>()

  useEffect(() => {
    const controller = new AbortController()
    void fetch('/api/watched-positions', { credentials: 'same-origin', signal: controller.signal })
      .then(readPositions)
      .then(setWatched)
      .catch(() => { if (!controller.signal.aborted) setError(LOAD_FAILED) })
    return () => controller.abort()
  }, [])

  const remove = async (id: string) => {
    setRemoving(id)
    try {
      setWatched(await readPositions(await fetch('/api/watched-positions', {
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

  if (!positions.length && !canWatch && !error) return null
  return (
    <section className="connect-card connect-watched">
      <h2>Watched positions</h2>
      {positions.length > 0 && (
        <ul className="connect-tokens">
          {positions.map((position) => {
            const thresholds = priceAlertsSummary(position)
            return (
              <li key={position.id}>
                <div>
                  <strong>{positionLabel(position)}</strong>
                  <span>{position.reason}</span>
                  {thresholds && <span className="watched-thresholds">{thresholds}</span>}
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
            )
          })}
        </ul>
      )}
      {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
      {canWatch && (adding || positions.length === 0
        ? <AddPosition onSaved={(watched) => { setWatched(watched); setAdding(false); setError(undefined) }} />
        : <Button onClick={() => setAdding(true)} size="sm" type="button" variant="outline">Add position</Button>)}
    </section>
  )
}
