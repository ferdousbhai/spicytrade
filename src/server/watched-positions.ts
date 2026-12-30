import { z } from 'zod'

import { marketDate } from '../domain/catalyst'
import { errorName, toError } from '../domain/failure'
import { equitySymbolFromModelText } from '../domain/instrument'
import { type JsonValue } from '../domain/json-payload'
import {
  MAX_WATCHED_POSITIONS,
  positionLabel,
  type PositionAlert,
  PositionAlertSchema,
  RemoveWatchedPositionSchema,
  WatchedContractSchema,
  WatchedDateSchema,
  type WatchedPosition,
  WatchedPositionSchema,
  type WatchedPositions,
  WatchPositionSchema,
} from '../domain/watched-position'
import { CallerVisibleError } from './caller-visible-error'
import { type AppEnv } from './env'
import { authenticateRequest, type IdentityReader, jsonNoStore } from './http'
import { internalWatchlistWriter } from './internal-watchlist'
import { readMemberEntitlement } from './stripe-billing'

/** Every statement here is scoped by `user_id`: another member's id resolves to nothing. */

type PositionRow = {
  checked_at: string | null
  contract_json: string | null
  dates_json: string
  entry_price: number
  filings_checked_at: string | null
  id: string
  move_percent?: number | null
  price_above?: number | null
  price_below?: number | null
  proves_wrong: string
  reason: string
  symbol: string
  watched_since: string
}
type AlertRow = {
  alert_key: string
  created_at: string
  event_date: string
  kind: string
  position_id: string
  source_url: string | null
  title: string
}

export function alertFromRow(row: AlertRow): PositionAlert {
  return PositionAlertSchema.parse({
    createdAt: row.created_at,
    eventDate: row.event_date,
    id: `${row.position_id}/${row.alert_key}`,
    kind: row.kind,
    sourceUrl: row.source_url ?? undefined,
    title: row.title,
  })
}

export function positionFromRow(row: PositionRow, alerts: PositionAlert[]): WatchedPosition {
  return WatchedPositionSchema.parse({
    alerts,
    checkedAt: row.checked_at,
    contract: row.contract_json === null ? undefined : JSON.parse(row.contract_json),
    dates: JSON.parse(row.dates_json),
    entryPrice: row.entry_price,
    filingsCheckedAt: row.filings_checked_at,
    id: row.id,
    movePercent: row.move_percent ?? undefined,
    priceAbove: row.price_above ?? undefined,
    priceBelow: row.price_below ?? undefined,
    provesWrong: row.proves_wrong,
    reason: row.reason,
    symbol: row.symbol,
    watchedSince: row.watched_since,
  })
}

/** The member's positions with their open alerts, those with news first. */
export async function readWatchedPositions(db: D1Database, userId: string): Promise<WatchedPosition[]> {
  const [positions, alerts] = await Promise.all([
    db.prepare('SELECT * FROM watched_positions WHERE user_id = ? ORDER BY symbol, position_key')
      .bind(userId).all<PositionRow>(),
    db.prepare(
      `SELECT a.* FROM position_alerts a JOIN watched_positions p ON p.id = a.position_id
        WHERE p.user_id = ? AND a.dismissed_at IS NULL
        ORDER BY a.event_date, a.alert_key`,
    ).bind(userId).all<AlertRow>(),
  ])
  return positions.results
    .map((row) => positionFromRow(row, alerts.results.filter((alert) => alert.position_id === row.id).map(alertFromRow)))
    .sort((left, right) => Number(right.alerts.length > 0) - Number(left.alerts.length > 0))
}

/** Record a position, or edit the one already recorded for that contract. */
export async function watchPosition(
  db: D1Database,
  userId: string,
  untrusted: JsonValue,
  now = new Date(),
): Promise<{ id: string; position: string; symbol: string }> {
  const input = WatchPositionSchema.parse(untrusted)
  const symbol = equitySymbolFromModelText(input.symbol)
  if (symbol === undefined) throw new CallerVisibleError('symbol is not a ticker.')
  const contract = WatchedContractSchema.optional().safeParse(input.contract)
  if (!contract.success) throw new CallerVisibleError('contract.expiry is not a real date.')
  if (contract.data && contract.data.expiry < marketDate(now)) throw new CallerVisibleError('That contract has already expired.')
  const dates = z.array(WatchedDateSchema).safeParse(input.dates ?? [])
  if (!dates.success) throw new CallerVisibleError('dates needs a real date and a label for each entry.')
  const reason = input.reason.trim()
  const provesWrong = input.provesWrong.trim()
  if (!reason || !provesWrong) throw new CallerVisibleError('reason and provesWrong cannot be blank.')
  if (input.priceAbove !== undefined && input.priceBelow !== undefined && input.priceBelow >= input.priceAbove) {
    throw new CallerVisibleError('priceBelow must be lower than priceAbove.')
  }

  const { data } = contract
  const key = data ? [data.expiry, data.optionType, data.strike, data.shortStrike ?? ''].join(':') : 'shares'
  const at = now.toISOString()
  // The count is checked in the statement that writes, so two agents cannot both take the last place.
  const row = await db.prepare(
    `INSERT INTO watched_positions
       (id, user_id, symbol, position_key, contract_json, entry_price, reason, proves_wrong, dates_json, watched_since, updated_at, price_above, price_below, move_percent)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?14, ?15, ?16
      WHERE (SELECT count(*) FROM watched_positions WHERE user_id = ?2) < ?12
         OR EXISTS (SELECT 1 FROM watched_positions WHERE user_id = ?2 AND symbol = ?3 AND position_key = ?4)
     ON CONFLICT (user_id, symbol, position_key) DO UPDATE SET
       entry_price = excluded.entry_price, reason = excluded.reason, proves_wrong = excluded.proves_wrong,
       dates_json = CASE WHEN ?13 THEN excluded.dates_json ELSE dates_json END,
       price_above = excluded.price_above, price_below = excluded.price_below, move_percent = excluded.move_percent,
       updated_at = excluded.updated_at
     RETURNING id`,
  ).bind(
    crypto.randomUUID(), userId, symbol, key, data ? JSON.stringify(data) : null, input.entryPrice,
    reason, provesWrong, JSON.stringify(dates.data), marketDate(now), at, MAX_WATCHED_POSITIONS,
    // The website's form has no dates, so an edit there must not drop the ones an agent saved.
    input.dates === undefined ? 0 : 1,
    input.priceAbove ?? null, input.priceBelow ?? null, input.movePercent ?? null,
  ).first<{ id: string }>()
  if (!row) throw new CallerVisibleError(`You are already watching ${MAX_WATCHED_POSITIONS} positions. Remove one first.`)
  return { id: row.id, position: positionLabel({ contract: data, symbol }), symbol }
}

/** Watch a position and track its symbol, since only a tracked name is searched for catalysts. */
export async function watchTrackedPosition(env: AppEnv, db: D1Database, userId: string, untrusted: JsonValue) {
  const watched = await watchPosition(db, userId, untrusted)
  // The shared list never says who added a name.
  await internalWatchlistWriter().ensureSymbols(env, [watched.symbol], 'agent-discussion')
  return watched
}

/** Deletes the position and its alerts for good. False when the member has no such position. */
export async function removeWatchedPosition(db: D1Database, userId: string, id: string): Promise<boolean> {
  const result = await db.prepare('DELETE FROM watched_positions WHERE id = ? AND user_id = ?').bind(id, userId).run()
  return result.meta.changes > 0
}

export async function dismissPositionAlert(db: D1Database, userId: string, id: string, now = new Date()): Promise<boolean> {
  const slash = id.indexOf('/')
  const result = await db.prepare(
    `UPDATE position_alerts SET dismissed_at = coalesce(dismissed_at, ?)
      WHERE position_id = ? AND alert_key = ?
        AND position_id IN (SELECT id FROM watched_positions WHERE user_id = ?)`,
  ).bind(now.toISOString(), id.slice(0, Math.max(slash, 0)), id.slice(slash + 1), userId).run()
  return result.meta.changes > 0
}

const unavailable = () => jsonNoStore({ error: 'Watched positions are unavailable right now. Try again in a minute.' }, { status: 503 })

/**
 * The website's view of the same store. Reading and deleting are open to every signed-in member,
 * so what someone saved stays theirs after a plan lapses; adding needs Pro.
 */
export async function handleWatchedPositionsRequest(
  request: Request,
  env: AppEnv,
  readIdentity?: IdentityReader,
): Promise<Response> {
  const authenticated = await authenticateRequest(request, env, request.method !== 'GET', readIdentity)
  if ('response' in authenticated) return authenticated.response
  const { DB: db } = env
  if (!db) return unavailable()
  const { email, id: userId } = authenticated.identity
  try {
    const canWatch = (await readMemberEntitlement(env, { email, userId })).tier === 'pro'
    if (request.method === 'POST') {
      if (!canWatch) return jsonNoStore({ error: 'Watching positions is part of SpicyTrade Pro.' }, { status: 403 })
      const parsed = WatchPositionSchema.safeParse(await request.json().catch(() => null))
      if (!parsed.success) return jsonNoStore({ error: 'Check the ticker, contract, and prices.' }, { status: 400 })
      await watchTrackedPosition(env, db, userId, parsed.data)
    } else if (request.method === 'DELETE') {
      const parsed = RemoveWatchedPositionSchema.safeParse(await request.json().catch(() => null))
      if (!parsed.success) return jsonNoStore({ error: 'Invalid position' }, { status: 400 })
      // Already gone is what was asked for, so a repeat answers with the list as it stands.
      await removeWatchedPosition(db, userId, parsed.data.id)
    }
    return jsonNoStore({ canWatch, positions: await readWatchedPositions(db, userId) } satisfies WatchedPositions)
  } catch (error) {
    if (error instanceof CallerVisibleError) return jsonNoStore({ error: error.message }, { status: 400 })
    console.error('WatchedPositionsRequestFailed', errorName(toError(error)))
    return unavailable()
  }
}
