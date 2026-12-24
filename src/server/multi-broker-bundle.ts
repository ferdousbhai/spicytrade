import { z } from 'zod'

import { CallerVisibleError } from './caller-visible-error'
import { base64Url, sha256Base64Url } from './digest'
import { ConfigurationError } from './secrets'

/*
 * Stateless AEAD multi-broker refresh-token bundle (`st_mb.*`).
 *
 * SpicyTrade never persists a member's brokerage refresh tokens in D1, KV, or R2. Instead, an
 * OAuth 2.1 MCP connection carries all linked brokerage refresh tokens encrypted inside the MCP
 * client's own refresh token. The bundle is authenticated with AES-256-GCM using a key derived via
 * HKDF-SHA256 under a dedicated salt (`spicytrade:multi-broker-bundle:v1`), completely domain-
 * separated from the single-broker tastytrade bridge (`spicytrade:tastytrade-oauth:v1`), and
 * cryptographically bound through AEAD additional authenticated data (AAD) plus interior SHA-256
 * digests to `clientId` and optional `userId`.
 */

/** Prefix distinguishing sealed multi-broker bundles from single-broker `st_rt.*` tokens. */
export const MULTI_BROKER_BUNDLE_PREFIX = 'st_mb.'

/** Wire format version sealed inside `st_mb.*` payloads. */
export const MULTI_BROKER_BUNDLE_VERSION = 1

/**
 * Maximum distinct brokerages sealed in one bundle. Covers all planned retail brokerage adapters
 * (tastytrade, Alpaca, Schwab, Tradier, TradeStation, IBKR, plus headroom) while bounding the
 * sealed refresh token size for MCP clients that enforce OAuth token storage limits.
 */
export const MAX_BUNDLE_BROKERS = 8

/**
 * Maximum character length for a single brokerage refresh token. Accommodates opaque and JWT-style
 * OAuth refresh tokens from retail brokerages while keeping an 8-broker plaintext bundle under
 * ~36 KiB before encryption.
 */
export const MAX_REFRESH_TOKEN_LENGTH = 4_096

/** Maximum character length for an OAuth scope string stored alongside a grant. */
export const MAX_SCOPE_LENGTH = 512

/**
 * Maximum character length for `clientId` and optional `userId` binding values. DCR `client_id`
 * artifacts from `tastytrade-oauth-bridge.ts` are ~300 characters; 512 leaves ample margin while
 * bounding AAD input size.
 */
export const MAX_BINDING_ID_LENGTH = 512

/**
 * Maximum accepted length of a sealed `st_mb.*` token string before base64url decoding and
 * decryption. Derived from `MAX_BUNDLE_BROKERS` (8) × ~4.6 KiB worst-case grant JSON × 4/3
 * base64url expansion (~49 KiB), rounded up to a 64 KiB budget so oversized untrusted tokens fail
 * fast without allocating large buffers.
 */
export const MAX_SEALED_BUNDLE_LENGTH = 65_536

/** Minimum master secret length, matching `MIN_AUTH_SECRET_LENGTH` in `auth.ts`. */
export const MIN_BUNDLE_SECRET_LENGTH = 32

/** Lowercase ASCII brokerage slug (e.g. `tastytrade`, `alpaca`, `schwab`, `tradier`). */
export const BROKER_SLUG_REGEX = /^[a-z][a-z0-9_-]{0,31}$/

/** Dedicated HKDF salt isolating multi-broker bundles from other AEAD artifacts. */
const HKDF_SALT = 'spicytrade:multi-broker-bundle:v1'
const HKDF_INFO = 'multi-broker-bundle'

/** NIST SP 800-38D standard 96-bit AES-GCM IV and 128-bit authentication tag sizes. */
const AES_GCM_IV_BYTES = 12
const AES_GCM_TAG_BYTES = 16

function hasNoControlCharsAndNotBlank(value: string): boolean {
  return value.trim().length > 0 && !/[\r\n\0]/.test(value)
}

const PositiveSafeIntSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)

const BindingIdSchema = z
  .string()
  .min(1)
  .max(MAX_BINDING_ID_LENGTH)
  .refine(hasNoControlCharsAndNotBlank)

/** Strict fail-closed schema for one brokerage refresh-token grant inside a bundle. */
export const MultiBrokerGrantSchema = z.strictObject({
  broker: z.string().regex(BROKER_SLUG_REGEX),
  connectedAt: PositiveSafeIntSchema,
  expiresAt: PositiveSafeIntSchema.optional(),
  refreshToken: z
    .string()
    .min(1)
    .max(MAX_REFRESH_TOKEN_LENGTH)
    .refine(hasNoControlCharsAndNotBlank),
  scope: z
    .string()
    .min(1)
    .max(MAX_SCOPE_LENGTH)
    .refine(hasNoControlCharsAndNotBlank)
    .optional(),
})

export type MultiBrokerGrant = z.infer<typeof MultiBrokerGrantSchema>

/** Strict fail-closed schema for an unsealed multi-broker bundle. */
export const MultiBrokerBundleSchema = z
  .strictObject({
    clientId: BindingIdSchema,
    grants: z.array(MultiBrokerGrantSchema).max(MAX_BUNDLE_BROKERS),
    issuedAt: PositiveSafeIntSchema,
    userId: BindingIdSchema.optional(),
    version: z.literal(MULTI_BROKER_BUNDLE_VERSION),
  })
  .refine(
    (bundle) => new Set(bundle.grants.map((grant) => grant.broker)).size === bundle.grants.length,
    { message: 'Duplicate broker grant in bundle.' },
  )

export type MultiBrokerBundle = z.infer<typeof MultiBrokerBundleSchema>

/** Cryptographic binding required to unseal a `st_mb.*` bundle. */
export type MultiBrokerBinding = {
  clientId: string
  userId?: string
}

export type CreateMultiBrokerBundleInput = {
  clientId: string
  grants?: readonly MultiBrokerGrant[]
  issuedAt: number
  userId?: string
}

/** Expired grant summary stripped of `refreshToken` so callers can surface targeted re-link UI. */
export type ExpiredBrokerGrant = {
  broker: string
  connectedAt: number
  expiresAt: number
  /** Safe caller-visible notice naming only the expired broker id (never a token). */
  relinkHint: string
}

/** Partition of a bundle's grants at an instant into active grants and expired re-link notices. */
export type PartitionedBrokerGrants = {
  /** Grants with no `expiresAt` or `expiresAt > nowMs`. */
  active: readonly MultiBrokerGrant[]
  /** Grants with `expiresAt <= nowMs`, with refresh tokens omitted. */
  expired: readonly ExpiredBrokerGrant[]
}

/**
 * Caller-visible error for malformed bundle inputs or bundle policy limits. Messages are always
 * written in this repository's static vocabulary and never echo tokens, user ids, or raw payloads.
 */
export class MultiBrokerBundleError extends CallerVisibleError {
  constructor(message: string) {
    super(message)
    this.name = 'MultiBrokerBundleError'
  }
}

const WireGrantSchema = z.strictObject({
  b: z.string().regex(BROKER_SLUG_REGEX),
  cat: PositiveSafeIntSchema,
  exp: PositiveSafeIntSchema.optional(),
  rt: z
    .string()
    .min(1)
    .max(MAX_REFRESH_TOKEN_LENGTH)
    .refine(hasNoControlCharsAndNotBlank),
  sc: z
    .string()
    .min(1)
    .max(MAX_SCOPE_LENGTH)
    .refine(hasNoControlCharsAndNotBlank)
    .optional(),
})

type WireGrant = z.infer<typeof WireGrantSchema>

const WireBundleSchema = z
  .strictObject({
    cid: z.string().min(1),
    g: z.array(WireGrantSchema).max(MAX_BUNDLE_BROKERS),
    iat: PositiveSafeIntSchema,
    uid: z.string().min(1).optional(),
    v: z.literal(MULTI_BROKER_BUNDLE_VERSION),
  })
  .refine(
    (payload) => new Set(payload.g.map((grant) => grant.b)).size === payload.g.length,
    { message: 'Duplicate wire broker grant.' },
  )

type WireBundle = z.infer<typeof WireBundleSchema>

function compareStrings(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function compareGrantsByBroker(a: MultiBrokerGrant, b: MultiBrokerGrant): number {
  return compareStrings(a.broker, b.broker)
}

function cloneGrant(grant: MultiBrokerGrant): MultiBrokerGrant {
  const copy: MultiBrokerGrant = {
    broker: grant.broker,
    connectedAt: grant.connectedAt,
    refreshToken: grant.refreshToken,
  }
  if (grant.expiresAt !== undefined) copy.expiresAt = grant.expiresAt
  if (grant.scope !== undefined) copy.scope = grant.scope
  return copy
}

function buildBundleCopy(
  source: MultiBrokerBundle,
  grants: MultiBrokerGrant[],
  issuedAt = source.issuedAt,
): MultiBrokerBundle {
  const copy: MultiBrokerBundle = {
    clientId: source.clientId,
    grants,
    issuedAt,
    version: MULTI_BROKER_BUNDLE_VERSION,
  }
  if (source.userId !== undefined) copy.userId = source.userId
  return copy
}

function validateBundle(bundle: MultiBrokerBundle): MultiBrokerBundle {
  if (bundle.grants.length > MAX_BUNDLE_BROKERS) {
    throw new MultiBrokerBundleError(
      `Cannot connect more than ${MAX_BUNDLE_BROKERS} brokerages in one bundle.`,
    )
  }
  const seen = new Set<string>()
  for (const grant of bundle.grants) {
    if (seen.has(grant.broker)) {
      throw new MultiBrokerBundleError('Multi-broker bundle contains duplicate brokerage grants.')
    }
    seen.add(grant.broker)
  }
  const parsed = MultiBrokerBundleSchema.safeParse(bundle)
  if (!parsed.success) {
    throw new MultiBrokerBundleError('Multi-broker bundle is invalid.')
  }
  return parsed.data
}

function toWireGrant(grant: MultiBrokerGrant): WireGrant {
  const wire: WireGrant = {
    b: grant.broker,
    cat: grant.connectedAt,
    rt: grant.refreshToken,
  }
  if (grant.expiresAt !== undefined) wire.exp = grant.expiresAt
  if (grant.scope !== undefined) wire.sc = grant.scope
  return wire
}

function fromWireGrant(wire: WireGrant): MultiBrokerGrant {
  const grant: MultiBrokerGrant = {
    broker: wire.b,
    connectedAt: wire.cat,
    refreshToken: wire.rt,
  }
  if (wire.exp !== undefined) grant.expiresAt = wire.exp
  if (wire.sc !== undefined) grant.scope = wire.sc
  return grant
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return undefined
  if (value.length % 4 === 1) return undefined
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4)
  try {
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch {
    return undefined
  }
}

async function deriveBundleKey(masterSecret: string): Promise<CryptoKey> {
  const encoder = new TextEncoder()
  const baseKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(masterSecret),
    'HKDF',
    false,
    ['deriveKey'],
  )
  return crypto.subtle.deriveKey(
    {
      hash: 'SHA-256',
      info: encoder.encode(HKDF_INFO),
      name: 'HKDF',
      salt: encoder.encode(HKDF_SALT),
    },
    baseKey,
    { length: 256, name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  )
}

/**
 * Unambiguous JSON-array AAD binding every sealed bundle to its domain salt, wire version,
 * `clientId`, and optional `userId` (encoded as `null` when absent so a client-only bundle can
 * never verify under a user-bound lookup or collide on separator characters).
 */
function encodeAdditionalData(binding: MultiBrokerBinding): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    JSON.stringify([HKDF_SALT, MULTI_BROKER_BUNDLE_VERSION, binding.clientId, binding.userId ?? null]),
  )
}

/** Creates and validates an immutable `MultiBrokerBundle` with grants sorted by broker id. */
export function createMultiBrokerBundle(input: CreateMultiBrokerBundleInput): MultiBrokerBundle {
  const grants = (input.grants ?? []).map(cloneGrant).sort(compareGrantsByBroker)
  const candidate: MultiBrokerBundle = {
    clientId: input.clientId,
    grants,
    issuedAt: input.issuedAt,
    version: MULTI_BROKER_BUNDLE_VERSION,
  }
  if (input.userId !== undefined) candidate.userId = input.userId
  return validateBundle(candidate)
}

/**
 * Seals a validated multi-broker bundle into a `st_mb.*` AES-256-GCM token bound to
 * `bundle.clientId` and optional `bundle.userId`. Each call draws a fresh 96-bit random IV.
 */
export async function sealMultiBrokerBundle(
  masterSecret: string,
  bundle: MultiBrokerBundle,
  issuedAt?: number,
): Promise<string> {
  if (masterSecret.length < MIN_BUNDLE_SECRET_LENGTH) {
    throw new ConfigurationError('AuthSecretTooShort')
  }
  const validatedInput = validateBundle(bundle)
  const sortedGrants = validatedInput.grants.map(cloneGrant).sort(compareGrantsByBroker)
  const validated = validateBundle(
    buildBundleCopy(validatedInput, sortedGrants, issuedAt ?? validatedInput.issuedAt),
  )

  const wirePayload: WireBundle = {
    cid: await sha256Base64Url(validated.clientId),
    g: validated.grants.map(toWireGrant),
    iat: validated.issuedAt,
    v: MULTI_BROKER_BUNDLE_VERSION,
  }
  if (validated.userId !== undefined) {
    wirePayload.uid = await sha256Base64Url(validated.userId)
  }

  const encoder = new TextEncoder()
  const key = await deriveBundleKey(masterSecret)
  const iv = crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES))
  const binding: MultiBrokerBinding = { clientId: validated.clientId }
  if (validated.userId !== undefined) binding.userId = validated.userId

  const encrypted = await crypto.subtle.encrypt(
    { additionalData: encodeAdditionalData(binding), iv, name: 'AES-GCM' },
    key,
    encoder.encode(JSON.stringify(wirePayload)),
  )
  const packed = new Uint8Array(iv.length + encrypted.byteLength)
  packed.set(iv, 0)
  packed.set(new Uint8Array(encrypted), iv.length)

  const sealed = `${MULTI_BROKER_BUNDLE_PREFIX}${base64Url(packed)}`
  if (sealed.length > MAX_SEALED_BUNDLE_LENGTH) {
    throw new MultiBrokerBundleError('Sealed multi-broker bundle exceeds size limit.')
  }
  return sealed
}

/**
 * Unseals a `st_mb.*` bundle and verifies both AEAD authentication and `clientId` / optional
 * `userId` binding. Fails closed by returning `undefined` on any prefix, size, secret, tamper,
 * binding, or schema mismatch without exposing why verification failed.
 */
export async function unsealMultiBrokerBundle(
  masterSecret: string,
  token: string,
  binding: MultiBrokerBinding,
): Promise<MultiBrokerBundle | undefined> {
  if (masterSecret.length < MIN_BUNDLE_SECRET_LENGTH) return undefined
  if (!BindingIdSchema.safeParse(binding.clientId).success) return undefined
  if (binding.userId !== undefined && !BindingIdSchema.safeParse(binding.userId).success) {
    return undefined
  }
  if (!token.startsWith(MULTI_BROKER_BUNDLE_PREFIX)) return undefined
  if (token.length > MAX_SEALED_BUNDLE_LENGTH) return undefined

  const packed = decodeBase64Url(token.slice(MULTI_BROKER_BUNDLE_PREFIX.length))
  if (!packed || packed.length <= AES_GCM_IV_BYTES + AES_GCM_TAG_BYTES) return undefined

  const iv = packed.subarray(0, AES_GCM_IV_BYTES)
  const ciphertext = packed.subarray(AES_GCM_IV_BYTES)

  try {
    const key = await deriveBundleKey(masterSecret)
    const decrypted = await crypto.subtle.decrypt(
      { additionalData: encodeAdditionalData(binding), iv, name: 'AES-GCM' },
      key,
      ciphertext,
    )
    const decodedText = new TextDecoder('utf-8', { fatal: true }).decode(decrypted)
    const parsedJson: unknown = JSON.parse(decodedText)
    const parsedWire = WireBundleSchema.safeParse(parsedJson)
    if (!parsedWire.success) return undefined

    const wire = parsedWire.data
    const expectedCid = await sha256Base64Url(binding.clientId)
    if (wire.cid !== expectedCid) return undefined
    const expectedUid = binding.userId !== undefined ? await sha256Base64Url(binding.userId) : undefined
    if (wire.uid !== expectedUid) return undefined

    const grants = wire.g.map(fromWireGrant).sort(compareGrantsByBroker)
    const candidate: MultiBrokerBundle = {
      clientId: binding.clientId,
      grants,
      issuedAt: wire.iat,
      version: wire.v,
    }
    if (binding.userId !== undefined) candidate.userId = binding.userId
    return MultiBrokerBundleSchema.safeParse(candidate).data
  } catch {
    return undefined
  }
}

/**
 * Purely inserts or replaces one brokerage grant in the bundle without mutating the original
 * bundle or any sibling grants. Refuses to exceed `MAX_BUNDLE_BROKERS` when adding a new broker.
 */
export function upsertBrokerGrant(
  bundle: MultiBrokerBundle,
  grant: MultiBrokerGrant,
): MultiBrokerBundle {
  const validBundle = validateBundle(bundle)
  const parsedGrant = MultiBrokerGrantSchema.safeParse(grant)
  if (!parsedGrant.success) {
    throw new MultiBrokerBundleError('Brokerage grant is invalid.')
  }
  const nextGrant = cloneGrant(parsedGrant.data)
  const remaining = validBundle.grants
    .filter((existing) => existing.broker !== nextGrant.broker)
    .map(cloneGrant)
  if (remaining.length >= MAX_BUNDLE_BROKERS) {
    throw new MultiBrokerBundleError(
      `Cannot connect more than ${MAX_BUNDLE_BROKERS} brokerages in one bundle.`,
    )
  }
  remaining.push(nextGrant)
  remaining.sort(compareGrantsByBroker)
  return buildBundleCopy(validBundle, remaining)
}

/**
 * Purely removes one brokerage grant by broker id without mutating the original bundle or sibling
 * grants. Removing a broker that is not connected returns an identical immutable copy.
 */
export function removeBrokerGrant(
  bundle: MultiBrokerBundle,
  broker: string,
): MultiBrokerBundle {
  const validBundle = validateBundle(bundle)
  const remaining = validBundle.grants
    .filter((existing) => existing.broker !== broker)
    .map(cloneGrant)
    .sort(compareGrantsByBroker)
  return buildBundleCopy(validBundle, remaining)
}

/** Returns the canonically sorted list of broker ids present in the bundle (never tokens). */
export function connectedBrokerIds(bundle: MultiBrokerBundle): readonly string[] {
  const validBundle = validateBundle(bundle)
  return validBundle.grants.map((grant) => grant.broker).sort(compareStrings)
}

/**
 * Separates usable grants from expired ones at `nowMs` (Unix epoch milliseconds). A grant with
 * `expiresAt <= nowMs` (such as Schwab's 7-day refresh window) is isolated into `expired` with a
 * targeted per-broker re-link hint and its refresh token stripped, while all other connected
 * brokers remain usable in `active`.
 */
export function partitionBrokerGrants(
  bundle: MultiBrokerBundle,
  nowMs: number,
): PartitionedBrokerGrants {
  const validBundle = validateBundle(bundle)
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new MultiBrokerBundleError('Evaluation timestamp is invalid.')
  }
  const active: MultiBrokerGrant[] = []
  const expired: ExpiredBrokerGrant[] = []
  const sorted = [...validBundle.grants].sort(compareGrantsByBroker)

  for (const grant of sorted) {
    if (grant.expiresAt !== undefined && grant.expiresAt <= nowMs) {
      expired.push({
        broker: grant.broker,
        connectedAt: grant.connectedAt,
        expiresAt: grant.expiresAt,
        relinkHint:
          `${grant.broker} refresh token expired. Reconnect ${grant.broker} to restore access; `
          + 'other connected brokerages remain active.',
      })
    } else {
      active.push(cloneGrant(grant))
    }
  }

  return { active, expired }
}
