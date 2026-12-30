import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  claimMarketRefresh,
  renewMarketRefresh,
  persistMarketSession,
  readStoredMarketSession,
  releaseMarketRefresh,
  sweepExpiredSymbolRefreshLeases,
  SYMBOL_REFRESH_LEASE_PREFIX,
} from '../src/server/tastytrade-market-store'
import { unsupportedDatabase } from './fake-d1'
import { migrationStore, type SqliteD1Store } from './sqlite-d1'

const LEASE = 'dd:NVDA'

let store: SqliteD1Store

beforeEach(async () => {
  store = await migrationStore()
})

afterEach(() => {
  store.close()
})

describe('market leases and session', () => {
  it('grants the refresh claim to one caller and releases it only by expiry', async () => {
    const env = { DB: store.database }
    const now = new Date('2026-08-28T13:31:00.000Z')

    const claims = await Promise.all([
      claimMarketRefresh(env, 30_000, now, LEASE),
      claimMarketRefresh(env, 30_000, now, LEASE),
      claimMarketRefresh(env, 30_000, now, LEASE),
    ])
    expect(claims.filter(Boolean)).toHaveLength(1)

    // Still held part-way through the lease, so a later visitor does not pile on a second refresh.
    await expect(claimMarketRefresh(env, 30_000, new Date(now.getTime() + 29_000), LEASE)).resolves.toBe(false)
    // A refresh that died mid-flight cannot wedge the lease shut.
    await expect(claimMarketRefresh(env, 30_000, new Date(now.getTime() + 31_000), LEASE)).resolves.toBe(true)
  })

  it('grants a claim per resource so one symbol lookup cannot block another', async () => {
    const env = { DB: store.database }
    const now = new Date('2026-08-28T13:31:00.000Z')

    await expect(claimMarketRefresh(env, 30_000, now, 'symbol:AAPL')).resolves.toBe(true)
    await expect(claimMarketRefresh(env, 30_000, now, 'symbol:AAPL')).resolves.toBe(false)
    // A different resource is unaffected, and needs no seeded row to be claimable.
    await expect(claimMarketRefresh(env, 30_000, now, 'symbol:NVDA')).resolves.toBe(true)
  })

  it('renews a live refresh across batches without extending an expired or newer claim', async () => {
    const env = { DB: store.database }
    const start = new Date('2026-09-01T13:00:00.000Z')
    const renewed = new Date(start.getTime() + 15_000)
    await expect(claimMarketRefresh(env, 30_000, start, LEASE)).resolves.toBe(true)
    await expect(renewMarketRefresh(env, 30_000, start, renewed, LEASE)).resolves.toBe(true)
    await expect(claimMarketRefresh(env, 30_000, new Date(start.getTime() + 31_000), LEASE)).resolves.toBe(false)
    // The old expiry no longer identifies the claim, even while the renewed lease is live.
    await expect(renewMarketRefresh(env, 30_000, start, new Date(start.getTime() + 32_000), LEASE)).resolves.toBe(false)
    const expiredAt = new Date(renewed.getTime() + 30_000)
    await expect(renewMarketRefresh(env, 30_000, renewed, expiredAt, LEASE)).resolves.toBe(false)
    await expect(claimMarketRefresh(env, 30_000, expiredAt, LEASE)).resolves.toBe(true)
    await expect(renewMarketRefresh(env, 30_000, renewed, new Date(expiredAt.getTime() + 1), LEASE)).resolves.toBe(false)
  })

  it('releases only the claim its holder made', async () => {
    const env = { DB: store.database }
    const now = new Date('2026-08-28T13:31:00.000Z')

    await expect(claimMarketRefresh(env, 30_000, now, 'symbol:AAPL')).resolves.toBe(true)
    await releaseMarketRefresh(env, 30_000, now, 'symbol:AAPL')
    // A finished holder frees the resource before its lease would have expired.
    const next = new Date(now.getTime() + 1_000)
    await expect(claimMarketRefresh(env, 30_000, next, 'symbol:AAPL')).resolves.toBe(true)

    // A holder that outlived its lease and was superseded releases nothing of the newer claim.
    await releaseMarketRefresh(env, 30_000, now, 'symbol:AAPL')
    await expect(claimMarketRefresh(env, 30_000, new Date(next.getTime() + 1_000), 'symbol:AAPL')).resolves.toBe(false)
  })

  it('sweeps lapsed per-symbol leases without touching a held one or another kind', async () => {
    const env = { DB: store.database }
    const now = new Date('2026-08-28T13:31:00.000Z')
    // Anonymous search keys a lease by the reader's own query text, so without a sweep every
    // distinct query is a permanent row.
    await claimMarketRefresh(env, 30_000, now, `${SYMBOL_REFRESH_LEASE_PREFIX}AAPL`)
    await claimMarketRefresh(env, 30_000, now, `${SYMBOL_REFRESH_LEASE_PREFIX}NVDA`)
    await claimMarketRefresh(env, 30_000, now, LEASE)

    const held = new Date(now.getTime() + 29_000)
    await expect(sweepExpiredSymbolRefreshLeases(env, held)).resolves.toBe(0)
    // A lease still held guards a lookup in flight, so only a lapsed one is dropped.
    await expect(claimMarketRefresh(env, 30_000, held, `${SYMBOL_REFRESH_LEASE_PREFIX}AAPL`)).resolves.toBe(false)

    const lapsed = new Date(now.getTime() + 31_000)
    await expect(sweepExpiredSymbolRefreshLeases(env, lapsed)).resolves.toBe(2)
    await expect(sweepExpiredSymbolRefreshLeases({}, lapsed)).rejects.toMatchObject({ name: 'BindingMissing' })
    const remaining = await store.database.prepare('SELECT id FROM market_refresh_lease').all()
    expect(remaining.results).toEqual(expect.arrayContaining([{ id: LEASE }]))
  })

  it('grants the claim when the store cannot answer, rather than denying every search', async () => {
    // The lease only exists to spare the provider. A store outage must degrade to one extra
    // lookup, never to a search that cannot be answered.
    // Every call on this database throws, which is how a missing table or a D1 outage reads.
    const unavailable = unsupportedDatabase()

    await expect(claimMarketRefresh({ DB: unavailable }, 30_000, new Date(), LEASE)).resolves.toBe(true)
    await expect(claimMarketRefresh({}, 30_000, new Date(), LEASE)).resolves.toBe(true)
  })

  it('caches the provider session state for visitors that never call the provider', async () => {
    const env = { DB: store.database }
    await expect(readStoredMarketSession(env)).resolves.toBeUndefined()

    await persistMarketSession(
      env,
      'pre',
      '2026-08-28T13:30:00.000Z',
      '2026-08-28T20:00:00.000Z',
      new Date('2026-08-28T11:00:00.000Z'),
    )
    await expect(readStoredMarketSession(env)).resolves.toEqual({
      closesAt: '2026-08-28T20:00:00.000Z',
      observedAt: '2026-08-28T11:00:00.000Z',
      opensAt: '2026-08-28T13:30:00.000Z',
      state: 'pre',
    })

    // A session with no opening bell to report leaves the countdown with nothing to count.
    await persistMarketSession(env, 'closed', undefined, undefined, new Date('2026-08-28T20:01:00.000Z'))
    await expect(readStoredMarketSession(env)).resolves.toEqual({
      closesAt: undefined,
      observedAt: '2026-08-28T20:01:00.000Z',
      opensAt: undefined,
      state: 'closed',
    })
  })
  it('logs a stored session row it cannot read instead of dropping it silently', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    store.sqlite.prepare(
      `INSERT INTO market_session (id, state, observed_at) VALUES ('equities', 'halted', '2026-08-28T11:00:00.000Z')`,
    ).run()

    await expect(readStoredMarketSession({ DB: store.database })).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith('MarketSessionRowSkipped')
  })
})
