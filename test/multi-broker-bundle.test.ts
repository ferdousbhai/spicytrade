import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { BrokerCredentialMissingError, type BrokerCredential } from '../src/server/broker-credential'
import { CallerVisibleError } from '../src/server/caller-visible-error'
import {
  connectedBrokerIds,
  createMultiBrokerBundle,
  MAX_BUNDLE_BROKERS,
  MAX_REFRESH_TOKEN_LENGTH,
  MAX_SEALED_BUNDLE_LENGTH,
  MULTI_BROKER_BUNDLE_PREFIX,
  MULTI_BROKER_BUNDLE_VERSION,
  MultiBrokerBundleError,
  MultiBrokerGrantSchema,
  partitionBrokerGrants,
  removeBrokerGrant,
  sealMultiBrokerBundle,
  unsealMultiBrokerBundle,
  upsertBrokerGrant,
  type MultiBrokerGrant,
} from '../src/server/multi-broker-bundle'
import {
  attachedBrokerIds,
  BROKER_HEADER,
  BROKER_TOKEN_HEADER,
  brokerCredentialsFromHeaders,
  InvalidBrokerCredentialsError,
  MAX_ACCESS_TOKEN_LENGTH,
  MAX_MULTI_BROKER_HEADER_BYTES,
  MULTI_BROKER_HEADER,
  MultiBrokerSelectionError,
  parseBrokerCredentialsWithSchema,
  selectCredential,
} from '../src/server/multi-broker-credentials'
import { ConfigurationError } from '../src/server/secrets'

const MASTER_SECRET = '0123456789abcdef0123456789abcdef-master-secret'
const OTHER_SECRET = 'fedcba9876543210fedcba9876543210-other-secret'
const DAY_MS = 24 * 60 * 60 * 1_000
const BASE_NOW_MS = Date.UTC(2026, 6, 1, 14, 0, 0)

const MultiTestBrokerIdSchema = z.enum(['tastytrade', 'alpaca', 'schwab', 'tradier'])

function makeGrant(
  broker: string,
  refreshToken: string,
  overrides: { connectedAt?: number; expiresAt?: number; scope?: string } = {},
): MultiBrokerGrant {
  const grant: MultiBrokerGrant = {
    broker,
    connectedAt: overrides.connectedAt ?? BASE_NOW_MS,
    refreshToken,
  }
  if (overrides.expiresAt !== undefined) grant.expiresAt = overrides.expiresAt
  if (overrides.scope !== undefined) grant.scope = overrides.scope
  return grant
}

function flipPayloadByte(sealed: string, offsetFromEnd: number): string {
  const body = sealed.slice(MULTI_BROKER_BUNDLE_PREFIX.length)
  const padded = body.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (body.length % 4)) % 4)
  const raw = atob(padded)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i)
  const index = bytes.length - 1 - offsetFromEnd
  bytes[index] = (bytes[index] ?? 0) ^ 0x01
  let flipped = ''
  for (const byte of bytes) flipped += String.fromCharCode(byte)
  const encoded = btoa(flipped).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
  return `${MULTI_BROKER_BUNDLE_PREFIX}${encoded}`
}

describe('multi-broker AEAD bundle', () => {
  it('seals and unseals a multi-broker bundle with clientId and optional userId', async () => {
    const bundle = createMultiBrokerBundle({
      clientId: 'st_cid.mcp-client-alpha',
      grants: [
        makeGrant('tastytrade', 'tt-refresh-secret-001', { scope: 'read trade' }),
        makeGrant('alpaca', 'alpaca-refresh-secret-002', {
          connectedAt: BASE_NOW_MS + 1_000,
          expiresAt: BASE_NOW_MS + 30 * DAY_MS,
          scope: 'account:write trading',
        }),
        makeGrant('schwab', 'schwab-refresh-secret-003', {
          connectedAt: BASE_NOW_MS + 2_000,
          expiresAt: BASE_NOW_MS + 7 * DAY_MS,
        }),
      ],
      issuedAt: BASE_NOW_MS,
      userId: 'member-user-42',
    })

    const sealedA = await sealMultiBrokerBundle(MASTER_SECRET, bundle)
    const sealedB = await sealMultiBrokerBundle(MASTER_SECRET, bundle)

    expect(sealedA.startsWith(MULTI_BROKER_BUNDLE_PREFIX)).toBe(true)
    expect(sealedB.startsWith(MULTI_BROKER_BUNDLE_PREFIX)).toBe(true)
    // Fresh random 96-bit IV per seal makes ciphertexts semantically distinct.
    expect(sealedA).not.toBe(sealedB)
    // Refresh tokens must never appear in plaintext inside the sealed artifact.
    expect(sealedA).not.toContain('tt-refresh-secret-001')
    expect(sealedA).not.toContain('alpaca-refresh-secret-002')
    expect(sealedA).not.toContain('schwab-refresh-secret-003')

    const opened = await unsealMultiBrokerBundle(MASTER_SECRET, sealedA, {
      clientId: 'st_cid.mcp-client-alpha',
      userId: 'member-user-42',
    })

    expect(opened).toEqual({
      clientId: 'st_cid.mcp-client-alpha',
      grants: [
        makeGrant('alpaca', 'alpaca-refresh-secret-002', {
          connectedAt: BASE_NOW_MS + 1_000,
          expiresAt: BASE_NOW_MS + 30 * DAY_MS,
          scope: 'account:write trading',
        }),
        makeGrant('schwab', 'schwab-refresh-secret-003', {
          connectedAt: BASE_NOW_MS + 2_000,
          expiresAt: BASE_NOW_MS + 7 * DAY_MS,
        }),
        makeGrant('tastytrade', 'tt-refresh-secret-001', { scope: 'read trade' }),
      ],
      issuedAt: BASE_NOW_MS,
      userId: 'member-user-42',
      version: MULTI_BROKER_BUNDLE_VERSION,
    })
  })

  it('seals and unseals a client-only bundle when userId is omitted', async () => {
    const bundle = createMultiBrokerBundle({
      clientId: 'st_cid.direct-oauth-client',
      grants: [makeGrant('tastytrade', 'tt-direct-refresh-token')],
      issuedAt: BASE_NOW_MS,
    })

    const sealed = await sealMultiBrokerBundle(MASTER_SECRET, bundle)
    const opened = await unsealMultiBrokerBundle(MASTER_SECRET, sealed, {
      clientId: 'st_cid.direct-oauth-client',
    })

    expect(opened).toEqual(bundle)
    expect(opened?.userId).toBeUndefined()
  })

  it('rejects tampered ciphertext, tampered IV, wrong prefix, wrong secret, and wrong bindings', async () => {
    const bundle = createMultiBrokerBundle({
      clientId: 'st_cid.bound-client',
      grants: [makeGrant('tastytrade', 'tt-refresh-secret-999')],
      issuedAt: BASE_NOW_MS,
      userId: 'user-77',
    })
    const sealed = await sealMultiBrokerBundle(MASTER_SECRET, bundle)

    // Wrong master secret.
    await expect(
      unsealMultiBrokerBundle(OTHER_SECRET, sealed, {
        clientId: 'st_cid.bound-client',
        userId: 'user-77',
      }),
    ).resolves.toBeUndefined()

    // Too-short secret fails closed.
    await expect(
      unsealMultiBrokerBundle('short-secret', sealed, {
        clientId: 'st_cid.bound-client',
        userId: 'user-77',
      }),
    ).resolves.toBeUndefined()

    // Wrong clientId.
    await expect(
      unsealMultiBrokerBundle(MASTER_SECRET, sealed, {
        clientId: 'st_cid.different-client',
        userId: 'user-77',
      }),
    ).resolves.toBeUndefined()

    // Wrong userId, missing userId, and unexpected extra userId.
    await expect(
      unsealMultiBrokerBundle(MASTER_SECRET, sealed, {
        clientId: 'st_cid.bound-client',
        userId: 'user-88',
      }),
    ).resolves.toBeUndefined()
    await expect(
      unsealMultiBrokerBundle(MASTER_SECRET, sealed, {
        clientId: 'st_cid.bound-client',
      }),
    ).resolves.toBeUndefined()

    const clientOnlyBundle = createMultiBrokerBundle({
      clientId: 'st_cid.bound-client',
      grants: [makeGrant('tastytrade', 'tt-refresh-secret-999')],
      issuedAt: BASE_NOW_MS,
    })
    const clientOnlySealed = await sealMultiBrokerBundle(MASTER_SECRET, clientOnlyBundle)
    await expect(
      unsealMultiBrokerBundle(MASTER_SECRET, clientOnlySealed, {
        clientId: 'st_cid.bound-client',
        userId: 'user-77',
      }),
    ).resolves.toBeUndefined()

    // Tampered authentication tag / ciphertext / IV.
    await expect(
      unsealMultiBrokerBundle(MASTER_SECRET, flipPayloadByte(sealed, 0), {
        clientId: 'st_cid.bound-client',
        userId: 'user-77',
      }),
    ).resolves.toBeUndefined()
    await expect(
      unsealMultiBrokerBundle(MASTER_SECRET, flipPayloadByte(sealed, 20), {
        clientId: 'st_cid.bound-client',
        userId: 'user-77',
      }),
    ).resolves.toBeUndefined()
    const bodyLen = Math.floor(((sealed.length - MULTI_BROKER_BUNDLE_PREFIX.length) * 3) / 4)
    await expect(
      unsealMultiBrokerBundle(MASTER_SECRET, flipPayloadByte(sealed, bodyLen - 1), {
        clientId: 'st_cid.bound-client',
        userId: 'user-77',
      }),
    ).resolves.toBeUndefined()

    // Re-sealing with an updated issuedAt stamps the new timestamp and still roundtrips.
    const resealed = await sealMultiBrokerBundle(MASTER_SECRET, bundle, BASE_NOW_MS + 60_000)
    const reopened = await unsealMultiBrokerBundle(MASTER_SECRET, resealed, {
      clientId: 'st_cid.bound-client',
      userId: 'user-77',
    })
    expect(reopened?.issuedAt).toBe(BASE_NOW_MS + 60_000)
    expect(reopened?.grants).toEqual(bundle.grants)

    // Wrong prefix (e.g. single-broker `st_rt.` token).
    const wrongPrefix = `st_rt.${sealed.slice(MULTI_BROKER_BUNDLE_PREFIX.length)}`
    await expect(
      unsealMultiBrokerBundle(MASTER_SECRET, wrongPrefix, {
        clientId: 'st_cid.bound-client',
        userId: 'user-77',
      }),
    ).resolves.toBeUndefined()

    // Oversized token rejected before decode.
    const oversized = `${MULTI_BROKER_BUNDLE_PREFIX}${'A'.repeat(MAX_SEALED_BUNDLE_LENGTH)}`
    await expect(
      unsealMultiBrokerBundle(MASTER_SECRET, oversized, {
        clientId: 'st_cid.bound-client',
        userId: 'user-77',
      }),
    ).resolves.toBeUndefined()
  })

  it('refuses to seal with a short master secret', async () => {
    const bundle = createMultiBrokerBundle({
      clientId: 'st_cid.client',
      grants: [makeGrant('tastytrade', 'tt-secret')],
      issuedAt: BASE_NOW_MS,
    })

    await expect(sealMultiBrokerBundle('too-short', bundle)).rejects.toBeInstanceOf(ConfigurationError)
  })

  it('enforces strict grant schema bounds and rejects extra fields', () => {
    expect(
      MultiBrokerGrantSchema.safeParse({
        broker: 'tastytrade',
        connectedAt: BASE_NOW_MS,
        extra: 'unexpected',
        refreshToken: 'tt-secret',
      }).success,
    ).toBe(false)

    expect(
      MultiBrokerGrantSchema.safeParse({
        broker: 'TastyTrade',
        connectedAt: BASE_NOW_MS,
        refreshToken: 'tt-secret',
      }).success,
    ).toBe(false)

    expect(
      MultiBrokerGrantSchema.safeParse({
        broker: 'tastytrade',
        connectedAt: BASE_NOW_MS,
        refreshToken: 'x'.repeat(MAX_REFRESH_TOKEN_LENGTH + 1),
      }).success,
    ).toBe(false)

    expect(
      MultiBrokerGrantSchema.safeParse({
        broker: 'tastytrade',
        connectedAt: BASE_NOW_MS,
        refreshToken: 'bad\nsecret',
      }).success,
    ).toBe(false)
  })

  it('upserts and removes brokers immutably without touching sibling grants', () => {
    const original = createMultiBrokerBundle({
      clientId: 'st_cid.client',
      grants: [
        makeGrant('tastytrade', 'tt-secret-1', { scope: 'read trade' }),
        makeGrant('alpaca', 'alpaca-secret-1', { scope: 'trading' }),
      ],
      issuedAt: BASE_NOW_MS,
    })

    // Add a third broker.
    const withSchwab = upsertBrokerGrant(
      original,
      makeGrant('schwab', 'schwab-secret-1', {
        connectedAt: BASE_NOW_MS + 5_000,
        expiresAt: BASE_NOW_MS + 7 * DAY_MS,
      }),
    )

    expect(connectedBrokerIds(original)).toEqual(['alpaca', 'tastytrade'])
    expect(connectedBrokerIds(withSchwab)).toEqual(['alpaca', 'schwab', 'tastytrade'])

    // Rotate Alpaca's refresh token without touching tastytrade or Schwab.
    const rotated = upsertBrokerGrant(
      withSchwab,
      makeGrant('alpaca', 'alpaca-secret-2', {
        connectedAt: BASE_NOW_MS + 10_000,
        scope: 'account:read trading',
      }),
    )

    expect(rotated.grants.find((g) => g.broker === 'alpaca')?.refreshToken).toBe('alpaca-secret-2')
    expect(rotated.grants.find((g) => g.broker === 'tastytrade')).toEqual(
      withSchwab.grants.find((g) => g.broker === 'tastytrade'),
    )
    expect(rotated.grants.find((g) => g.broker === 'schwab')).toEqual(
      withSchwab.grants.find((g) => g.broker === 'schwab'),
    )
    // Prior bundle remains completely unmodified.
    expect(withSchwab.grants.find((g) => g.broker === 'alpaca')?.refreshToken).toBe('alpaca-secret-1')

    // Remove Schwab without touching siblings.
    const afterRemove = removeBrokerGrant(rotated, 'schwab')
    expect(connectedBrokerIds(afterRemove)).toEqual(['alpaca', 'tastytrade'])
    expect(connectedBrokerIds(rotated)).toEqual(['alpaca', 'schwab', 'tastytrade'])
    expect(afterRemove.grants.find((g) => g.broker === 'tastytrade')?.refreshToken).toBe('tt-secret-1')

    // Removing a non-connected broker is a clean no-op copy.
    const sameAfterMissingRemove = removeBrokerGrant(afterRemove, 'tradier')
    expect(sameAfterMissingRemove).toEqual(afterRemove)
    expect(sameAfterMissingRemove).not.toBe(afterRemove)
  })

  it('caps distinct brokers at MAX_BUNDLE_BROKERS while still allowing in-place rotation', () => {
    let bundle = createMultiBrokerBundle({
      clientId: 'st_cid.client',
      issuedAt: BASE_NOW_MS,
    })
    for (let i = 1; i <= MAX_BUNDLE_BROKERS; i += 1) {
      bundle = upsertBrokerGrant(bundle, makeGrant(`broker${i}`, `secret-${i}`))
    }
    expect(connectedBrokerIds(bundle)).toHaveLength(MAX_BUNDLE_BROKERS)

    // Rotating an existing broker at the cap succeeds.
    const rotated = upsertBrokerGrant(bundle, makeGrant('broker1', 'secret-1-rotated'))
    expect(rotated.grants.find((g) => g.broker === 'broker1')?.refreshToken).toBe('secret-1-rotated')

    // Adding a 9th distinct broker fails closed without leaking its token.
    const secretNine = 'ultra-secret-broker-9-refresh-token'
    let caught: Error | undefined
    try {
      upsertBrokerGrant(bundle, makeGrant('broker9', secretNine))
    } catch (error) {
      if (error instanceof Error) caught = error
    }
    expect(caught).toBeInstanceOf(MultiBrokerBundleError)
    expect(caught?.message).not.toContain(secretNine)
  })

  it('partitions expired grants with targeted re-link hints while keeping active siblings usable', () => {
    const schwabExpiry = BASE_NOW_MS + 7 * DAY_MS
    const alpacaExpiry = BASE_NOW_MS + 30 * DAY_MS
    const schwabSecret = 'schwab-expired-refresh-token-do-not-leak'

    const bundle = createMultiBrokerBundle({
      clientId: 'st_cid.client',
      grants: [
        makeGrant('tastytrade', 'tt-non-expiring-refresh-token', { scope: 'read trade' }),
        makeGrant('alpaca', 'alpaca-active-refresh-token', { expiresAt: alpacaExpiry }),
        makeGrant('schwab', schwabSecret, { expiresAt: schwabExpiry }),
      ],
      issuedAt: BASE_NOW_MS,
    })

    // 1 ms before Schwab expiry: all three active.
    const beforeExpiry = partitionBrokerGrants(bundle, schwabExpiry - 1)
    expect(beforeExpiry.active.map((g) => g.broker)).toEqual(['alpaca', 'schwab', 'tastytrade'])
    expect(beforeExpiry.expired).toEqual([])

    // At exact Schwab expiry boundary: Schwab expired, tastytrade + Alpaca active.
    const atExpiry = partitionBrokerGrants(bundle, schwabExpiry)
    expect(atExpiry.active.map((g) => g.broker)).toEqual(['alpaca', 'tastytrade'])
    expect(atExpiry.active.find((g) => g.broker === 'tastytrade')?.refreshToken).toBe(
      'tt-non-expiring-refresh-token',
    )
    expect(atExpiry.active.find((g) => g.broker === 'alpaca')?.refreshToken).toBe(
      'alpaca-active-refresh-token',
    )
    expect(atExpiry.expired).toHaveLength(1)
    expect(atExpiry.expired[0]?.broker).toBe('schwab')
    expect(atExpiry.expired[0]?.expiresAt).toBe(schwabExpiry)
    expect(atExpiry.expired[0]?.relinkHint).toContain('schwab')
    // Expired notice never leaks the dead refresh token.
    expect(JSON.stringify(atExpiry.expired)).not.toContain(schwabSecret)

    // Invalid timestamp fails closed rather than silently marking expired grants active.
    expect(() => partitionBrokerGrants(bundle, Number.NaN)).toThrow(MultiBrokerBundleError)
    expect(() => partitionBrokerGrants(bundle, -1)).toThrow(MultiBrokerBundleError)
  })

  it('never leaks refresh tokens in bundle validation errors', () => {
    const leakedCandidate = 'super-secret-invalid-token\nwith-newline'
    const emptyBundle = createMultiBrokerBundle({
      clientId: 'st_cid.client',
      issuedAt: BASE_NOW_MS,
    })

    let caught: Error | undefined
    try {
      upsertBrokerGrant(emptyBundle, makeGrant('tastytrade', leakedCandidate))
    } catch (error) {
      if (error instanceof Error) caught = error
    }
    expect(caught).toBeInstanceOf(MultiBrokerBundleError)
    expect(caught?.message).not.toContain('super-secret-invalid-token')
  })
})

describe('multi-broker request credential parsing and selection', () => {
  it('returns an empty bag when no spicytrade brokerage headers are sent', () => {
    const bag = brokerCredentialsFromHeaders(new Headers({
      'X-Spice-Broker': 'tastytrade',
      'X-Spice-Broker-Token': 'legacy-ignored-token',
    }))
    expect(bag.size).toBe(0)
    expect(attachedBrokerIds(bag)).toEqual([])
    expect(() => selectCredential(bag)).toThrow(BrokerCredentialMissingError)
    expect(() => selectCredential(bag, 'tastytrade')).toThrow(BrokerCredentialMissingError)
  })

  it('parses existing single-broker headers into a 1-broker bag', () => {
    const bag = brokerCredentialsFromHeaders(new Headers({
      [BROKER_HEADER]: 'tastytrade',
      [BROKER_TOKEN_HEADER]: '  tt-short-lived-jwt  ',
    }))

    expect(bag.size).toBe(1)
    const selected: BrokerCredential = selectCredential(bag)
    expect(selected).toEqual({
      accessToken: 'tt-short-lived-jwt',
      broker: 'tastytrade',
    })
    expect(selectCredential(bag, 'tastytrade')).toEqual(selected)
    // Explicitly requesting another broker refuses instead of falling back to the sole broker.
    expect(() => selectCredential(bag, 'alpaca')).toThrow(MultiBrokerSelectionError)
  })

  it('parses the multi-broker JSON header against BrokerIdSchema for valid brokers', () => {
    const bag = brokerCredentialsFromHeaders(new Headers({
      [MULTI_BROKER_HEADER]: JSON.stringify({
        tastytrade: '  tt-access-token  ',
      }),
    }))

    expect(bag.size).toBe(1)
    expect(selectCredential(bag)).toEqual({
      accessToken: 'tt-access-token',
      broker: 'tastytrade',
    })
  })

  it('parses multiple brokers and selects unambiguously or throws a safe CallerVisibleError', () => {
    const ttToken = 'tt-secret-access-token-abc'
    const alpacaToken = 'alpaca-secret-access-token-def'

    const bag = parseBrokerCredentialsWithSchema(
      new Headers({
        [MULTI_BROKER_HEADER]: JSON.stringify({
          alpaca: alpacaToken,
          tastytrade: ttToken,
        }),
      }),
      MultiTestBrokerIdSchema,
    )

    expect(bag.size).toBe(2)
    expect(attachedBrokerIds(bag)).toEqual(['alpaca', 'tastytrade'])
    expect(selectCredential(bag, 'tastytrade')).toEqual({
      accessToken: ttToken,
      broker: 'tastytrade',
    })
    expect(selectCredential(bag, 'alpaca')).toEqual({
      accessToken: alpacaToken,
      broker: 'alpaca',
    })

    // Omitted brokerId when >1 brokers are attached names connected broker ids and never tokens.
    let ambiguousError: Error | undefined
    try {
      selectCredential(bag)
    } catch (error) {
      if (error instanceof Error) ambiguousError = error
    }
    expect(ambiguousError).toBeInstanceOf(MultiBrokerSelectionError)
    expect(ambiguousError).toBeInstanceOf(CallerVisibleError)
    expect(ambiguousError?.message).toContain('alpaca')
    expect(ambiguousError?.message).toContain('tastytrade')
    expect(ambiguousError?.message).not.toContain(ttToken)
    expect(ambiguousError?.message).not.toContain(alpacaToken)

    // Unconnected broker id refuses without echoing untrusted caller input or any token.
    const accidentalSecretArg = 'caller-accidentally-passed-secret-token'
    let missingError: Error | undefined
    try {
      selectCredential(bag, accidentalSecretArg)
    } catch (error) {
      if (error instanceof Error) missingError = error
    }
    expect(missingError).toBeInstanceOf(MultiBrokerSelectionError)
    expect(missingError?.message).toContain('alpaca')
    expect(missingError?.message).toContain('tastytrade')
    expect(missingError?.message).not.toContain(accidentalSecretArg)
    expect(missingError?.message).not.toContain(ttToken)
    expect(missingError?.message).not.toContain(alpacaToken)
  })

  it('fails closed on unknown brokers in single or multi-broker headers without leaking tokens', () => {
    const secretToken = 'secret-unknown-broker-token-xyz'

    // Unknown broker in single-broker header.
    let singleErr: Error | undefined
    try {
      brokerCredentialsFromHeaders(new Headers({
        [BROKER_HEADER]: 'not-a-broker',
        [BROKER_TOKEN_HEADER]: secretToken,
      }))
    } catch (error) {
      if (error instanceof Error) singleErr = error
    }
    expect(singleErr).toBeInstanceOf(InvalidBrokerCredentialsError)
    expect(singleErr?.message).not.toContain(secretToken)
    expect(singleErr?.message).not.toContain('not-a-broker')

    // Mixed valid + unknown broker in multi-broker header rejects the ENTIRE header (no silent drop).
    let multiErr: Error | undefined
    try {
      brokerCredentialsFromHeaders(new Headers({
        [MULTI_BROKER_HEADER]: JSON.stringify({
          tastytrade: 'valid-tt-token-secret',
          unknownbroker: secretToken,
        }),
      }))
    } catch (error) {
      if (error instanceof Error) multiErr = error
    }
    expect(multiErr).toBeInstanceOf(InvalidBrokerCredentialsError)
    expect(multiErr?.message).not.toContain('valid-tt-token-secret')
    expect(multiErr?.message).not.toContain(secretToken)
    expect(multiErr?.message).not.toContain('unknownbroker')

    // Prototype / Object.prototype keys in JSON payload must fail closed, never silently drop.
    for (const specialKey of ['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty']) {
      expect(() =>
        brokerCredentialsFromHeaders(new Headers({
          [MULTI_BROKER_HEADER]: `{"${specialKey}":"proto-secret","tastytrade":"tt-secret"}`,
        })),
      ).toThrow(InvalidBrokerCredentialsError)
    }
  })

  it('fails closed on conflicting, partial, malformed, empty, or oversized headers with zero token leakage', () => {
    const secretToken = 'never-leak-this-access-token'

    // Conflicting single + multi headers.
    expect(() =>
      brokerCredentialsFromHeaders(new Headers({
        [BROKER_HEADER]: 'tastytrade',
        [BROKER_TOKEN_HEADER]: secretToken,
        [MULTI_BROKER_HEADER]: JSON.stringify({ tastytrade: secretToken }),
      })),
    ).toThrow(InvalidBrokerCredentialsError)

    // Partial single-broker headers.
    expect(() =>
      brokerCredentialsFromHeaders(new Headers({ [BROKER_HEADER]: 'tastytrade' })),
    ).toThrow(InvalidBrokerCredentialsError)
    expect(() =>
      brokerCredentialsFromHeaders(new Headers({ [BROKER_TOKEN_HEADER]: secretToken })),
    ).toThrow(InvalidBrokerCredentialsError)

    // Malformed JSON must not leak V8's quoted input fragment.
    let jsonErr: Error | undefined
    try {
      brokerCredentialsFromHeaders(new Headers({
        [MULTI_BROKER_HEADER]: `{"tastytrade": ${secretToken}}`,
      }))
    } catch (error) {
      if (error instanceof Error) jsonErr = error
    }
    expect(jsonErr).toBeInstanceOf(InvalidBrokerCredentialsError)
    expect(jsonErr?.message).not.toContain(secretToken)

    // Non-object JSON, empty JSON object, non-string token, blank token, newline token, overlong token.
    for (const badPayload of [
      '',
      '   ',
      '[]',
      'null',
      '"tastytrade"',
      '{}',
      JSON.stringify({ tastytrade: 12345 }),
      JSON.stringify({ tastytrade: '   ' }),
      JSON.stringify({ tastytrade: 'bad\ntoken' }),
      JSON.stringify({ tastytrade: 'a'.repeat(MAX_ACCESS_TOKEN_LENGTH + 1) }),
    ]) {
      expect(() =>
        brokerCredentialsFromHeaders(new Headers({ [MULTI_BROKER_HEADER]: badPayload })),
      ).toThrow(InvalidBrokerCredentialsError)
    }

    // Oversized multi-broker header rejected before JSON parsing.
    const oversizedHeader = JSON.stringify({
      tastytrade: 'x'.repeat(MAX_MULTI_BROKER_HEADER_BYTES),
    })
    expect(() =>
      brokerCredentialsFromHeaders(new Headers({ [MULTI_BROKER_HEADER]: oversizedHeader })),
    ).toThrow(InvalidBrokerCredentialsError)

    // More than MAX_BUNDLE_BROKERS entries in multi-broker header fails closed.
    const NineBrokersSchema = z.enum([
      'b1',
      'b2',
      'b3',
      'b4',
      'b5',
      'b6',
      'b7',
      'b8',
      'b9',
    ])
    const nineEntries: Record<string, string> = {}
    for (let i = 1; i <= MAX_BUNDLE_BROKERS + 1; i += 1) {
      nineEntries[`b${i}`] = `token-${i}`
    }
    expect(() =>
      parseBrokerCredentialsWithSchema(
        new Headers({ [MULTI_BROKER_HEADER]: JSON.stringify(nineEntries) }),
        NineBrokersSchema,
      ),
    ).toThrow(InvalidBrokerCredentialsError)
  })
})
