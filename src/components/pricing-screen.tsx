import { useEffect, useState } from 'react'
import { z } from 'zod'

import './pricing-screen.css'

import { Alert, AlertDescription, AlertTitle } from '#/components/ui/alert'
import { Button } from '#/components/ui/button'
import { Spinner } from '#/components/ui/spinner'
import { toError } from '../domain/failure'
import { MCP_MEMBER_ENDPOINT, MCP_TASTYTRADE_ENDPOINT } from '../domain/site'
import { GoogleSignInButton } from './auth-gate'
import { CopyBlock } from './copy-block'

type BillingInterval = 'month' | 'year'

/** The first thing a new Pro member does: hand the agent the positions to watch. */
const WATCH_PROMPT = 'Use spicytrade to watch my open positions. For each one, ask me why I hold it and what would prove it wrong, then save it.'

const BillingStatusSchema = z.object({
  currentPeriodEnd: z.string().optional(),
  interval: z.enum(['month', 'year']).optional(),
  maxAccounts: z.number(),
  multiBroker: z.boolean(),
  status: z.enum([
    'none',
    'incomplete',
    'incomplete_expired',
    'trialing',
    'active',
    'past_due',
    'canceled',
    'unpaid',
    'paused',
    'owner',
  ]),
  tier: z.enum(['free', 'pro']),
  trialEligible: z.boolean(),
})

type BillingStatus = z.infer<typeof BillingStatusSchema>

const RedirectSessionSchema = z.object({
  url: z.string().refine((value) => {
    try {
      return new URL(value).protocol === 'https:'
    } catch {
      return false
    }
  }),
})

const ErrorResponseSchema = z.object({ error: z.string() })
const UNEXPECTED_RESPONSE = 'spicytrade answered with something unexpected. Reload the page and try again.'

async function readJson<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error(ErrorResponseSchema.safeParse(body).data?.error ?? 'Request failed')
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success) throw new Error(UNEXPECTED_RESPONSE)
  return parsed.data
}

function useBillingStatus(signedIn: boolean) {
  const [status, setStatus] = useState<BillingStatus>()
  const [loadError, setLoadError] = useState<string>()

  useEffect(() => {
    if (!signedIn) return
    const controller = new AbortController()
    void fetch('/api/billing/status', { credentials: 'same-origin', signal: controller.signal })
      .then((response) => readJson(response, BillingStatusSchema))
      .then((body) => {
        setStatus(body)
        setLoadError(undefined)
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return
        setLoadError(toError(cause)?.message ?? 'Billing status could not be loaded.')
      })
    return () => controller.abort()
  }, [signedIn])

  return {
    loadError: signedIn ? loadError : undefined,
    loading: signedIn && status === undefined && loadError === undefined,
    status: signedIn ? status : undefined,
  }
}

function statusSummary(billing: BillingStatus): string | undefined {
  if (billing.status === 'owner') return 'Owner access'
  if (billing.status !== 'trialing' && billing.status !== 'active') return undefined
  const label = billing.status === 'trialing' ? 'Trial' : 'Active'
  const cadence = billing.interval === 'year' ? 'yearly' : billing.interval === 'month' ? 'monthly' : undefined
  const date = billing.currentPeriodEnd ? new Date(billing.currentPeriodEnd).toLocaleDateString() : undefined
  const parts = [label]
  if (cadence) parts.push(cadence)
  if (date) parts.push(billing.status === 'trialing' ? `ends ${date}` : `renews ${date}`)
  return parts.join(' · ')
}

export function PricingScreen({
  authError,
  checkoutResult,
  onNavigate = (url: string) => window.location.assign(url),
  signedIn,
}: {
  authError?: string
  checkoutResult?: 'canceled' | 'success'
  onNavigate?: (url: string) => void
  signedIn: boolean
}) {
  const [interval, setInterval] = useState<BillingInterval>('year')
  const [pending, setPending] = useState<'checkout' | 'portal'>()
  const [actionError, setActionError] = useState<string>()
  const { loadError, loading, status } = useBillingStatus(signedIn)

  const busy = pending !== undefined
  const isPro = status?.tier === 'pro'
  const showTrialOffer = !signedIn || status?.trialEligible === true
  const hasPortalRecord = Boolean(
    status && status.status !== 'none' && status.status !== 'owner',
  )
  const standingLine = status ? statusSummary(status) : undefined

  const startCheckout = async () => {
    setPending('checkout')
    setActionError(undefined)
    try {
      const session = await readJson(await fetch('/api/billing/checkout', {
        body: JSON.stringify({ interval }),
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      }), RedirectSessionSchema)
      onNavigate(session.url)
    } catch (cause) {
      setActionError(toError(cause)?.message ?? 'Checkout could not be started.')
      setPending(undefined)
    }
  }

  const openPortal = async () => {
    setPending('portal')
    setActionError(undefined)
    try {
      const session = await readJson(await fetch('/api/billing/portal', {
        credentials: 'same-origin',
        method: 'POST',
      }), RedirectSessionSchema)
      onNavigate(session.url)
    } catch (cause) {
      setActionError(toError(cause)?.message ?? 'Billing portal could not be opened.')
      setPending(undefined)
    }
  }

  return (
    <section className="pricing-screen">
      <header className="pricing-hero">
        <h1>Pricing</h1>
        <fieldset className="pricing-toggle">
          <legend>Billing interval</legend>
          <div>
            <label>
              <input
                checked={interval === 'month'}
                id="billing-interval-month"
                name="billing-interval"
                onChange={() => setInterval('month')}
                type="radio"
                value="month"
              />
              <span>Monthly</span>
            </label>
            <label>
              <input
                checked={interval === 'year'}
                id="billing-interval-year"
                name="billing-interval"
                onChange={() => setInterval('year')}
                type="radio"
                value="year"
              />
              <span>Yearly <em>Save 18%</em></span>
            </label>
          </div>
        </fieldset>
      </header>

      {checkoutResult === 'success' && (
        <Alert>
          <AlertTitle>Subscription started</AlertTitle>
          <AlertDescription>
            {isPro
              ? (
                  <>
                    <p>
                      spicytrade Pro is active on your account. <a href="/connect">Add a position to watch</a>, or connect
                      your agent there and give it this:
                    </p>
                    <CopyBlock label="Prompt" value={WATCH_PROMPT} />
                    <p>
                      Connect {MCP_TASTYTRADE_ENDPOINT} while signed in here for remote tastytrade reads and guarded orders, or
                      use {MCP_MEMBER_ENDPOINT} / the local CLI for position alerts.
                    </p>
                  </>
                )
              : 'Confirming with Stripe. Reload in a moment if your plan has not updated.'}
          </AlertDescription>
        </Alert>
      )}

      {checkoutResult === 'canceled' && (
        <Alert>
          <AlertTitle>Checkout canceled</AlertTitle>
          <AlertDescription>No charge was made.</AlertDescription>
        </Alert>
      )}

      {status?.status === 'past_due' && (
        <Alert variant="destructive">
          <AlertTitle>Payment past due</AlertTitle>
          <AlertDescription>Update your payment method in the billing portal to restore Pro access.</AlertDescription>
        </Alert>
      )}

      {loadError && (
        <Alert variant="destructive">
          <AlertTitle>Billing status unavailable</AlertTitle>
          <AlertDescription>{loadError}</AlertDescription>
        </Alert>
      )}

      {actionError && (
        <Alert variant="destructive">
          <AlertTitle>Billing action failed</AlertTitle>
          <AlertDescription>{actionError}</AlertDescription>
        </Alert>
      )}

      <div className="pricing-grid">
        <section className="pricing-card">
          <div className="pricing-card-head">
            <h2>Free</h2>
            {signedIn && status?.tier === 'free' && (
              <span className="pricing-badge pricing-badge-muted">Current plan</span>
            )}
          </div>
          <div className="pricing-amount">
            <strong>$0</strong>
          </div>
          <ul className="pricing-list">
            <li>Public watchlist, catalysts, Living DD briefs, and payoff calculator</li>
            <li>Public 4-tool research MCP and 1 local read-only brokerage account</li>
            <li>Live quotes, option chains, and Greeks via local CLI</li>
            <li>Research writes</li>
          </ul>
        </section>

        <section className="pricing-card pricing-card-pro">
          <div className="pricing-card-head">
            <h2>Pro</h2>
            {isPro
              ? <span className="pricing-badge">Current plan</span>
              : showTrialOffer
                ? <span className="pricing-badge">30-day free trial</span>
                : null}
          </div>
          <div className="pricing-amount">
            <strong>{interval === 'year' ? '$99' : '$10'}</strong>
            <span>{interval === 'year' ? '/ year' : '/ month'}</span>
          </div>
          <ul className="pricing-list">
            <li>Everything in Free</li>
            <li>Hosted remote tastytrade MCP ({MCP_TASTYTRADE_ENDPOINT}) for Claude, ChatGPT, and Gemini</li>
            <li>Guarded order execution: preview, place, cancel, reconcile</li>
            <li>Alerts on positions held at any broker: new SEC filings, catalysts, lock-ups, expiry, and EOD price or move thresholds</li>
            <li>Each alert comes with your reason for the trade and what would prove it wrong</li>
            <li>By email, and in your agent</li>
            <li>Multi-broker &amp; multi-account MCP across your linked brokerage accounts</li>
          </ul>
          {standingLine && <p className="pricing-status-meta">{standingLine}</p>}
          <div className="pricing-actions">
            {!signedIn && (
              <>
                <GoogleSignInButton callbackURL="/pricing" />
                {authError && (
                  <Alert variant="destructive">
                    <AlertTitle>Sign in unavailable</AlertTitle>
                    <AlertDescription>{authError}</AlertDescription>
                  </Alert>
                )}
              </>
            )}
            {signedIn && loading && <Spinner />}
            {signedIn && !loading && !isPro && (
              <Button disabled={busy} onClick={() => void startCheckout()} type="button">
                {pending === 'checkout' ? <Spinner data-icon="inline-start" /> : null}
                {showTrialOffer ? 'Start 30-day free trial' : 'Subscribe to Pro'}
              </Button>
            )}
            {signedIn && !loading && hasPortalRecord && (
              <Button
                disabled={busy}
                onClick={() => void openPortal()}
                type="button"
                variant={isPro ? 'default' : 'outline'}
              >
                {pending === 'portal' ? <Spinner data-icon="inline-start" /> : null}
                Manage billing
              </Button>
            )}
          </div>
        </section>
      </div>
    </section>
  )
}
