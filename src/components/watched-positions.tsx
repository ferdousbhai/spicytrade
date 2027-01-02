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
      <label htmlFor="watch-pos-symbol">
        Ticker
        <Input autoCapitalize="characters" autoComplete="off" id="watch-pos-symbol" name="symbol" required />
      </label>
      <label htmlFor="watch-pos-instrument">
        Position
        <select
          id="watch-pos-instrument"
          name="instrument"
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
          <label htmlFor="watch-pos-expiry">Expiry<Input id="watch-pos-expiry" name="expiry" required type="date" /></label>
          <label htmlFor="watch-pos-strike">Strike<Input id="watch-pos-strike" inputMode="decimal" min="0" name="strike" required step="any" type="number" /></label>
          <label htmlFor="watch-pos-short-strike">Short strike, if a spread<Input id="watch-pos-short-strike" inputMode="decimal" min="0" name="shortStrike" step="any" type="number" /></label>
        </>
      )}
      <label htmlFor="watch-pos-entry">Entry price<Input id="watch-pos-entry" inputMode="decimal" min="0" name="entryPrice" required step="any" type="number" /></label>
      <label htmlFor="watch-pos-above">Alert above (EOD $)<Input id="watch-pos-above" inputMode="decimal" min="0" name="priceAbove" placeholder="Optional" step="any" type="number" /></label>
      <label htmlFor="watch-pos-below">Alert below (EOD $)<Input id="watch-pos-below" inputMode="decimal" min="0" name="priceBelow" placeholder="Optional" step="any" type="number" /></label>
      <label htmlFor="watch-pos-move">Daily move alert (%)<Input id="watch-pos-move" inputMode="decimal" max="100" min="1" name="movePercent" placeholder="e.g. 8" step="any" type="number" /></label>
      <label className="watch-form-wide" htmlFor="watch-pos-reason">
        Why you hold it
        <textarea id="watch-pos-reason" maxLength={MAX_POSITION_TEXT_LENGTH} name="reason" required rows={2} />
      </label>
      <label className="watch-form-wide" htmlFor="watch-pos-proves-wrong">
        What would prove you wrong
        <textarea id="watch-pos-proves-wrong" maxLength={MAX_POSITION_TEXT_LENGTH} name="provesWrong" required rows={2} />
      </label>
      {error && <Alert className="watch-form-full" variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
      <Button className="watch-form-full" disabled={saving} type="submit">Watch position</Button>
    </form>
  )
}

/** What the member saved here or through their agent, or a single upgrade prompt on Free. */
export function WatchedPositions() {
  const [{ canWatch, positions }, setWatched] = useState<Watched>({ canWatch: false, positions: [] })
  const [loaded, setLoaded] = useState(false)
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string>()
  const [removing, setRemoving] = useState<string>()

  useEffect(() => {
    const controller = new AbortController()
    void fetch('/api/watched-positions', { credentials: 'same-origin', signal: controller.signal })
      .then(readPositions)
      .then((next) => {
        setWatched(next)
        setLoaded(true)
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setError(LOAD_FAILED)
          setLoaded(true)
        }
      })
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

  if (!loaded) return null
  if (!positions.length && !canWatch && !error) {
    return (
      <section className="connect-card connect-watched">
        <h2>Watched positions</h2>
        <p>
          Pro monitors open positions at any broker for SEC filings, catalysts, expiry, and EOD moves,
          emailed beside your own reason for holding.{' '}
          <a href="/pricing">Start 30-day free trial</a>
        </p>
      </section>
    )
  }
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
