import { readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { type JsonObject } from '../src/domain/json-payload'
import { OWNER_EMAIL, type AuthenticatedIdentity } from '../src/server/auth-constants'
import {
  createBillingPortalSession,
  createProCheckoutSession,
  FREE_MAX_ACCOUNTS,
  handleBillingCheckoutRequest,
  handleBillingPortalRequest,
  handleBillingStatusRequest,
  handleStripeWebhookEvent,
  handleStripeWebhookRequest,
  MAX_STRIPE_WEBHOOK_BYTES,
  PRO_MAX_ACCOUNTS,
  PRO_TRIAL_DAYS,
  readMemberEntitlement,
  STRIPE_WEBHOOK_TOLERANCE_SECONDS,
  StripeBillingError,
  verifyStripeWebhookSignature,
  type BillingRouteEnv,
} from '../src/server/stripe-billing'
import { migrationStore, seedMember, type SqliteD1Store } from './sqlite-d1'

const ORIGIN = 'https://spicy.trade'
const STRIPE_SECRET = 'sk_test_spicytrade_secret_do_not_log'
const WEBHOOK_SECRET = 'whsec_test_spicytrade_secret_do_not_log'
const PRICE_MONTHLY = 'price_pro_monthly_10'
const PRICE_YEARLY = 'price_pro_yearly_99'
const NOW = new Date('2026-12-24T12:00:00.000Z')
const NOW_UNIX = Math.floor(NOW.getTime() / 1000)

type RecordedStripeCall = {
  authorization: string | null
  contentType: string | null
  params: URLSearchParams
  url: string
}

let store: SqliteD1Store
let env: BillingRouteEnv
let stripeCalls: RecordedStripeCall[]
let stripeHandler: (call: RecordedStripeCall) => Response
let logged: Array<ReadonlyArray<string>>

async function signPayload(
  rawBody: string,
  secret = WEBHOOK_SECRET,
  timestampSeconds = NOW_UNIX,
  extraSignatures: readonly string[] = [],
): Promise<string> {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { hash: 'SHA-256', name: 'HMAC' },
    false,
    ['sign'],
  )
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestampSeconds}.${rawBody}`))
  const hex = [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  const parts = [`t=${timestampSeconds}`, ...extraSignatures, `v1=${hex}`]
  return parts.join(',')
}

function signedInAs(id: string, email = `${id}@example.com`): () => Promise<AuthenticatedIdentity> {
  return async () => ({ email, id, name: 'Member' })
}

function mockFetch(): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers)
    const call: RecordedStripeCall = {
      authorization: headers.get('Authorization'),
      contentType: headers.get('Content-Type'),
      params: new URLSearchParams(String(init?.body ?? '')),
      url: String(input),
    }
    stripeCalls.push(call)
    return stripeHandler(call)
  }
}

beforeEach(async () => {
  store = await migrationStore()
  seedMember(store, 'member-1', 'member-1@example.com')
  seedMember(store, 'member-2', 'member-2@example.com')
  seedMember(store, 'owner-1', OWNER_EMAIL)
  env = {
    AUTH_BASE_URL: ORIGIN,
    DB: store.database,
    STRIPE_PRO_MONTHLY_PRICE_ID: PRICE_MONTHLY,
    STRIPE_PRO_YEARLY_PRICE_ID: PRICE_YEARLY,
    STRIPE_SECRET_KEY: STRIPE_SECRET,
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  }
  stripeCalls = []
  stripeHandler = (call) => {
    if (call.url.endsWith('/checkout/sessions')) {
      return Response.json({ id: 'cs_test_123', url: 'https://checkout.stripe.com/c/pay/cs_test_123' })
    }
    if (call.url.endsWith('/billing_portal/sessions')) {
      return Response.json({ id: 'bps_test_123', url: 'https://billing.stripe.com/p/session/bps_test_123' })
    }
    return new Response('not found', { status: 404 })
  }
  logged = []
  vi.spyOn(console, 'error').mockImplementation((...args) => {
    logged.push(args.map(String))
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  store.close()
})

describe('migration 0065_member_subscriptions.sql', () => {
  it('enforces constraints, indexes, and foreign-key cascade on user deletion', async () => {
    const initial = await readFile(new URL('../migrations/0001_spice.sql', import.meta.url), 'utf8')
    const migration = await readFile(new URL('../migrations/0065_member_subscriptions.sql', import.meta.url), 'utf8')
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    db.exec(initial)
    db.exec(migration)

    expect(
      db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'member_subscriptions' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      ).all(),
    ).toEqual([
      { name: 'member_subscriptions_stripe_customer_id' },
      { name: 'member_subscriptions_stripe_subscription_id' },
    ])

    db.prepare(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES ('u-1', 'Member', 'u1@example.com', 1, 'now', 'now')`,
    ).run()

    const insert = db.prepare(
      `INSERT INTO member_subscriptions
        (user_id, stripe_customer_id, stripe_subscription_id, plan, interval, status, trial_used, current_period_end, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`,
    )

    expect(() => insert.run('u-1', 'cus_1', 'sub_1', 'pro', 'month', 'trialing', 1, '2027-01-07T00:00:00.000Z')).not.toThrow()
    expect(() => insert.run('missing-user', 'cus_2', 'sub_2', 'pro', 'month', 'active', 1, null)).toThrow(/FOREIGN KEY/)
    expect(() => insert.run('u-1', 'cus_2', 'sub_2', 'enterprise', 'month', 'active', 1, null)).toThrow()

    db.prepare('DELETE FROM member_subscriptions WHERE user_id = ?').run('u-1')
    expect(() => insert.run('u-1', 'cus_1', 'sub_1', 'pro', 'week', 'active', 1, null)).toThrow(/CHECK/)
    expect(() => insert.run('u-1', 'cus_1', 'sub_1', 'pro', 'month', 'bogus', 1, null)).toThrow(/CHECK/)
    expect(() => insert.run('u-1', 'cus_1', 'sub_1', 'pro', 'month', 'active', 2, null)).toThrow(/CHECK/)

    insert.run('u-1', 'cus_1', 'sub_1', 'pro', 'year', 'active', 1, '2027-12-24T00:00:00.000Z')
    db.prepare(`DELETE FROM "user" WHERE "id" = 'u-1'`).run()
    expect(db.prepare('SELECT count(*) AS count FROM member_subscriptions').get()).toEqual({ count: 0 })
    db.close()
  })
})

describe('verifyStripeWebhookSignature', () => {
  it('accepts valid HMAC-SHA256 signatures including key-rotation multi-v1 headers', async () => {
    const body = JSON.stringify({ data: { object: {} }, id: 'evt_1', type: 'ping' })
    const validSingle = await signPayload(body)
    expect(await verifyStripeWebhookSignature(body, validSingle, WEBHOOK_SECRET, { now: NOW })).toBe(true)

    const validRotated = await signPayload(body, WEBHOOK_SECRET, NOW_UNIX, [
      'v0=deadbeef',
      `v1=${'0'.repeat(64)}`,
    ])
    expect(await verifyStripeWebhookSignature(body, validRotated, WEBHOOK_SECRET, { now: NOW })).toBe(true)
  })

  it('rejects tampered payloads, wrong secrets, duplicate timestamps, and expired or future replays', async () => {
    const body = JSON.stringify({ data: { object: {} }, id: 'evt_2', type: 'ping' })
    const valid = await signPayload(body)

    expect(await verifyStripeWebhookSignature(`${body} `, valid, WEBHOOK_SECRET, { now: NOW })).toBe(false)
    expect(await verifyStripeWebhookSignature(body, valid, 'whsec_wrong', { now: NOW })).toBe(false)
    expect(await verifyStripeWebhookSignature(body, null, WEBHOOK_SECRET, { now: NOW })).toBe(false)
    expect(await verifyStripeWebhookSignature(body, `t=${NOW_UNIX},${valid}`, WEBHOOK_SECRET, { now: NOW })).toBe(false)

    const expired = await signPayload(body, WEBHOOK_SECRET, NOW_UNIX - STRIPE_WEBHOOK_TOLERANCE_SECONDS - 1)
    expect(await verifyStripeWebhookSignature(body, expired, WEBHOOK_SECRET, { now: NOW })).toBe(false)

    const future = await signPayload(body, WEBHOOK_SECRET, NOW_UNIX + STRIPE_WEBHOOK_TOLERANCE_SECONDS + 1)
    expect(await verifyStripeWebhookSignature(body, future, WEBHOOK_SECRET, { now: NOW })).toBe(false)

    const boundary = await signPayload(body, WEBHOOK_SECRET, NOW_UNIX - STRIPE_WEBHOOK_TOLERANCE_SECONDS)
    expect(await verifyStripeWebhookSignature(body, boundary, WEBHOOK_SECRET, { now: NOW })).toBe(true)
  })
})

describe('createProCheckoutSession & createBillingPortalSession', () => {
  it('grants a 14-day card-upfront trial on first subscription and stamps metadata', async () => {
    const result = await createProCheckoutSession(
      env,
      { email: 'member-1@example.com', interval: 'month', origin: ORIGIN, userId: 'member-1' },
      { fetch: mockFetch(), now: NOW },
    )

    expect(result).toEqual({
      sessionId: 'cs_test_123',
      trialApplied: true,
      url: 'https://checkout.stripe.com/c/pay/cs_test_123',
    })
    expect(stripeCalls).toHaveLength(1)
    const call = stripeCalls[0]!
    expect(call.url).toBe('https://api.stripe.com/v1/checkout/sessions')
    expect(call.authorization).toBe(`Bearer ${STRIPE_SECRET}`)
    expect(call.contentType).toBe('application/x-www-form-urlencoded')
    expect(call.params.get('mode')).toBe('subscription')
    expect(call.params.get('line_items[0][price]')).toBe(PRICE_MONTHLY)
    expect(call.params.get('customer_email')).toBe('member-1@example.com')
    expect(call.params.get('customer')).toBeNull()
    expect(call.params.get('payment_method_collection')).toBe('always')
    expect(call.params.get('subscription_data[trial_period_days]')).toBe(String(PRO_TRIAL_DAYS))
    expect(call.params.get('metadata[user_id]')).toBe('member-1')
    expect(call.params.get('metadata[plan]')).toBe('pro')
    expect(call.params.get('metadata[interval]')).toBe('month')
    expect(call.params.get('subscription_data[metadata][user_id]')).toBe('member-1')
    expect(call.params.get('subscription_data[metadata][plan]')).toBe('pro')
    expect(call.params.get('subscription_data[metadata][interval]')).toBe('month')
    expect(call.params.get('metadata[trial]')).toBe('1')
  })

  it('omits trial_period_days and reuses stripe_customer_id for a returning canceled subscriber', async () => {
    store.sqlite.prepare(
      `INSERT INTO member_subscriptions
        (user_id, stripe_customer_id, stripe_subscription_id, plan, interval, status, trial_used, current_period_end, created_at, updated_at)
       VALUES ('member-1', 'cus_returning', 'sub_old', 'pro', 'month', 'canceled', 1, '2026-12-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
    ).run()

    const result = await createProCheckoutSession(
      env,
      { email: 'member-1@example.com', interval: 'year', origin: ORIGIN, userId: 'member-1' },
      { fetch: mockFetch(), now: NOW },
    )

    expect(result.trialApplied).toBe(false)
    const call = stripeCalls[0]!
    expect(call.params.get('line_items[0][price]')).toBe(PRICE_YEARLY)
    expect(call.params.get('customer')).toBe('cus_returning')
    expect(call.params.get('customer_email')).toBeNull()
    expect(call.params.get('payment_method_collection')).toBe('if_required')
    expect(call.params.get('subscription_data[trial_period_days]')).toBeNull()
    expect(call.params.get('metadata[trial]')).toBeNull()
    expect(call.params.get('metadata[interval]')).toBe('year')
  })

  it('refuses checkout when the member already has an active or trialing subscription', async () => {
    store.sqlite.prepare(
      `INSERT INTO member_subscriptions
        (user_id, stripe_customer_id, stripe_subscription_id, plan, interval, status, trial_used, current_period_end, created_at, updated_at)
       VALUES ('member-1', 'cus_live', 'sub_live', 'pro', 'month', 'active', 1, '2027-01-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`,
    ).run()

    await expect(createProCheckoutSession(
      env,
      { email: 'member-1@example.com', interval: 'month', origin: ORIGIN, userId: 'member-1' },
      { fetch: mockFetch(), now: NOW },
    )).rejects.toMatchObject({ name: 'BillingAlreadySubscribed', status: 409 })
    expect(stripeCalls).toHaveLength(0)
  })

  it('creates a billing portal session for a stored customer and rejects members without one', async () => {
    await expect(createBillingPortalSession(
      env,
      { origin: ORIGIN, userId: 'member-1' },
      { fetch: mockFetch() },
    )).rejects.toMatchObject({ name: 'BillingNoCustomer', status: 404 })

    store.sqlite.prepare(
      `INSERT INTO member_subscriptions
        (user_id, stripe_customer_id, stripe_subscription_id, plan, interval, status, trial_used, current_period_end, created_at, updated_at)
       VALUES ('member-1', 'cus_portal_1', 'sub_portal_1', 'pro', 'month', 'active', 1, '2027-01-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`,
    ).run()

    const portal = await createBillingPortalSession(
      env,
      { origin: ORIGIN, userId: 'member-1' },
      { fetch: mockFetch() },
    )
    expect(portal).toEqual({
      sessionId: 'bps_test_123',
      url: 'https://billing.stripe.com/p/session/bps_test_123',
    })
    expect(stripeCalls[0]?.url).toBe('https://api.stripe.com/v1/billing_portal/sessions')
    expect(stripeCalls[0]?.params.get('customer')).toBe('cus_portal_1')
    expect(stripeCalls[0]?.params.get('return_url')).toBe(`${ORIGIN}/pricing`)
  })
})

describe('handleStripeWebhookEvent lifecycle & stale-event protection', () => {
  async function deliver(payload: { data: { object: JsonObject }; type: string }, now = NOW) {
    const rawBody = JSON.stringify(payload)
    const signature = await signPayload(rawBody, WEBHOOK_SECRET, Math.floor(now.getTime() / 1000))
    return handleStripeWebhookEvent(env, rawBody, signature, { now })
  }

  it('tracks full subscription lifecycle: checkout -> trialing -> active -> payment_failed -> active -> deleted -> re-subscribe', async () => {
    const trialEndUnix = Math.floor(new Date('2027-01-07T12:00:00.000Z').getTime() / 1000)
    const paidEndUnix = Math.floor(new Date('2027-02-07T12:00:00.000Z').getTime() / 1000)

    // 1. Checkout completes with 14d trial
    expect(await deliver({
      data: {
        object: {
          client_reference_id: 'member-1',
          customer: 'cus_1',
          metadata: { interval: 'month', plan: 'pro', trial: '1', user_id: 'member-1' },
          mode: 'subscription',
          payment_status: 'no_payment_required',
          subscription: 'sub_1',
        },
      },
      type: 'checkout.session.completed',
    })).toEqual({ applied: true, eventType: 'checkout.session.completed' })

    expect(await readMemberEntitlement(env, { email: 'member-1@example.com', userId: 'member-1' })).toEqual({
      canTrade: true,
      interval: 'month',
      maxAccounts: PRO_MAX_ACCOUNTS,
      multiBroker: true,
      status: 'trialing',
      tier: 'pro',
      trialEligible: false,
    })

    // 2. Subscription created fills current_period_end
    expect(await deliver({
      data: {
        object: {
          customer: 'cus_1',
          id: 'sub_1',
          items: { data: [{ current_period_end: trialEndUnix, price: { id: PRICE_MONTHLY, recurring: { interval: 'month' } } }] },
          metadata: { interval: 'month', plan: 'pro', user_id: 'member-1' },
          status: 'trialing',
          trial_end: trialEndUnix,
        },
      },
      type: 'customer.subscription.created',
    })).toEqual({ applied: true, eventType: 'customer.subscription.created' })

    expect(await readMemberEntitlement(env, { email: 'member-1@example.com', userId: 'member-1' })).toEqual({
      canTrade: true,
      currentPeriodEnd: '2027-01-07T12:00:00.000Z',
      interval: 'month',
      maxAccounts: PRO_MAX_ACCOUNTS,
      multiBroker: true,
      status: 'trialing',
      tier: 'pro',
      trialEligible: false,
    })

    // 3. Trial converts to active paid subscription
    expect(await deliver({
      data: {
        object: {
          current_period_end: paidEndUnix,
          customer: 'cus_1',
          id: 'sub_1',
          metadata: { interval: 'month', plan: 'pro', user_id: 'member-1' },
          status: 'active',
        },
      },
      type: 'customer.subscription.updated',
    })).toEqual({ applied: true, eventType: 'customer.subscription.updated' })

    expect(await readMemberEntitlement(env, { email: 'member-1@example.com', userId: 'member-1' })).toMatchObject({
      canTrade: true,
      currentPeriodEnd: '2027-02-07T12:00:00.000Z',
      multiBroker: true,
      status: 'active',
      tier: 'pro',
      trialEligible: false,
    })

    // 4. Invoice payment fails -> past_due -> fails closed to Free read-only
    expect(await deliver({
      data: {
        object: {
          customer: 'cus_1',
          parent: { subscription_details: { subscription: 'sub_1' } },
        },
      },
      type: 'invoice.payment_failed',
    })).toEqual({ applied: true, eventType: 'invoice.payment_failed' })

    expect(await readMemberEntitlement(env, { email: 'member-1@example.com', userId: 'member-1' })).toEqual({
      canTrade: false,
      currentPeriodEnd: '2027-02-07T12:00:00.000Z',
      interval: 'month',
      maxAccounts: FREE_MAX_ACCOUNTS,
      multiBroker: false,
      status: 'past_due',
      tier: 'free',
      trialEligible: false,
    })

    // 5. Subscription deleted -> canceled, trial_used remains 1
    expect(await deliver({
      data: {
        object: {
          current_period_end: paidEndUnix,
          customer: 'cus_1',
          id: 'sub_1',
          status: 'canceled',
        },
      },
      type: 'customer.subscription.deleted',
    })).toEqual({ applied: true, eventType: 'customer.subscription.deleted' })

    expect(await readMemberEntitlement(env, { email: 'member-1@example.com', userId: 'member-1' })).toEqual({
      canTrade: false,
      currentPeriodEnd: '2027-02-07T12:00:00.000Z',
      interval: 'month',
      maxAccounts: FREE_MAX_ACCOUNTS,
      multiBroker: false,
      status: 'canceled',
      tier: 'free',
      trialEligible: false,
    })

    // 6. Returning member starts a new yearly subscription (sub_2)
    const yearlyEndUnix = Math.floor(new Date('2028-02-07T12:00:00.000Z').getTime() / 1000)
    expect(await deliver({
      data: {
        object: {
          current_period_end: yearlyEndUnix,
          customer: 'cus_1',
          id: 'sub_2',
          items: { data: [{ price: { id: PRICE_YEARLY, recurring: { interval: 'year' } } }] },
          metadata: { interval: 'year', plan: 'pro', user_id: 'member-1' },
          status: 'active',
        },
      },
      type: 'customer.subscription.created',
    })).toEqual({ applied: true, eventType: 'customer.subscription.created' })

    expect(await readMemberEntitlement(env, { email: 'member-1@example.com', userId: 'member-1' })).toEqual({
      canTrade: true,
      currentPeriodEnd: '2028-02-07T12:00:00.000Z',
      interval: 'year',
      maxAccounts: PRO_MAX_ACCOUNTS,
      multiBroker: true,
      status: 'active',
      tier: 'pro',
      trialEligible: false,
    })
  })

  it('protects a newer active subscription from stale deletion, update, checkout, and payment_failed events', async () => {
    const newerEndUnix = Math.floor(new Date('2028-01-01T00:00:00.000Z').getTime() / 1000)
    const olderEndUnix = Math.floor(new Date('2027-01-01T00:00:00.000Z').getTime() / 1000)

    store.sqlite.prepare(
      `INSERT INTO member_subscriptions
        (user_id, stripe_customer_id, stripe_subscription_id, plan, interval, status, trial_used, current_period_end, created_at, updated_at)
       VALUES ('member-1', 'cus_1', 'sub_new', 'pro', 'year', 'active', 1, '2028-01-01T00:00:00.000Z', '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`,
    ).run()

    // Stale deletion for an old subscription id
    expect(await deliver({
      data: {
        object: {
          current_period_end: olderEndUnix,
          customer: 'cus_1',
          id: 'sub_old',
          metadata: { user_id: 'member-1' },
          status: 'canceled',
        },
      },
      type: 'customer.subscription.deleted',
    })).toEqual({ applied: false, eventType: 'customer.subscription.deleted', reason: 'stale_subscription_event' })

    // Stale invoice failure for an old subscription id
    expect(await deliver({
      data: {
        object: {
          customer: 'cus_1',
          subscription: 'sub_old',
        },
      },
      type: 'invoice.payment_failed',
    })).toEqual({ applied: false, eventType: 'invoice.payment_failed', reason: 'stale_subscription_event' })

    // Stale checkout completion for an old subscription id
    expect(await deliver({
      data: {
        object: {
          client_reference_id: 'member-1',
          customer: 'cus_1',
          metadata: { interval: 'month', plan: 'pro', trial: '1', user_id: 'member-1' },
          mode: 'subscription',
          payment_status: 'no_payment_required',
          subscription: 'sub_old',
        },
      },
      type: 'checkout.session.completed',
    })).toEqual({ applied: false, eventType: 'checkout.session.completed', reason: 'stale_subscription_event' })

    // Delayed older-period update for the same subscription id
    expect(await deliver({
      data: {
        object: {
          current_period_end: olderEndUnix,
          customer: 'cus_1',
          id: 'sub_new',
          status: 'trialing',
        },
      },
      type: 'customer.subscription.updated',
    })).toEqual({ applied: false, eventType: 'customer.subscription.updated', reason: 'stale_subscription_event' })

    // Delayed checkout.session.completed for the SAME active sub must not downgrade it to trialing
    expect(await deliver({
      data: {
        object: {
          client_reference_id: 'member-1',
          customer: 'cus_1',
          metadata: { interval: 'year', plan: 'pro', trial: '1', user_id: 'member-1' },
          mode: 'subscription',
          payment_status: 'no_payment_required',
          subscription: 'sub_new',
        },
      },
      type: 'checkout.session.completed',
    })).toEqual({ applied: true, eventType: 'checkout.session.completed' })

    expect(await readMemberEntitlement(env, { email: 'member-1@example.com', userId: 'member-1' })).toEqual({
      canTrade: true,
      currentPeriodEnd: new Date(newerEndUnix * 1000).toISOString(),
      interval: 'year',
      maxAccounts: PRO_MAX_ACCOUNTS,
      multiBroker: true,
      status: 'active',
      tier: 'pro',
      trialEligible: false,
    })

    // Terminal canceled subscription cannot be resurrected by a delayed update for the same sub id
    await deliver({
      data: { object: { customer: 'cus_1', id: 'sub_new', status: 'canceled' } },
      type: 'customer.subscription.deleted',
    })
    expect(await deliver({
      data: { object: { current_period_end: newerEndUnix, customer: 'cus_1', id: 'sub_new', status: 'active' } },
      type: 'customer.subscription.updated',
    })).toEqual({ applied: false, eventType: 'customer.subscription.updated', reason: 'stale_subscription_event' })

    expect((await readMemberEntitlement(env, { email: 'member-1@example.com', userId: 'member-1' })).tier).toBe('free')
  })

  it('rejects bad webhook signatures with 400 and never leaks secrets to logs', async () => {
    const rawBody = JSON.stringify({ data: { object: {} }, type: 'customer.subscription.updated' })
    await expect(
      handleStripeWebhookEvent(env, rawBody, 't=123,v1=bad', { now: NOW }),
    ).rejects.toBeInstanceOf(StripeBillingError)

    const response = await handleStripeWebhookRequest(
      new Request(`${ORIGIN}/api/stripe/webhook`, {
        body: rawBody,
        headers: { 'Stripe-Signature': `t=${NOW_UNIX},v1=${'a'.repeat(64)}` },
        method: 'POST',
      }),
      env,
      { now: NOW },
    )
    expect(response.status).toBe(400)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    const serializedLogs = JSON.stringify(logged)
    expect(serializedLogs).not.toContain(WEBHOOK_SECRET)
    expect(serializedLogs).not.toContain(STRIPE_SECRET)
    expect(serializedLogs).not.toContain('member-1')
  })

  it('prefers live price item interval over stale checkout metadata on portal plan switches', async () => {
    const yearlyEndUnix = Math.floor(new Date('2028-01-24T00:00:00.000Z').getTime() / 1000)
    store.sqlite.prepare(
      `INSERT INTO member_subscriptions
        (user_id, stripe_customer_id, stripe_subscription_id, plan, interval, status, trial_used, current_period_end, created_at, updated_at)
       VALUES ('member-1', 'cus_switch', 'sub_switch', 'pro', 'month', 'active', 1, '2027-01-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`,
    ).run()

    expect(await deliver({
      data: {
        object: {
          current_period_end: yearlyEndUnix,
          customer: 'cus_switch',
          id: 'sub_switch',
          items: { data: [{ price: { id: PRICE_YEARLY, recurring: { interval: 'year' } } }] },
          metadata: { interval: 'month', plan: 'pro', user_id: 'member-1' },
          status: 'active',
        },
      },
      type: 'customer.subscription.updated',
    })).toEqual({ applied: true, eventType: 'customer.subscription.updated' })

    expect(await readMemberEntitlement(env, { email: 'member-1@example.com', userId: 'member-1' })).toMatchObject({
      currentPeriodEnd: '2028-01-24T00:00:00.000Z',
      interval: 'year',
      status: 'active',
      tier: 'pro',
    })

    // Switching back yearly -> monthly legitimately shortens current_period_end
    const monthlyEndUnix = Math.floor(new Date('2027-01-24T00:00:00.000Z').getTime() / 1000)
    expect(await deliver({
      data: {
        object: {
          current_period_end: monthlyEndUnix,
          customer: 'cus_switch',
          id: 'sub_switch',
          items: { data: [{ price: { id: PRICE_MONTHLY, recurring: { interval: 'month' } } }] },
          metadata: { interval: 'year', plan: 'pro', user_id: 'member-1' },
          status: 'active',
        },
      },
      type: 'customer.subscription.updated',
    })).toEqual({ applied: true, eventType: 'customer.subscription.updated' })

    expect(await readMemberEntitlement(env, { email: 'member-1@example.com', userId: 'member-1' })).toMatchObject({
      currentPeriodEnd: '2027-01-24T00:00:00.000Z',
      interval: 'month',
      status: 'active',
      tier: 'pro',
    })

    // Active subscription never regresses back to trialing even with equal or missing period end
    expect(await deliver({
      data: {
        object: {
          current_period_end: monthlyEndUnix,
          customer: 'cus_switch',
          id: 'sub_switch',
          status: 'trialing',
        },
      },
      type: 'customer.subscription.updated',
    })).toEqual({ applied: false, eventType: 'customer.subscription.updated', reason: 'stale_subscription_event' })

    expect(await readMemberEntitlement(env, { email: 'member-1@example.com', userId: 'member-1' })).toMatchObject({
      status: 'active',
      tier: 'pro',
    })
  })

  it('keeps one-time trial eligibility intact across incomplete attempts and initial payment failures', async () => {
    expect(await deliver({
      data: {
        object: {
          customer: 'cus_incomplete',
          id: 'sub_incomplete',
          metadata: { interval: 'month', plan: 'pro', user_id: 'member-2' },
          status: 'incomplete',
        },
      },
      type: 'customer.subscription.created',
    })).toEqual({ applied: true, eventType: 'customer.subscription.created' })

    // Initial invoice failure on an incomplete attempt must not flip to past_due or burn trial_used
    expect(await deliver({
      data: {
        object: {
          customer: 'cus_incomplete',
          subscription: 'sub_incomplete',
        },
      },
      type: 'invoice.payment_failed',
    })).toEqual({ applied: false, eventType: 'invoice.payment_failed', reason: 'incomplete_subscription' })

    expect(await readMemberEntitlement(env, { email: 'member-2@example.com', userId: 'member-2' })).toEqual({
      canTrade: false,
      interval: 'month',
      maxAccounts: FREE_MAX_ACCOUNTS,
      multiBroker: false,
      status: 'incomplete',
      tier: 'free',
      trialEligible: true,
    })

    const retryCheckout = await createProCheckoutSession(
      env,
      { email: 'member-2@example.com', interval: 'month', origin: ORIGIN, userId: 'member-2' },
      { fetch: mockFetch(), now: NOW },
    )
    expect(retryCheckout.trialApplied).toBe(true)
    expect(stripeCalls[0]?.params.get('subscription_data[trial_period_days]')).toBe(String(PRO_TRIAL_DAYS))
    expect(stripeCalls[0]?.params.get('customer')).toBe('cus_incomplete')
  })

  it('gracefully ignores unhandled events, non-subscription checkouts, and deleted members', async () => {
    expect(await deliver({
      data: { object: { id: 'cus_any' } },
      type: 'customer.created',
    })).toEqual({ applied: false, eventType: 'customer.created', reason: 'unhandled_event' })

    expect(await deliver({
      data: { object: { customer: 'cus_any', mode: 'payment', subscription: null } },
      type: 'checkout.session.completed',
    })).toEqual({ applied: false, eventType: 'checkout.session.completed', reason: 'non_subscription_checkout' })

    expect(await deliver({
      data: {
        object: {
          customer: 'cus_deleted_user',
          id: 'sub_deleted_user',
          metadata: { user_id: 'deleted-member' },
          status: 'active',
        },
      },
      type: 'customer.subscription.created',
    })).toEqual({ applied: false, eventType: 'customer.subscription.created', reason: 'member_not_found' })
  })
})

describe('readMemberEntitlement & owner override', () => {
  it('grants Free read-only entitlement to a new member with no Stripe row', async () => {
    expect(await readMemberEntitlement(env, { email: 'member-2@example.com', userId: 'member-2' })).toEqual({
      canTrade: false,
      maxAccounts: FREE_MAX_ACCOUNTS,
      multiBroker: false,
      status: 'none',
      tier: 'free',
      trialEligible: true,
    })
  })

  it('always grants Pro entitlement to OWNER_EMAIL and configured env.OWNER_EMAIL regardless of Stripe row', async () => {
    expect(await readMemberEntitlement(env, { email: OWNER_EMAIL.toUpperCase(), userId: 'owner-1' })).toEqual({
      canTrade: true,
      maxAccounts: PRO_MAX_ACCOUNTS,
      multiBroker: true,
      status: 'owner',
      tier: 'pro',
      trialEligible: false,
    })

    // Even when DB is absent, owner still receives Pro while non-owner fails closed.
    const envWithoutDb: BillingRouteEnv = { OWNER_EMAIL: 'alt-owner@example.com' }
    expect(await readMemberEntitlement(envWithoutDb, { email: 'alt-owner@example.com', userId: 'any-id' })).toEqual({
      canTrade: true,
      maxAccounts: PRO_MAX_ACCOUNTS,
      multiBroker: true,
      status: 'owner',
      tier: 'pro',
      trialEligible: false,
    })
    await expect(
      readMemberEntitlement(envWithoutDb, { email: 'member-1@example.com', userId: 'member-1' }),
    ).rejects.toMatchObject({ name: 'BillingDatabaseMissing' })
  })
})

describe('HTTP billing route adapters', () => {
  it('enforces auth and same-origin on checkout and portal, and serves status with no-store', async () => {
    // Unauthenticated requests are rejected with 401
    expect((await handleBillingStatusRequest(
      new Request(`${ORIGIN}/api/billing/status`),
      env,
      { readIdentity: async () => null },
    )).status).toBe(401)

    // Cross-origin POST checkout is rejected with 403
    expect((await handleBillingCheckoutRequest(
      new Request(`${ORIGIN}/api/billing/checkout`, {
        body: JSON.stringify({ interval: 'month' }),
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        method: 'POST',
      }),
      env,
      { fetch: mockFetch(), readIdentity: signedInAs('member-1') },
    )).status).toBe(403)

    // Invalid interval or unexpected extra keys fail closed with 400
    expect((await handleBillingCheckoutRequest(
      new Request(`${ORIGIN}/api/billing/checkout`, {
        body: JSON.stringify({ interval: 'weekly' }),
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
        method: 'POST',
      }),
      env,
      { fetch: mockFetch(), readIdentity: signedInAs('member-1') },
    )).status).toBe(400)

    expect((await handleBillingCheckoutRequest(
      new Request(`${ORIGIN}/api/billing/checkout`, {
        body: JSON.stringify({ interval: 'month', unexpected: true }),
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
        method: 'POST',
      }),
      env,
      { fetch: mockFetch(), readIdentity: signedInAs('member-1') },
    )).status).toBe(400)

    // Valid authenticated same-origin checkout returns { url }
    const checkoutResponse = await handleBillingCheckoutRequest(
      new Request(`${ORIGIN}/api/billing/checkout`, {
        body: JSON.stringify({ interval: 'year' }),
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
        method: 'POST',
      }),
      env,
      { fetch: mockFetch(), readIdentity: signedInAs('member-1') },
    )
    expect(checkoutResponse.status).toBe(200)
    expect(checkoutResponse.headers.get('Cache-Control')).toBe('no-store')
    await expect(checkoutResponse.json()).resolves.toEqual({
      url: 'https://checkout.stripe.com/c/pay/cs_test_123',
    })

    // Status route returns JSON-safe entitlement
    const statusResponse = await handleBillingStatusRequest(
      new Request(`${ORIGIN}/api/billing/status`),
      env,
      { readIdentity: signedInAs('member-1') },
    )
    expect(statusResponse.status).toBe(200)
    expect(statusResponse.headers.get('Cache-Control')).toBe('no-store')
    await expect(statusResponse.json()).resolves.toEqual({
      canTrade: false,
      maxAccounts: 1,
      multiBroker: false,
      status: 'none',
      tier: 'free',
      trialEligible: true,
    })

    // Portal returns 404 before customer exists, then 200 { url } once recorded
    expect((await handleBillingPortalRequest(
      new Request(`${ORIGIN}/api/billing/portal`, {
        headers: { Origin: ORIGIN },
        method: 'POST',
      }),
      env,
      { fetch: mockFetch(), readIdentity: signedInAs('member-1') },
    )).status).toBe(404)

    store.sqlite.prepare(
      `INSERT INTO member_subscriptions
        (user_id, stripe_customer_id, stripe_subscription_id, plan, interval, status, trial_used, current_period_end, created_at, updated_at)
       VALUES ('member-1', 'cus_http', 'sub_http', 'pro', 'year', 'active', 1, '2027-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`,
    ).run()

    const portalResponse = await handleBillingPortalRequest(
      new Request(`${ORIGIN}/api/billing/portal`, {
        headers: { Origin: ORIGIN },
        method: 'POST',
      }),
      env,
      { fetch: mockFetch(), readIdentity: signedInAs('member-1') },
    )
    expect(portalResponse.status).toBe(200)
    expect(portalResponse.headers.get('Cache-Control')).toBe('no-store')
    await expect(portalResponse.json()).resolves.toEqual({
      url: 'https://billing.stripe.com/p/session/bps_test_123',
    })

    // Webhook succeeds without any session cookie when signature is valid
    const webhookBody = JSON.stringify({
      data: { object: { customer: 'cus_http', id: 'sub_http', status: 'canceled' } },
      type: 'customer.subscription.deleted',
    })
    const webhookResponse = await handleStripeWebhookRequest(
      new Request(`${ORIGIN}/api/stripe/webhook`, {
        body: webhookBody,
        headers: { 'Stripe-Signature': await signPayload(webhookBody) },
        method: 'POST',
      }),
      env,
      { now: NOW },
    )
    expect(webhookResponse.status).toBe(200)
    await expect(webhookResponse.json()).resolves.toEqual({ received: true })

    // Oversized unauthenticated webhook payload is rejected with 413 before HMAC verification
    const oversized = await handleStripeWebhookRequest(
      new Request(`${ORIGIN}/api/stripe/webhook`, {
        body: 'x'.repeat(MAX_STRIPE_WEBHOOK_BYTES + 1),
        headers: { 'Stripe-Signature': `t=${NOW_UNIX},v1=${'a'.repeat(64)}` },
        method: 'POST',
      }),
      env,
      { now: NOW },
    )
    expect(oversized.status).toBe(413)
    expect(oversized.headers.get('Cache-Control')).toBe('no-store')
  })

  it('fails closed with 503 on missing Stripe bindings and hides upstream Stripe error bodies', async () => {
    const unconfiguredEnv: BillingRouteEnv = { AUTH_BASE_URL: ORIGIN, DB: store.database }
    const missingSecretCheckout = await handleBillingCheckoutRequest(
      new Request(`${ORIGIN}/api/billing/checkout`, {
        body: JSON.stringify({ interval: 'month' }),
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
        method: 'POST',
      }),
      unconfiguredEnv,
      { fetch: mockFetch(), readIdentity: signedInAs('member-1') },
    )
    expect(missingSecretCheckout.status).toBe(503)

    const missingWebhookSecret = await handleStripeWebhookRequest(
      new Request(`${ORIGIN}/api/stripe/webhook`, {
        body: '{}',
        headers: { 'Stripe-Signature': `t=${NOW_UNIX},v1=${'a'.repeat(64)}` },
        method: 'POST',
      }),
      unconfiguredEnv,
      { now: NOW },
    )
    expect(missingWebhookSecret.status).toBe(503)

    stripeHandler = () => new Response(JSON.stringify({ error: { message: 'SENSITIVE_STRIPE_BODY_DO_NOT_LEAK' } }), { status: 500 })
    const failedUpstream = await handleBillingCheckoutRequest(
      new Request(`${ORIGIN}/api/billing/checkout`, {
        body: JSON.stringify({ interval: 'month' }),
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
        method: 'POST',
      }),
      env,
      { fetch: mockFetch(), readIdentity: signedInAs('member-1') },
    )
    expect(failedUpstream.status).toBe(502)
    expect(await failedUpstream.text()).not.toContain('SENSITIVE_STRIPE_BODY_DO_NOT_LEAK')
    expect(JSON.stringify(logged)).not.toContain('SENSITIVE_STRIPE_BODY_DO_NOT_LEAK')
  })
})
