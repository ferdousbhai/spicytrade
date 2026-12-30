import { z } from 'zod'

import { BrokerIdSchema, type BrokerId } from '../domain/broker'
import { CONNECT_GUIDE_URL } from '../domain/site'
import { BrokerCredentialMissingError } from './broker-credential'
import { CallerVisibleError } from './caller-visible-error'
import { MAX_BUNDLE_BROKERS } from './multi-broker-bundle'

/*
 * Request-scoped multi-broker credential parsing and selection.
 *
 * Callers present short-lived brokerage access tokens per request using either:
 *   1. The single-broker headers (`X-Spicy-Trade-Broker` + `X-Spicy-Trade-Broker-Token`), or
 *   2. The multi-broker header (`X-Spicy-Trade-Brokers`, a JSON object mapping validated broker
 *      ids to short-lived access tokens).
 *
 * Parsing fails closed on conflicting headers, oversized payloads, invalid JSON, empty tokens,
 * and unknown broker ids — never dropping an unknown broker or falling back to another
 * credential (and never touching the Worker's own market-data credential).
 */

export const BROKER_HEADER = 'X-Spicy-Trade-Broker'
export const BROKER_TOKEN_HEADER = 'X-Spicy-Trade-Broker-Token'
export const MULTI_BROKER_HEADER = 'X-Spicy-Trade-Brokers'

/**
 * Maximum UTF-8 byte length of the `X-Spicy-Trade-Brokers` request header. Aligns with
 * Cloudflare's 16 KiB single-header budget and `MAX_OAUTH_FORM_BYTES`, preventing oversized
 * untrusted headers from reaching `JSON.parse`.
 */
export const MAX_MULTI_BROKER_HEADER_BYTES = 16 * 1024

/**
 * Maximum character length for a single request-scoped brokerage access token. Matches the
 * refresh-token ceiling for JWT/opaque broker tokens while bounding header memory.
 */
export const MAX_ACCESS_TOKEN_LENGTH = 4_096

/** Request-scoped short-lived access token for one validated brokerage. */
export type BrokerCredentialFor<B extends string = BrokerId> = {
  /** Short-lived broker access token supplied per request. Never persisted, never logged. */
  accessToken: string
  /** Which broker issued it; selects the adapter that may spend it. */
  broker: B
}

/** Immutable map from validated broker id to its request-scoped credential. */
export type BrokerCredentialSet<B extends string = BrokerId> = ReadonlyMap<
  B,
  BrokerCredentialFor<B>
>

/** Either a single request credential, a multi-broker credential bag, or none. */
export type BrokerCredentialSource =
  | BrokerCredentialFor<BrokerId>
  | BrokerCredentialSet<BrokerId>
  | undefined

function isCredentialSet(source: BrokerCredentialSource): source is BrokerCredentialSet<BrokerId> {
  return source !== undefined && !('accessToken' in source)
}

/** Normalize a single credential, a credential bag, or undefined into one `BrokerCredentialSet`. */
export function credentialBagFrom(source: BrokerCredentialSource): BrokerCredentialSet<BrokerId> {
  if (source === undefined) return new Map<BrokerId, BrokerCredentialFor<BrokerId>>()
  if (isCredentialSet(source)) return source
  return new Map<BrokerId, BrokerCredentialFor<BrokerId>>([[source.broker, source]])
}

/**
 * Caller-visible refusal when presented brokerage headers are malformed, oversized, conflicting,
 * or name an unsupported brokerage. Never echoes header contents or token values.
 */
export class InvalidBrokerCredentialsError extends CallerVisibleError {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidBrokerCredentialsError'
  }
}

/**
 * Caller-visible refusal when selecting one brokerage from a multi-broker request bag is
 * ambiguous or names a brokerage that is not attached. Names only validated connected broker ids
 * and never echoes tokens or raw caller input.
 */
export class MultiBrokerSelectionError extends CallerVisibleError {
  constructor(message: string) {
    super(message)
    this.name = 'MultiBrokerSelectionError'
  }
}

/**
 * Live market data was asked for without a caller brokerage login. Brokerages license their data
 * to the customer who signs in and forbid passing it to anyone else, so there is no shared login
 * to fall back to.
 */
export class MarketDataLoginRequiredError extends CallerVisibleError {
  constructor(message?: string) {
    super(
      message
        ?? 'Live quotes, volatility, option chains, and Greeks need the user\'s own tastytrade or Alpaca login, and '
          + `none came with this request. To connect one, follow ${CONNECT_GUIDE_URL}. Research and price history work without it.`,
    )
    this.name = 'MarketDataLoginRequiredError'
  }
}

/** The caller's own tastytrade credential, required for tastytrade-only market metrics and search. */
export function marketCredentialFrom(source: BrokerCredentialSource): BrokerCredentialFor<'tastytrade'> {
  const credential = credentialBagFrom(source).get('tastytrade')
  if (!credential) {
    const hasAlpaca = credentialBagFrom(source).has('alpaca')
    throw new MarketDataLoginRequiredError(
      hasAlpaca
        ? 'IV rank, IV percentile, and liquidity metrics require a tastytrade login. Live quotes, option chains, '
          + `Greeks, and price history work with your Alpaca connection. To add tastytrade, follow ${CONNECT_GUIDE_URL}.`
        : undefined,
    )
  }
  return { accessToken: credential.accessToken, broker: 'tastytrade' }
}

/**
 * The caller's own broker credential for live quotes, option chains, and option Greeks. Prefers
 * tastytrade when both are attached (matching its IV-metrics surface), and otherwise uses Alpaca.
 */
export function quoteCredentialFrom(source: BrokerCredentialSource): BrokerCredentialFor<'tastytrade' | 'alpaca'> {
  const bag = credentialBagFrom(source)
  const tastytrade = bag.get('tastytrade')
  if (tastytrade) return { accessToken: tastytrade.accessToken, broker: 'tastytrade' }
  const alpaca = bag.get('alpaca')
  if (alpaca) return { accessToken: alpaca.accessToken, broker: 'alpaca' }
  throw new MarketDataLoginRequiredError()
}

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const AccessTokenSchema = z
  .string()
  .transform((value) => value.trim())
  .refine((value) => value.length >= 1 && value.length <= MAX_ACCESS_TOKEN_LENGTH && !/[\r\n\0]/.test(value))

function compareStrings(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function parseAccessToken(raw: string): string {
  const parsed = AccessTokenSchema.safeParse(raw)
  if (!parsed.success) {
    throw new InvalidBrokerCredentialsError('Broker access token header is invalid.')
  }
  return parsed.data
}

/**
 * Parses request-scoped brokerage credentials against a supplied `brokerIdSchema`, failing closed
 * on any malformed, partial, conflicting, oversized, or unknown-broker header. Returns an empty
 * bag only when no spicytrade brokerage headers are present on the request.
 */
export function parseBrokerCredentialsWithSchema<B extends string>(
  headers: Headers,
  brokerIdSchema: z.ZodType<B>,
): BrokerCredentialSet<B> {
  const rawMulti = headers.get(MULTI_BROKER_HEADER)
  const rawBroker = headers.get(BROKER_HEADER)
  const rawToken = headers.get(BROKER_TOKEN_HEADER)
  const hasSingle = rawBroker !== null || rawToken !== null
  const hasMulti = rawMulti !== null

  if (!hasSingle && !hasMulti) {
    return new Map<B, BrokerCredentialFor<B>>()
  }

  if (hasSingle && hasMulti) {
    throw new InvalidBrokerCredentialsError(
      `Send either ${MULTI_BROKER_HEADER} or ${BROKER_HEADER} and ${BROKER_TOKEN_HEADER}, not both.`,
    )
  }

  if (hasSingle) {
    if (rawBroker === null || rawToken === null) {
      throw new InvalidBrokerCredentialsError(
        `Both ${BROKER_HEADER} and ${BROKER_TOKEN_HEADER} are required together.`,
      )
    }
    const parsedBroker = brokerIdSchema.safeParse(rawBroker.trim())
    if (!parsedBroker.success) {
      throw new InvalidBrokerCredentialsError('Unsupported brokerage in request header.')
    }
    const accessToken = parseAccessToken(rawToken)
    const bag = new Map<B, BrokerCredentialFor<B>>()
    bag.set(parsedBroker.data, { accessToken, broker: parsedBroker.data })
    return bag
  }

  // `hasMulti` is true, so `rawMulti` is guaranteed non-null.
  const multiText = rawMulti ?? ''
  if (new TextEncoder().encode(multiText).byteLength > MAX_MULTI_BROKER_HEADER_BYTES) {
    throw new InvalidBrokerCredentialsError(`${MULTI_BROKER_HEADER} header exceeds the size limit.`)
  }

  let parsedJson: unknown
  let hasForbiddenKey = false
  try {
    parsedJson = JSON.parse(multiText, (key, value) => {
      // Zod's `z.record` skips `__proto__` when copying keys to prevent prototype pollution,
      // which would silently drop it instead of failing closed. Intercept forbidden keys here.
      if (FORBIDDEN_OBJECT_KEYS.has(key)) hasForbiddenKey = true
      return value
    })
  } catch {
    // Never forward V8's JSON.parse error message because it quotes fragments of the raw header.
    throw new InvalidBrokerCredentialsError(`${MULTI_BROKER_HEADER} header must be a valid JSON object.`)
  }
  if (hasForbiddenKey) {
    throw new InvalidBrokerCredentialsError(
      `${MULTI_BROKER_HEADER} header contains an unsupported brokerage.`,
    )
  }

  const rawRecord = z.record(z.string(), z.string()).safeParse(parsedJson)
  if (!rawRecord.success) {
    throw new InvalidBrokerCredentialsError(
      `${MULTI_BROKER_HEADER} header must be a JSON object mapping broker ids to access tokens.`,
    )
  }

  const rawEntries = Object.entries(rawRecord.data)
  if (rawEntries.length === 0) {
    throw new InvalidBrokerCredentialsError(
      `${MULTI_BROKER_HEADER} header must include at least one brokerage.`,
    )
  }
  if (rawEntries.length > MAX_BUNDLE_BROKERS) {
    throw new InvalidBrokerCredentialsError(
      `${MULTI_BROKER_HEADER} header exceeds the maximum of ${MAX_BUNDLE_BROKERS} brokerages.`,
    )
  }

  const validatedEntries: Array<[B, BrokerCredentialFor<B>]> = []
  for (const [rawKey, rawValue] of rawEntries) {
    const parsedBroker = brokerIdSchema.safeParse(rawKey)
    if (!parsedBroker.success) {
      throw new InvalidBrokerCredentialsError(
        `${MULTI_BROKER_HEADER} header contains an unsupported brokerage.`,
      )
    }
    const accessToken = parseAccessToken(rawValue)
    validatedEntries.push([parsedBroker.data, { accessToken, broker: parsedBroker.data }])
  }

  validatedEntries.sort(([a], [b]) => compareStrings(a, b))
  const bag = new Map<B, BrokerCredentialFor<B>>()
  for (const [broker, credential] of validatedEntries) {
    if (bag.has(broker)) {
      throw new InvalidBrokerCredentialsError(
        `${MULTI_BROKER_HEADER} header contains a duplicate brokerage.`,
      )
    }
    bag.set(broker, credential)
  }
  return bag
}

/**
 * Parses request-scoped brokerage credentials against spicytrade's authoritative `BrokerIdSchema`.
 * Rejects unknown brokerages rather than ignoring them so no account path can fall back silently.
 */
export function brokerCredentialsFromHeaders(headers: Headers): BrokerCredentialSet {
  return parseBrokerCredentialsWithSchema(headers, BrokerIdSchema)
}

/** Returns the canonically sorted broker ids currently attached to the request (never tokens). */
export function attachedBrokerIds<B extends string>(bag: BrokerCredentialSet<B>): readonly B[] {
  return [...bag.keys()].sort(compareStrings)
}

/**
 * Selects one brokerage credential from a request-scoped bag:
 * - Returns the sole credential when 1 broker is attached and `brokerId` is omitted.
 * - Selects the requested `brokerId` when present in `bag`.
 * - Throws `BrokerCredentialMissingError` when no brokerage is attached.
 * - Throws `MultiBrokerSelectionError` (naming connected broker ids, never tokens or raw input)
 *   when `brokerId` is omitted with >1 connected brokerages, or when `brokerId` is not attached.
 */
export function selectCredential<B extends string>(
  bag: BrokerCredentialSet<B>,
  brokerId?: string,
): BrokerCredentialFor<B> {
  if (bag.size === 0) {
    throw new BrokerCredentialMissingError()
  }

  if (brokerId === undefined) {
    if (bag.size === 1) {
      const only = bag.values().next().value
      if (only) return only
    }
    const connected = attachedBrokerIds(bag)
    throw new MultiBrokerSelectionError(
      `Multiple brokerages are connected (${connected.join(', ')}). Specify a broker to select one.`,
    )
  }

  for (const [attachedId, credential] of bag) {
    if (attachedId === brokerId) return credential
  }

  const connected = attachedBrokerIds(bag)
  throw new MultiBrokerSelectionError(
    `Requested brokerage is not connected. Connected brokerages: ${connected.join(', ')}.`,
  )
}
