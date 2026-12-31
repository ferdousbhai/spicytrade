import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  JWKS_CACHE_TTL_MS,
  JWKS_MISS_COOLDOWN_MS,
  verifyMcpAccessToken,
} from '../src/server/mcp-token-verify'

const EXPECTED = {
  audience: ['https://spicy.trade/mcp'],
  issuer: 'https://spicy.trade/api/auth',
}

async function createSigningKey(kid: string) {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' })
  const publicJwk = { ...(await exportJWK(publicKey)), alg: 'EdDSA', kid, use: 'sig' }
  const sign = (sub: string, extra: { cnf?: { jkt: string } } = {}) => (
    new SignJWT({ sub, ...extra })
      .setProtectedHeader({ alg: 'EdDSA', kid })
      .setAudience(EXPECTED.audience[0]!)
      .setIssuer(EXPECTED.issuer)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey)
  )
  return { publicJwk, sign }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('MCP OAuth JWKS isolate cache', () => {
  it('caches getJwks across verifications within the 5-minute TTL and refreshes after expiry', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-31T12:00:00.000Z'))
    const key1 = await createSigningKey('key-1')
    const token = await key1.sign('member-1')
    const getJwks = vi.fn(async () => ({ keys: [key1.publicJwk] }))
    const auth = { api: { getJwks } }

    await expect(verifyMcpAccessToken(auth, token, EXPECTED)).resolves.toMatchObject({ sub: 'member-1' })
    await expect(verifyMcpAccessToken(auth, token, EXPECTED)).resolves.toMatchObject({ sub: 'member-1' })
    expect(getJwks).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(JWKS_CACHE_TTL_MS - 1_000)
    await expect(verifyMcpAccessToken(auth, token, EXPECTED)).resolves.toMatchObject({ sub: 'member-1' })
    expect(getJwks).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(1_001)
    await expect(verifyMcpAccessToken(auth, token, EXPECTED)).resolves.toMatchObject({ sub: 'member-1' })
    expect(getJwks).toHaveBeenCalledTimes(2)
  })

  it('refreshes immediately on an unknown kid for seamless key rotation, while throttling repeated unknown-kid misses', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-31T12:00:00.000Z'))
    const key1 = await createSigningKey('key-1')
    const key2 = await createSigningKey('key-2')
    const unknownKey = await createSigningKey('unknown-kid')

    const publishedKeys = [key1.publicJwk]
    const getJwks = vi.fn(async () => ({ keys: [...publishedKeys] }))
    const auth = { api: { getJwks } }

    await expect(verifyMcpAccessToken(auth, await key1.sign('member-1'), EXPECTED))
      .resolves.toMatchObject({ sub: 'member-1' })
    expect(getJwks).toHaveBeenCalledTimes(1)

    // Rotate signing keys: key-2 is now published while key-1's JWKS entry is still within TTL.
    publishedKeys.push(key2.publicJwk)
    await expect(verifyMcpAccessToken(auth, await key2.sign('member-2'), EXPECTED))
      .resolves.toMatchObject({ sub: 'member-2' })
    expect(getJwks).toHaveBeenCalledTimes(2)

    // Subsequent verifications with key-2 hit the refreshed cache without calling getJwks again.
    await expect(verifyMcpAccessToken(auth, await key2.sign('member-2'), EXPECTED))
      .resolves.toMatchObject({ sub: 'member-2' })
    expect(getJwks).toHaveBeenCalledTimes(2)

    // An unknown kid triggers one refresh, then throttles repeated misses during cooldown.
    const bogusToken = await unknownKey.sign('attacker')
    await expect(verifyMcpAccessToken(auth, bogusToken, EXPECTED)).rejects.toThrow()
    expect(getJwks).toHaveBeenCalledTimes(3)
    await expect(verifyMcpAccessToken(auth, bogusToken, EXPECTED)).rejects.toThrow()
    expect(getJwks).toHaveBeenCalledTimes(3)

    // Once cooldown lapses, a genuine rotation can refresh again.
    vi.advanceTimersByTime(JWKS_MISS_COOLDOWN_MS + 1)
    publishedKeys.push(unknownKey.publicJwk)
    await expect(verifyMcpAccessToken(auth, bogusToken, EXPECTED))
      .resolves.toMatchObject({ sub: 'attacker' })
    expect(getJwks).toHaveBeenCalledTimes(4)
  })

  it('does not cache failed getJwks reads and still rejects DPoP cnf tokens', async () => {
    const key1 = await createSigningKey('key-1')
    const getJwks = vi.fn()
      .mockRejectedValueOnce(new Error('D1 transient error'))
      .mockResolvedValue({ keys: [key1.publicJwk] })
    const auth = { api: { getJwks } }

    await expect(verifyMcpAccessToken(auth, await key1.sign('member-1'), EXPECTED)).rejects.toThrow('D1 transient error')
    await expect(verifyMcpAccessToken(auth, await key1.sign('member-1'), EXPECTED))
      .resolves.toMatchObject({ sub: 'member-1' })
    expect(getJwks).toHaveBeenCalledTimes(2)

    await expect(verifyMcpAccessToken(auth, await key1.sign('member-1', { cnf: { jkt: 'abc' } }), EXPECTED))
      .rejects.toThrow('sender-constrained-token')
  })
})
