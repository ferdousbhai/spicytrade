import { z } from 'zod'

import { MarketStateSchema, type MarketSnapshot } from '../domain/market'
import { errorName, toError } from '../domain/failure'
import { type AppEnv } from './env'
import { ConfigurationError } from './secrets'

/**
 * The lease id a per-symbol lookup claims under. The key is reader-supplied text, so these rows
 * accumulate, and the prefix is what a sweep recognises them by.
 */
export const SYMBOL_REFRESH_LEASE_PREFIX = 'symbol:'

/**
 * Drop per-symbol leases that have lapsed. Anonymous search mints one row per distinct query
 * and nothing ever claimed them again, so the table grew without bound; an expired lease holds
 * nobody back, which is what makes deleting it safe rather than a lost guard.
 */
export async function sweepExpiredSymbolRefreshLeases(env: AppEnv, now = new Date()): Promise<number> {
  // Scheduled only: a missing binding is a misconfiguration to name, not a sweep of zero rows.
  if (!env.DB) throw new ConfigurationError('BindingMissing', 'DB')
  const result = await env.DB.prepare(
    'DELETE FROM market_refresh_lease WHERE id LIKE ? AND expires_at <= ?',
  ).bind(`${SYMBOL_REFRESH_LEASE_PREFIX}%`, now.toISOString()).run()
  return result.meta.changes ?? 0
}

/**
 * Claim the exclusive right to refresh, without queueing. D1 applies one statement atomically,
 * so exactly one caller sees a changed row and every other caller serves the stored copy instead
 * of piling a second fan-out onto the provider. The claim expires on its own, so a refresh that
 * dies partway through cannot wedge the lease shut.
 */
export async function claimMarketRefresh(
  env: AppEnv,
  leaseMs: number,
  now: Date,
  id: string,
): Promise<boolean> {
  // The lease is an optimization, so it fails open. A store that cannot answer must not be able
  // to deny every search: the cost of guessing wrong is one extra provider lookup.
  if (!env.DB) return true
  const nowIso = now.toISOString()
  const claimedUntil = new Date(now.getTime() + leaseMs).toISOString()
  try {
    // Upsert rather than update, so a resource claimed for the first time needs no seeded row.
    // The guard on the conflict branch is what makes a held claim reject a second caller.
    const result = await env.DB.prepare(
      `INSERT INTO market_refresh_lease (id, expires_at) VALUES (?, ?)
       ON CONFLICT(id) DO UPDATE SET expires_at = excluded.expires_at
         WHERE market_refresh_lease.expires_at <= ?`,
    ).bind(id, claimedUntil, nowIso).run()
    return result.meta.changes === 1
  } catch (error) {
    console.error('MarketRefreshLeaseUnavailable', errorName(toError(error)))
    return true
  }
}

/** Extend only the claim this holder owns; an expired or superseded holder cannot renew. */
export async function renewMarketRefresh(
  env: AppEnv,
  leaseMs: number,
  claimedAt: Date,
  now: Date,
  id: string,
): Promise<boolean> {
  if (!env.DB) return true
  const result = await env.DB.prepare(
    `UPDATE market_refresh_lease SET expires_at = ?
     WHERE id = ? AND expires_at = ? AND expires_at > ?`,
  ).bind(
    new Date(now.getTime() + leaseMs).toISOString(),
    id,
    new Date(claimedAt.getTime() + leaseMs).toISOString(),
    now.toISOString(),
  ).run()
  return result.meta.changes === 1
}

/**
 * Give back a claim its holder has finished with, so the next caller need not wait out a lease
 * that guards nothing any more. Only the claim this holder made: its own expiry identifies it, so
 * a holder that outlived its lease and was superseded releases nothing of the newer holder's.
 * Deleting is safe because a claim upserts and needs no seeded row. It fails open like the claim:
 * a release that cannot land leaves a lease that still expires on its own.
 */
export async function releaseMarketRefresh(
  env: AppEnv,
  leaseMs: number,
  claimedAt: Date,
  id: string,
): Promise<void> {
  if (!env.DB) return
  const claimedUntil = new Date(claimedAt.getTime() + leaseMs).toISOString()
  try {
    await env.DB.prepare(
      'DELETE FROM market_refresh_lease WHERE id = ? AND expires_at = ?',
    ).bind(id, claimedUntil).run()
  } catch (error) {
    console.error('MarketRefreshLeaseReleaseFailed', errorName(toError(error)))
  }
}

const StoredSessionRowSchema = z.object({
  state: MarketStateSchema,
  observed_at: z.string(),
  opens_at: z.string().nullable().optional(),
  closes_at: z.string().nullable().optional(),
})

type StoredMarketSession = {
  closesAt?: string
  observedAt: string
  opensAt?: string
  state: MarketSnapshot['marketState']
}

export async function readStoredMarketSession(env: AppEnv): Promise<StoredMarketSession | undefined> {
  if (!env.DB) return undefined
  const result = await env.DB.prepare(
    "SELECT state, observed_at, opens_at, closes_at FROM market_session WHERE id = 'equities'",
  ).first()
  if (!result) return undefined
  // An unreadable row is served as no cached session -- the reader falls back to asking the
  // provider -- but never silently: the event says the stored copy was refused.
  const row = StoredSessionRowSchema.safeParse(result)
  if (!row.success) {
    console.warn('MarketSessionRowSkipped')
    return undefined
  }
  return {
    closesAt: row.data.closes_at ?? undefined,
    observedAt: row.data.observed_at,
    opensAt: row.data.opens_at ?? undefined,
    state: row.data.state,
  }
}

export async function persistMarketSession(
  env: AppEnv,
  state: MarketSnapshot['marketState'],
  opensAt: string | undefined,
  closesAt: string | undefined,
  observedAt = new Date(),
): Promise<void> {
  if (!env.DB) return
  await env.DB.prepare(
    `INSERT INTO market_session (id, state, observed_at, opens_at, closes_at) VALUES ('equities', ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       state = excluded.state,
       observed_at = excluded.observed_at,
       opens_at = excluded.opens_at,
       closes_at = excluded.closes_at`,
  ).bind(state, observedAt.toISOString(), opensAt ?? null, closesAt ?? null).run()
}
