import { z } from 'zod'

import { errorName, toError } from '../domain/failure'
import { isOwnerEmail, type AuthenticatedIdentity } from './auth-constants'
import { readBoundedText } from './bounded-response'
import { type AppEnv } from './env'
import { authenticateRequest, jsonNoStore } from './http'
import { ConfigurationError, readBoundSecret } from './secrets'

/*
 * Self-contained Stripe billing and entitlement module for SpicyTrade Pro ($10/mo or $99/yr,
 * 14-day card-upfront free trial on a member's first subscription only).
 *
 * Zero third-party Stripe SDK: outbound calls use stdlib `fetch` with form-encoded bodies, and
 * incoming webhooks are authenticated with WebCrypto HMAC-SHA256 in constant time with a 5-minute
 * replay tolerance. Missing secrets or database bindings fail closed, and no credential, signature,
 * user id, customer id, or provider response body is written to logs.
 */

/** SpicyTrade Pro introductory trial length, granted once on a member's first subscription. */
export const PRO_TRIAL_DAYS = 14

/** Free tier allows connecting one brokerage account in read-only MCP mode. */
export const FREE_MAX_ACCOUNTS = 1

/**
 * Pro imposes no product cap on connected brokerage accounts. Using `Number.MAX_SAFE_INTEGER`
 * rather than `Infinity` keeps `maxAccounts` a strict finite `number` that round-trips cleanly
 * through JSON (where `Infinity` would silently coerce to `null`).
 */
export const PRO_MAX_ACCOUNTS = Number.MAX_SAFE_INTEGER

/** Stripe's documented webhook signature replay window (5 minutes). */
export const STRIPE_WEBHOOK_TOLERANCE_SECONDS = 300

/**
 * Maximum accepted Stripe webhook payload size (256 KiB). Stripe subscription and invoice
 * webhook events are a few kilobytes; bounding the unauthenticated read protects Worker memory
 * before signature verification runs.
 */
export const MAX_STRIPE_WEBHOOK_BYTES = 256 * 1024

const STRIPE_API_BASE = 'https://api.stripe.com/v1'
const CHECKOUT_SUCCESS_PATH = '/pricing?checkout=success'
const CHECKOUT_CANCEL_PATH = '/pricing?checkout=canceled'
const PORTAL_RETURN_PATH = '/pricing'

const BillingIntervalSchema = z.enum(['month', 'year'])
export type BillingInterval = z.infer<typeof BillingIntervalSchema>

export type BillingPlan = 'free' | 'pro'

const StripeSubscriptionStatusSchema = z.enum([
  'incomplete',
  'incomplete_expired',
  'trialing',
  'active',
  'past_due',
  'canceled',
  'unpaid',
  'paused',
])
type StripeSubscriptionStatus = z.infer<typeof StripeSubscriptionStatusSchema>

const StoredSubscriptionStatusSchema = z.enum([
  'none',
  'incomplete',
  'incomplete_expired',
  'trialing',
  'active',
  'past_due',
  'canceled',
  'unpaid',
  'paused',
])
export type SubscriptionStatus = z.infer<typeof StoredSubscriptionStatusSchema>
export type EntitlementStatus = SubscriptionStatus | 'owner'

export interface StripeBillingEnv {
  DB?: D1Database
  OWNER_EMAIL?: string
  STRIPE_PRO_MONTHLY_PRICE_ID?: string
  STRIPE_PRO_YEARLY_PRICE_ID?: string
  STRIPE_SECRET_KEY?: string
  STRIPE_WEBHOOK_SECRET?: string
}

export type BillingRouteEnv = AppEnv & StripeBillingEnv

export type MemberEntitlement = {
  canTrade: boolean
  currentPeriodEnd?: string
  interval?: BillingInterval
  maxAccounts: number
  multiBroker: boolean
  status: EntitlementStatus
  tier: BillingPlan
  trialEligible: boolean
}

export type CheckoutSessionResult = {
  sessionId: string
  trialApplied: boolean
  url: string
}

export type BillingPortalSessionResult = {
  sessionId: string
  url: string
}

export type StripeWebhookResult = {
  applied: boolean
  eventType: string
  reason?: string
}

export type StripeBillingRuntimeOptions = {
  fetch?: typeof fetch
  now?: Date
}

type IdentityReader = (request: Request, env: AppEnv) => Promise<AuthenticatedIdentity | null>

export type BillingRouteOptions = StripeBillingRuntimeOptions & {
  readIdentity?: IdentityReader
}

/**
 * Domain refusal for Stripe billing flows. `name` carries a repository vocabulary error code for
 * structured logs, `message` is safe for callers (never provider bodies or identifiers), and
 * `status` maps directly to the HTTP response status.
 */
export class StripeBillingError extends Error {
  readonly status: number

  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = code
    this.status = status
  }
}

type SubscriptionRow = {
  created_at: string
  current_period_end: string | null
  interval: BillingInterval | null
  plan: BillingPlan
  status: SubscriptionStatus
  stripe_customer_id: string | null
  stripe_subscription_id: string | null
  trial_used: number
  updated_at: string
  user_id: string
}

const SubscriptionRowSchema = z.object({
  created_at: z.string().min(1),
  current_period_end: z.string().min(1).nullable(),
  interval: BillingIntervalSchema.nullable(),
  plan: z.enum(['free', 'pro']),
  status: StoredSubscriptionStatusSchema,
  stripe_customer_id: z.string().min(1).nullable(),
  stripe_subscription_id: z.string().min(1).nullable(),
  trial_used: z.number().int().min(0).max(1),
  updated_at: z.string().min(1),
  user_id: z.string().min(1),
})

const StripeHttpsUrlSchema = z.string().refine((value) => {
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
})

const StripeSessionResponseSchema = z.object({
  id: z.string().trim().min(1),
  url: StripeHttpsUrlSchema,
})

const StripeIdOrExpandedSchema = z.union([
  z.string().trim().min(1),
  z.object({ id: z.string().trim().min(1) }).transform((value) => value.id),
])

const StripeMetadataSchema = z.object({
  interval: z.string().optional(),
  plan: z.string().optional(),
  trial: z.string().optional(),
  user_id: z.string().optional(),
}).nullable().optional()

const StripeEventEnvelopeSchema = z.object({
  created: z.number().int().nonnegative().optional(),
  data: z.object({
    object: z.looseObject({}),
  }),
  id: z.string().min(1).optional(),
  type: z.string().min(1),
})

const CheckoutSessionObjectSchema = z.object({
  client_reference_id: z.string().trim().min(1).nullable().optional(),
  customer: StripeIdOrExpandedSchema.nullable().optional(),
  metadata: StripeMetadataSchema,
  mode: z.string().nullable().optional(),
  payment_status: z.string().nullable().optional(),
  subscription: StripeIdOrExpandedSchema.nullable().optional(),
})

const SubscriptionItemSchema = z.object({
  current_period_end: z.number().int().positive().nullable().optional(),
  plan: z.object({ interval: z.string().nullable().optional() }).nullable().optional(),
  price: z.object({
    id: z.string().nullable().optional(),
    recurring: z.object({ interval: z.string().nullable().optional() }).nullable().optional(),
  }).nullable().optional(),
})

const StripeSubscriptionObjectSchema = z.object({
  current_period_end: z.number().int().positive().nullable().optional(),
  customer: StripeIdOrExpandedSchema.nullable().optional(),
  id: z.string().trim().min(1),
  items: z.object({
    data: z.array(SubscriptionItemSchema).optional(),
  }).nullable().optional(),
  metadata: StripeMetadataSchema,
  status: StripeSubscriptionStatusSchema,
  trial_end: z.number().int().positive().nullable().optional(),
})

const StripeInvoiceLineSchema = z.object({
  subscription: StripeIdOrExpandedSchema.nullable().optional(),
})

const StripeInvoiceObjectSchema = z.object({
  customer: StripeIdOrExpandedSchema.nullable().optional(),
  lines: z.object({
    data: z.array(StripeInvoiceLineSchema).optional(),
  }).nullable().optional(),
  parent: z.object({
    subscription_details: z.object({
      metadata: StripeMetadataSchema,
      subscription: StripeIdOrExpandedSchema.nullable().optional(),
    }).nullable().optional(),
  }).nullable().optional(),
  subscription: StripeIdOrExpandedSchema.nullable().optional(),
  subscription_details: z.object({
    metadata: StripeMetadataSchema,
  }).nullable().optional(),
})

const CheckoutRequestSchema = z.strictObject({
  interval: BillingIntervalSchema.default('month'),
})

const utf8Encoder = new TextEncoder()

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
}

function constantTimeHexEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false
  let difference = 0
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index)
  }
  return difference === 0
}

async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    utf8Encoder.encode(secret),
    { hash: 'SHA-256', name: 'HMAC' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign('HMAC', key, utf8Encoder.encode(payload))
  return bytesToHex(new Uint8Array(signature))
}

const TIMESTAMP_PATTERN = /^\d+$/
const SHA256_HEX_PATTERN = /^[0-9a-fA-F]{64}$/

/**
 * Verifies a Stripe `Stripe-Signature` header using WebCrypto HMAC-SHA256 in constant time.
 *
 * Supports multiple `v1=` signatures for zero-downtime webhook secret rotation, ignores unrelated
 * scheme versions (`v0=`), requires exactly one integer `t=` timestamp, and rejects payloads
 * outside the 5-minute replay tolerance window (in either direction).
 */
export async function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  webhookSecret: string,
  options?: { now?: Date; toleranceSeconds?: number },
): Promise<boolean> {
  const secret = webhookSecret.trim()
  if (!secret || !signatureHeader) return false

  let timestampRaw: string | undefined
  const v1Signatures: string[] = []
  for (const part of signatureHeader.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const separator = trimmed.indexOf('=')
    if (separator <= 0) return false
    const key = trimmed.slice(0, separator).trim()
    const value = trimmed.slice(separator + 1).trim()
    if (key === 't') {
      // Reject duplicate timestamps rather than picking one arbitrarily.
      if (timestampRaw !== undefined || !TIMESTAMP_PATTERN.test(value)) return false
      timestampRaw = value
    } else if (key === 'v1') {
      if (SHA256_HEX_PATTERN.test(value)) v1Signatures.push(value.toLowerCase())
    }
  }

  if (timestampRaw === undefined || v1Signatures.length === 0) return false
  const timestampSeconds = Number(timestampRaw)
  if (!Number.isSafeInteger(timestampSeconds) || timestampSeconds <= 0) return false

  const nowSeconds = Math.floor((options?.now ?? new Date()).getTime() / 1000)
  const toleranceSeconds = options?.toleranceSeconds ?? STRIPE_WEBHOOK_TOLERANCE_SECONDS
  if (!Number.isFinite(toleranceSeconds) || toleranceSeconds < 0) return false
  if (Math.abs(nowSeconds - timestampSeconds) > toleranceSeconds) return false

  const expectedHex = await hmacSha256Hex(secret, `${timestampRaw}.${rawBody}`)
  let matched = false
  for (const candidate of v1Signatures) {
    if (constantTimeHexEqual(candidate, expectedHex)) matched = true
  }
  return matched
}

function isProSubscriptionStatus(status: SubscriptionStatus): boolean {
  return status === 'trialing' || status === 'active'
}

/**
 * Whether a subscription standing means the member has started a trial or paid subscription.
 * Incomplete attempts that never confirmed payment do not consume the one-time trial.
 */
function consumesTrial(status: StripeSubscriptionStatus): boolean {
  return status !== 'incomplete' && status !== 'incomplete_expired'
}

function isTrialEligible(row: SubscriptionRow | null): boolean {
  if (!row) return true
  if (row.trial_used !== 0) return false
  return row.status === 'none' || row.status === 'incomplete' || row.status === 'incomplete_expired'
}

function isBillingOwnerEmail(email: string | undefined, env: StripeBillingEnv): boolean {
  if (!email) return false
  const normalized = email.trim().toLowerCase()
  if (!normalized) return false
  if (isOwnerEmail(normalized)) return true
  const configuredOwner = env.OWNER_EMAIL?.trim().toLowerCase()
  return Boolean(configuredOwner && normalized === configuredOwner)
}

function requireDatabase(env: StripeBillingEnv): D1Database {
  if (!env.DB) throw new ConfigurationError('BillingDatabaseMissing', 'DB')
  return env.DB
}

function validateOrigin(origin: string): string {
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    throw new StripeBillingError('BillingOriginInvalid', 'Invalid billing return origin.', 400)
  }
  const isLocalDev = parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
  if ((parsed.protocol !== 'https:' && !isLocalDev) || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new StripeBillingError('BillingOriginInvalid', 'Invalid billing return origin.', 400)
  }
  return parsed.origin
}

function requireNonEmpty(value: string, code: string, message: string): string {
  const trimmed = value.trim()
  if (!trimmed) throw new StripeBillingError(code, message, 400)
  return trimmed
}

function parseSubscriptionRow(row: SubscriptionRow | null): SubscriptionRow | null {
  if (!row) return null
  const parsed = SubscriptionRowSchema.safeParse(row)
  if (!parsed.success) throw new StripeBillingError('BillingRecordCorrupt', 'Stored billing standing is invalid.', 500)
  return parsed.data
}

const SUBSCRIPTION_COLUMNS = `
  user_id, stripe_customer_id, stripe_subscription_id, plan, interval, status,
  trial_used, current_period_end, created_at, updated_at
`

async function readSubscriptionByUserId(database: D1Database, userId: string): Promise<SubscriptionRow | null> {
  const row = await database.prepare(
    `SELECT ${SUBSCRIPTION_COLUMNS} FROM member_subscriptions WHERE user_id = ?`,
  ).bind(userId).first<SubscriptionRow>()
  return parseSubscriptionRow(row)
}

async function readSubscriptionByStripeSubscriptionId(
  database: D1Database,
  stripeSubscriptionId: string,
): Promise<SubscriptionRow | null> {
  const row = await database.prepare(
    `SELECT ${SUBSCRIPTION_COLUMNS} FROM member_subscriptions WHERE stripe_subscription_id = ?`,
  ).bind(stripeSubscriptionId).first<SubscriptionRow>()
  return parseSubscriptionRow(row)
}

async function readSubscriptionByStripeCustomerId(
  database: D1Database,
  stripeCustomerId: string,
): Promise<SubscriptionRow | null> {
  const row = await database.prepare(
    `SELECT ${SUBSCRIPTION_COLUMNS} FROM member_subscriptions WHERE stripe_customer_id = ?`,
  ).bind(stripeCustomerId).first<SubscriptionRow>()
  return parseSubscriptionRow(row)
}

async function findExistingSubscription(
  database: D1Database,
  lookup: { customerId: string | null; subscriptionId: string | null; userId: string | null },
): Promise<SubscriptionRow | null> {
  if (lookup.subscriptionId) {
    const bySub = await readSubscriptionByStripeSubscriptionId(database, lookup.subscriptionId)
    if (bySub) return bySub
  }
  if (lookup.userId) {
    const byUser = await readSubscriptionByUserId(database, lookup.userId)
    if (byUser) return byUser
  }
  if (lookup.customerId) {
    const byCustomer = await readSubscriptionByStripeCustomerId(database, lookup.customerId)
    if (byCustomer) return byCustomer
  }
  return null
}

async function memberExists(database: D1Database, userId: string): Promise<boolean> {
  const row = await database.prepare('SELECT id FROM "user" WHERE id = ?').bind(userId).first<{ id: string }>()
  return Boolean(row?.id)
}

async function upsertSubscriptionRow(database: D1Database, row: SubscriptionRow): Promise<void> {
  await database.prepare(
    `INSERT INTO member_subscriptions (
       user_id, stripe_customer_id, stripe_subscription_id, plan, interval, status,
       trial_used, current_period_end, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       stripe_customer_id = excluded.stripe_customer_id,
       stripe_subscription_id = excluded.stripe_subscription_id,
       plan = excluded.plan,
       interval = excluded.interval,
       status = excluded.status,
       trial_used = CASE
         WHEN member_subscriptions.trial_used = 1 OR excluded.trial_used = 1 THEN 1
         ELSE 0
       END,
       current_period_end = excluded.current_period_end,
       updated_at = excluded.updated_at`,
  ).bind(
    row.user_id,
    row.stripe_customer_id,
    row.stripe_subscription_id,
    row.plan,
    row.interval,
    row.status,
    row.trial_used,
    row.current_period_end,
    row.created_at,
    row.updated_at,
  ).run()
}

async function postStripeSession(
  secretKey: string,
  path: string,
  params: ReadonlyArray<readonly [string, string]>,
  fetchImpl: typeof fetch,
): Promise<{ id: string; url: string }> {
  const body = new URLSearchParams()
  for (const [key, value] of params) body.append(key, value)
  let response: Response
  try {
    response = await fetchImpl(`${STRIPE_API_BASE}/${path}`, {
      body: body.toString(),
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      method: 'POST',
    })
  } catch {
    throw new StripeBillingError('StripeRequestFailed', 'Billing provider is unreachable right now.', 502)
  }
  if (!response.ok) {
    // Discard provider body: never forward or log raw Stripe error payloads.
    throw new StripeBillingError('StripeRequestFailed', 'Billing provider refused the request.', 502)
  }
  const parsed = StripeSessionResponseSchema.safeParse(await response.json().catch(() => null))
  if (!parsed.success) {
    throw new StripeBillingError('StripeResponseInvalid', 'Billing provider returned an invalid session.', 502)
  }
  return parsed.data
}

function priceIdForInterval(env: StripeBillingEnv, interval: BillingInterval): string {
  return interval === 'year'
    ? readBoundSecret(env.STRIPE_PRO_YEARLY_PRICE_ID, 'STRIPE_PRO_YEARLY_PRICE_ID')
    : readBoundSecret(env.STRIPE_PRO_MONTHLY_PRICE_ID, 'STRIPE_PRO_MONTHLY_PRICE_ID')
}

/**
 * Starts a Stripe Checkout Session for SpicyTrade Pro (`month` or `year`).
 *
 * Grants a 14-day card-upfront trial ONLY when the member has no prior subscription (`trial_used`
 * is 0 and no prior `stripe_subscription_id` exists). Refuses duplicate checkout while the member
 * already holds an active or trialing Pro subscription.
 */
export async function createProCheckoutSession(
  env: StripeBillingEnv,
  input: {
    email: string
    interval: BillingInterval
    origin: string
    userId: string
  },
  options?: StripeBillingRuntimeOptions,
): Promise<CheckoutSessionResult> {
  const database = requireDatabase(env)
  const secretKey = readBoundSecret(env.STRIPE_SECRET_KEY, 'STRIPE_SECRET_KEY')
  const interval = BillingIntervalSchema.parse(input.interval)
  const priceId = priceIdForInterval(env, interval)
  const userId = requireNonEmpty(input.userId, 'BillingUserInvalid', 'Member id is required.')
  const email = requireNonEmpty(input.email, 'BillingEmailInvalid', 'Member email is required.')
  const origin = validateOrigin(input.origin)

  const existing = await readSubscriptionByUserId(database, userId)
  if (existing && isProSubscriptionStatus(existing.status)) {
    throw new StripeBillingError(
      'BillingAlreadySubscribed',
      'You already have an active SpicyTrade Pro subscription. Use the billing portal to manage it.',
      409,
    )
  }

  const grantTrial = isTrialEligible(existing)
  const params: Array<[string, string]> = [
    ['mode', 'subscription'],
    ['line_items[0][price]', priceId],
    ['line_items[0][quantity]', '1'],
    ['client_reference_id', userId],
    ['success_url', `${origin}${CHECKOUT_SUCCESS_PATH}`],
    ['cancel_url', `${origin}${CHECKOUT_CANCEL_PATH}`],
    ['allow_promotion_codes', 'true'],
    ['payment_method_collection', grantTrial ? 'always' : 'if_required'],
    ['metadata[user_id]', userId],
    ['metadata[plan]', 'pro'],
    ['metadata[interval]', interval],
    ['subscription_data[metadata][user_id]', userId],
    ['subscription_data[metadata][plan]', 'pro'],
    ['subscription_data[metadata][interval]', interval],
  ]

  if (existing?.stripe_customer_id) {
    params.push(['customer', existing.stripe_customer_id])
  } else {
    params.push(['customer_email', email])
  }

  if (grantTrial) {
    params.push(['subscription_data[trial_period_days]', String(PRO_TRIAL_DAYS)])
    params.push(['metadata[trial]', '1'])
    params.push(['subscription_data[metadata][trial]', '1'])
  }

  const session = await postStripeSession(secretKey, 'checkout/sessions', params, options?.fetch ?? fetch)
  return { sessionId: session.id, trialApplied: grantTrial, url: session.url }
}

/**
 * Opens a Stripe Billing Portal session for a member who already has a Stripe customer record.
 */
export async function createBillingPortalSession(
  env: StripeBillingEnv,
  input: {
    origin: string
    userId: string
  },
  options?: StripeBillingRuntimeOptions,
): Promise<BillingPortalSessionResult> {
  const database = requireDatabase(env)
  const secretKey = readBoundSecret(env.STRIPE_SECRET_KEY, 'STRIPE_SECRET_KEY')
  const userId = requireNonEmpty(input.userId, 'BillingUserInvalid', 'Member id is required.')
  const origin = validateOrigin(input.origin)

  const existing = await readSubscriptionByUserId(database, userId)
  if (!existing?.stripe_customer_id) {
    throw new StripeBillingError(
      'BillingNoCustomer',
      'No billing account exists for this member yet.',
      404,
    )
  }

  const session = await postStripeSession(
    secretKey,
    'billing_portal/sessions',
    [
      ['customer', existing.stripe_customer_id],
      ['return_url', `${origin}${PORTAL_RETURN_PATH}`],
    ],
    options?.fetch ?? fetch,
  )
  return { sessionId: session.id, url: session.url }
}

function unixSecondsToIso(unixSeconds: number | null | undefined): string | null {
  if (unixSeconds === null || unixSeconds === undefined || !Number.isFinite(unixSeconds) || unixSeconds <= 0) {
    return null
  }
  return new Date(unixSeconds * 1000).toISOString()
}

function parseBillingInterval(value: string | null | undefined): BillingInterval | null {
  if (!value) return null
  const parsed = BillingIntervalSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

function resolveIntervalFromSubscription(
  env: StripeBillingEnv,
  subscription: z.infer<typeof StripeSubscriptionObjectSchema>,
  fallback: BillingInterval | null,
): BillingInterval | null {
  // Prefer the live subscription item over metadata: switching monthly <-> yearly inside Stripe
  // Billing Portal updates the price item without rewriting the original checkout metadata.
  const firstItem = subscription.items?.data?.[0]
  const fromPrice = parseBillingInterval(firstItem?.price?.recurring?.interval)
  if (fromPrice) return fromPrice
  const fromPlan = parseBillingInterval(firstItem?.plan?.interval)
  if (fromPlan) return fromPlan
  const priceId = firstItem?.price?.id?.trim()
  if (priceId) {
    if (env.STRIPE_PRO_YEARLY_PRICE_ID && priceId === env.STRIPE_PRO_YEARLY_PRICE_ID.trim()) return 'year'
    if (env.STRIPE_PRO_MONTHLY_PRICE_ID && priceId === env.STRIPE_PRO_MONTHLY_PRICE_ID.trim()) return 'month'
  }
  const fromMetadata = parseBillingInterval(subscription.metadata?.interval)
  if (fromMetadata) return fromMetadata
  return fallback
}

function resolvePeriodEndFromSubscription(
  subscription: z.infer<typeof StripeSubscriptionObjectSchema>,
  fallback: string | null,
): string | null {
  const topLevel = unixSecondsToIso(subscription.current_period_end)
  if (topLevel) return topLevel
  const itemPeriodEnd = unixSecondsToIso(subscription.items?.data?.[0]?.current_period_end)
  if (itemPeriodEnd) return itemPeriodEnd
  const trialEnd = unixSecondsToIso(subscription.trial_end)
  if (trialEnd) return trialEnd
  return fallback
}

/**
 * Verifies a Stripe webhook signature and reconciles subscription state in D1.
 *
 * Handled events:
 * - `checkout.session.completed`
 * - `customer.subscription.created`
 * - `customer.subscription.updated`
 * - `customer.subscription.deleted`
 * - `invoice.payment_failed`
 *
 * Out-of-order and stale webhooks never overwrite a newer active/trialing subscription or
 * resurrect a canceled subscription, and `trial_used` becomes 1 permanently once any trial or
 * active subscription starts.
 */
export async function handleStripeWebhookEvent(
  env: StripeBillingEnv,
  rawBody: string,
  signatureHeader: string | null | undefined,
  options?: { now?: Date },
): Promise<StripeWebhookResult> {
  const database = requireDatabase(env)
  const webhookSecret = readBoundSecret(env.STRIPE_WEBHOOK_SECRET, 'STRIPE_WEBHOOK_SECRET')
  const now = options?.now ?? new Date()

  const verified = await verifyStripeWebhookSignature(rawBody, signatureHeader, webhookSecret, { now })
  if (!verified) {
    throw new StripeBillingError('StripeWebhookSignatureInvalid', 'Invalid Stripe webhook signature.', 400)
  }

  let decodedJson: z.infer<typeof StripeEventEnvelopeSchema>
  try {
    const rawParsed = StripeEventEnvelopeSchema.safeParse(JSON.parse(rawBody))
    if (!rawParsed.success) {
      throw new StripeBillingError('StripeWebhookPayloadInvalid', 'Invalid Stripe webhook payload.', 400)
    }
    decodedJson = rawParsed.data
  } catch (cause) {
    if (cause instanceof StripeBillingError) throw cause
    throw new StripeBillingError('StripeWebhookPayloadInvalid', 'Invalid Stripe webhook payload.', 400)
  }

  const nowIso = now.toISOString()
  const eventType = decodedJson.type

  if (eventType === 'checkout.session.completed') {
    const parsedSession = CheckoutSessionObjectSchema.safeParse(decodedJson.data.object)
    if (!parsedSession.success) {
      throw new StripeBillingError('StripeWebhookPayloadInvalid', 'Invalid checkout session payload.', 400)
    }
    const session = parsedSession.data
    if (session.mode && session.mode !== 'subscription') {
      return { applied: false, eventType, reason: 'non_subscription_checkout' }
    }
    const subscriptionId = session.subscription ?? null
    if (!subscriptionId) {
      return { applied: false, eventType, reason: 'missing_subscription' }
    }
    const customerId = session.customer ?? null
    const metadataUserId = session.metadata?.user_id?.trim() || session.client_reference_id?.trim() || null

    const existing = await findExistingSubscription(database, {
      customerId,
      subscriptionId,
      userId: metadataUserId,
    })
    const userId = existing?.user_id ?? metadataUserId
    if (!userId) return { applied: false, eventType, reason: 'member_not_found' }
    if (!existing && !await memberExists(database, userId)) {
      return { applied: false, eventType, reason: 'member_not_found' }
    }

    // Protect a newer active subscription from a delayed checkout webhook for an older one.
    if (
      existing
      && existing.stripe_subscription_id
      && existing.stripe_subscription_id !== subscriptionId
      && isProSubscriptionStatus(existing.status)
    ) {
      return { applied: false, eventType, reason: 'stale_subscription_event' }
    }

    const checkoutStatus: StripeSubscriptionStatus = session.payment_status === 'unpaid'
      ? 'incomplete'
      : session.metadata?.trial === '1'
        ? 'trialing'
        : 'active'

    const sameSub = existing?.stripe_subscription_id === subscriptionId
    // Never resurrect a terminal canceled subscription from a delayed checkout event.
    if (sameSub && (existing.status === 'canceled' || existing.status === 'incomplete_expired')) {
      return { applied: false, eventType, reason: 'stale_subscription_event' }
    }

    // If `customer.subscription.*` already arrived for this subscription with a live standing,
    // keep its authoritative status and period end rather than clobbering it.
    const preserveExistingStanding = sameSub
      && existing.status !== 'none'
      && existing.status !== 'incomplete'

    const nextStatus: SubscriptionStatus = preserveExistingStanding ? existing.status : checkoutStatus
    const nextInterval = parseBillingInterval(session.metadata?.interval) ?? (sameSub ? existing.interval : null)
    const nextTrialUsed = existing?.trial_used === 1 || consumesTrial(checkoutStatus) ? 1 : 0

    await upsertSubscriptionRow(database, {
      created_at: existing?.created_at ?? nowIso,
      current_period_end: sameSub ? existing.current_period_end : null,
      interval: nextInterval,
      plan: 'pro',
      status: nextStatus,
      stripe_customer_id: customerId ?? existing?.stripe_customer_id ?? null,
      stripe_subscription_id: subscriptionId,
      trial_used: nextTrialUsed,
      updated_at: nowIso,
      user_id: userId,
    })
    return { applied: true, eventType }
  }

  if (
    eventType === 'customer.subscription.created'
    || eventType === 'customer.subscription.updated'
    || eventType === 'customer.subscription.deleted'
  ) {
    const parsedSub = StripeSubscriptionObjectSchema.safeParse(decodedJson.data.object)
    if (!parsedSub.success) {
      throw new StripeBillingError('StripeWebhookPayloadInvalid', 'Invalid subscription payload.', 400)
    }
    const subscription = parsedSub.data
    const subscriptionId = subscription.id
    const customerId = subscription.customer ?? null
    const metadataUserId = subscription.metadata?.user_id?.trim() || null
    const effectiveStatus: StripeSubscriptionStatus = eventType === 'customer.subscription.deleted'
      ? 'canceled'
      : subscription.status

    const existing = await findExistingSubscription(database, {
      customerId,
      subscriptionId,
      userId: metadataUserId,
    })
    const userId = existing?.user_id ?? metadataUserId
    if (!userId) return { applied: false, eventType, reason: 'member_not_found' }
    if (!existing && !await memberExists(database, userId)) {
      return { applied: false, eventType, reason: 'member_not_found' }
    }

    const sameSub = existing?.stripe_subscription_id === subscriptionId
    const incomingPeriodEnd = resolvePeriodEndFromSubscription(
      subscription,
      sameSub ? existing.current_period_end : null,
    )

    if (existing && existing.stripe_subscription_id && !sameSub) {
      // Never let a webhook for a different subscription overwrite a newer active/trialing one.
      if (isProSubscriptionStatus(existing.status)) {
        return { applied: false, eventType, reason: 'stale_subscription_event' }
      }
      // Do not overwrite an already-ended newer subscription with a non-active event from an older sub.
      if (!isProSubscriptionStatus(effectiveStatus)) {
        return { applied: false, eventType, reason: 'stale_subscription_event' }
      }
    }

    const nextInterval = resolveIntervalFromSubscription(
      env,
      subscription,
      sameSub ? existing.interval : null,
    )

    if (sameSub) {
      // In Stripe, a canceled subscription id is terminal and never reactivates.
      if (existing.status === 'canceled' && effectiveStatus !== 'canceled') {
        return { applied: false, eventType, reason: 'stale_subscription_event' }
      }
      // A paid active subscription never reverts back to trialing.
      if (existing.status === 'active' && effectiveStatus === 'trialing') {
        return { applied: false, eventType, reason: 'stale_subscription_event' }
      }
      // Reject a delayed active/trialing event carrying an older billing period unless the member
      // legitimately switched from yearly to monthly (which shortens `current_period_end`).
      const isYearToMonthSwitch = existing.interval === 'year' && nextInterval === 'month'
      if (
        !isYearToMonthSwitch
        && isProSubscriptionStatus(existing.status)
        && isProSubscriptionStatus(effectiveStatus)
        && incomingPeriodEnd
        && existing.current_period_end
        && incomingPeriodEnd < existing.current_period_end
      ) {
        return { applied: false, eventType, reason: 'stale_subscription_event' }
      }
    }

    const nextTrialUsed = existing?.trial_used === 1 || consumesTrial(effectiveStatus) ? 1 : 0

    await upsertSubscriptionRow(database, {
      created_at: existing?.created_at ?? nowIso,
      current_period_end: incomingPeriodEnd,
      interval: nextInterval,
      plan: 'pro',
      status: effectiveStatus,
      stripe_customer_id: customerId ?? existing?.stripe_customer_id ?? null,
      stripe_subscription_id: subscriptionId,
      trial_used: nextTrialUsed,
      updated_at: nowIso,
      user_id: userId,
    })
    return { applied: true, eventType }
  }

  if (eventType === 'invoice.payment_failed') {
    const parsedInvoice = StripeInvoiceObjectSchema.safeParse(decodedJson.data.object)
    if (!parsedInvoice.success) {
      throw new StripeBillingError('StripeWebhookPayloadInvalid', 'Invalid invoice payload.', 400)
    }
    const invoice = parsedInvoice.data
    const subscriptionId = invoice.subscription
      ?? invoice.parent?.subscription_details?.subscription
      ?? invoice.lines?.data?.[0]?.subscription
      ?? null
    if (!subscriptionId) {
      return { applied: false, eventType, reason: 'non_subscription_invoice' }
    }
    const customerId = invoice.customer ?? null
    const metadataUserId = invoice.parent?.subscription_details?.metadata?.user_id?.trim()
      ?? invoice.subscription_details?.metadata?.user_id?.trim()
      ?? null

    const existing = await findExistingSubscription(database, {
      customerId,
      subscriptionId,
      userId: metadataUserId,
    })
    if (!existing) return { applied: false, eventType, reason: 'member_not_found' }

    // Only downgrade the matching subscription (never let an older sub's failed invoice downgrade a newer sub).
    if (existing.stripe_subscription_id && existing.stripe_subscription_id !== subscriptionId) {
      return { applied: false, eventType, reason: 'stale_subscription_event' }
    }
    // Only downgrade live/past_due subscriptions; an initial failed payment on an `incomplete`
    // attempt must not transition it to `past_due` or consume the member's one-time trial.
    if (existing.status === 'incomplete') {
      return { applied: false, eventType, reason: 'incomplete_subscription' }
    }
    if (
      existing.status !== 'trialing'
      && existing.status !== 'active'
      && existing.status !== 'past_due'
    ) {
      return { applied: false, eventType, reason: 'stale_subscription_event' }
    }

    await upsertSubscriptionRow(database, {
      created_at: existing.created_at,
      current_period_end: existing.current_period_end,
      interval: existing.interval,
      plan: existing.plan,
      status: 'past_due',
      stripe_customer_id: customerId ?? existing.stripe_customer_id,
      stripe_subscription_id: subscriptionId,
      trial_used: 1,
      updated_at: nowIso,
      user_id: existing.user_id,
    })
    return { applied: true, eventType }
  }

  return { applied: false, eventType, reason: 'unhandled_event' }
}

/**
 * Computes a member's effective SpicyTrade entitlement.
 *
 * Owner email (`isOwnerEmail` or configured `OWNER_EMAIL`) always receives full Pro access
 * regardless of Stripe state. All other members receive Pro only while their stored Stripe
 * subscription standing is `trialing` or `active`; every other standing (including `past_due`
 * and `canceled`) resolves to Free (`canTrade: false`, `multiBroker: false`, `maxAccounts: 1`).
 */
export async function readMemberEntitlement(
  env: StripeBillingEnv,
  input: {
    email: string
    userId: string
  },
): Promise<MemberEntitlement> {
  const owner = isBillingOwnerEmail(input.email, env)
  const row = env.DB ? await readSubscriptionByUserId(env.DB, input.userId) : null
  if (!owner && !env.DB) throw new ConfigurationError('BillingDatabaseMissing', 'DB')

  if (owner) {
    const hasActiveSub = Boolean(row && isProSubscriptionStatus(row.status))
    const entitlement: MemberEntitlement = {
      canTrade: true,
      maxAccounts: PRO_MAX_ACCOUNTS,
      multiBroker: true,
      status: hasActiveSub && row ? row.status : 'owner',
      tier: 'pro',
      trialEligible: false,
    }
    if (hasActiveSub && row?.interval) entitlement.interval = row.interval
    if (hasActiveSub && row?.current_period_end) entitlement.currentPeriodEnd = row.current_period_end
    return entitlement
  }

  const pro = Boolean(row && isProSubscriptionStatus(row.status))
  const entitlement: MemberEntitlement = {
    canTrade: pro,
    maxAccounts: pro ? PRO_MAX_ACCOUNTS : FREE_MAX_ACCOUNTS,
    multiBroker: pro,
    status: row ? row.status : 'none',
    tier: pro ? 'pro' : 'free',
    trialEligible: isTrialEligible(row),
  }
  if (row?.interval) entitlement.interval = row.interval
  if (row?.current_period_end) entitlement.currentPeriodEnd = row.current_period_end
  return entitlement
}

/** Thin HTTP adapter for `POST /api/stripe/webhook` (strict Stripe signature auth, no cookie). */
export async function handleStripeWebhookRequest(
  request: Request,
  env: StripeBillingEnv,
  options?: { now?: Date },
): Promise<Response> {
  let rawBody: string
  try {
    rawBody = await readBoundedText(request, MAX_STRIPE_WEBHOOK_BYTES, 'StripeWebhook')
  } catch (cause) {
    if (toError(cause)?.message === 'StripeWebhook:response-too-large') {
      console.error('StripeWebhookRejected', 'StripeWebhookPayloadTooLarge')
      return jsonNoStore({ error: 'Stripe webhook payload exceeds size limit.' }, { status: 413 })
    }
    console.error('StripeWebhookFailed', errorName(toError(cause)))
    return jsonNoStore({ error: 'Billing webhook payload could not be read.' }, { status: 400 })
  }
  const signatureHeader = request.headers.get('Stripe-Signature')
  try {
    await handleStripeWebhookEvent(env, rawBody, signatureHeader, options)
    return jsonNoStore({ received: true })
  } catch (cause) {
    if (cause instanceof StripeBillingError) {
      console.error('StripeWebhookRejected', errorName(cause))
      return jsonNoStore({ error: cause.message }, { status: cause.status })
    }
    if (cause instanceof ConfigurationError) {
      console.error('StripeWebhookUnconfigured', errorName(cause))
      return jsonNoStore({ error: 'Billing webhooks are unavailable.' }, { status: 503 })
    }
    console.error('StripeWebhookFailed', errorName(toError(cause)))
    return jsonNoStore({ error: 'Billing webhook processing failed.' }, { status: 500 })
  }
}

/** Thin HTTP adapter for `POST /api/billing/checkout` (authenticated same-origin member). */
export async function handleBillingCheckoutRequest(
  request: Request,
  env: BillingRouteEnv,
  options?: BillingRouteOptions,
): Promise<Response> {
  const authenticated = await authenticateRequest(request, env, true, options?.readIdentity)
  if ('response' in authenticated) return authenticated.response
  const parsed = CheckoutRequestSchema.safeParse(await request.json().catch(() => null))
  if (!parsed.success) return jsonNoStore({ error: 'Invalid billing checkout request.' }, { status: 400 })
  try {
    const session = await createProCheckoutSession(
      env,
      {
        email: authenticated.identity.email,
        interval: parsed.data.interval,
        origin: new URL(request.url).origin,
        userId: authenticated.identity.id,
      },
      options,
    )
    return jsonNoStore({ url: session.url })
  } catch (cause) {
    if (cause instanceof StripeBillingError) {
      console.error('BillingCheckoutRefused', errorName(cause))
      return jsonNoStore({ error: cause.message }, { status: cause.status })
    }
    if (cause instanceof ConfigurationError) {
      console.error('BillingCheckoutUnconfigured', errorName(cause))
      return jsonNoStore({ error: 'Billing is temporarily unavailable.' }, { status: 503 })
    }
    console.error('BillingCheckoutFailed', errorName(toError(cause)))
    return jsonNoStore({ error: 'Billing is temporarily unavailable.' }, { status: 503 })
  }
}

/** Thin HTTP adapter for `POST /api/billing/portal` (authenticated same-origin member). */
export async function handleBillingPortalRequest(
  request: Request,
  env: BillingRouteEnv,
  options?: BillingRouteOptions,
): Promise<Response> {
  const authenticated = await authenticateRequest(request, env, true, options?.readIdentity)
  if ('response' in authenticated) return authenticated.response
  try {
    const session = await createBillingPortalSession(
      env,
      {
        origin: new URL(request.url).origin,
        userId: authenticated.identity.id,
      },
      options,
    )
    return jsonNoStore({ url: session.url })
  } catch (cause) {
    if (cause instanceof StripeBillingError) {
      console.error('BillingPortalRefused', errorName(cause))
      return jsonNoStore({ error: cause.message }, { status: cause.status })
    }
    if (cause instanceof ConfigurationError) {
      console.error('BillingPortalUnconfigured', errorName(cause))
      return jsonNoStore({ error: 'Billing is temporarily unavailable.' }, { status: 503 })
    }
    console.error('BillingPortalFailed', errorName(toError(cause)))
    return jsonNoStore({ error: 'Billing is temporarily unavailable.' }, { status: 503 })
  }
}

/** Thin HTTP adapter for `GET /api/billing/status` (authenticated member entitlement summary). */
export async function handleBillingStatusRequest(
  request: Request,
  env: BillingRouteEnv,
  options?: BillingRouteOptions,
): Promise<Response> {
  const authenticated = await authenticateRequest(request, env, false, options?.readIdentity)
  if ('response' in authenticated) return authenticated.response
  try {
    const entitlement = await readMemberEntitlement(env, {
      email: authenticated.identity.email,
      userId: authenticated.identity.id,
    })
    return jsonNoStore(entitlement)
  } catch (cause) {
    if (cause instanceof ConfigurationError) {
      console.error('BillingStatusUnconfigured', errorName(cause))
      return jsonNoStore({ error: 'Billing status is temporarily unavailable.' }, { status: 503 })
    }
    console.error('BillingStatusFailed', errorName(toError(cause)))
    return jsonNoStore({ error: 'Billing status is temporarily unavailable.' }, { status: 503 })
  }
}
