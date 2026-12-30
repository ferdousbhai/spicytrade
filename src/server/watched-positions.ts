import { z } from 'zod'

import { marketDate } from '../domain/catalyst'
import { equitySymbolFromModelText } from '../domain/instrument'
import { type JsonValue } from '../domain/json-payload'
import {
  MAX_WATCHED_POSITIONS,
  positionLabel,
  type PositionAlert,
  PositionAlertSchema,
  WatchedContractSchema,
  WatchedDateSchema,
  type WatchedPosition,
  WatchedPositionSchema,
  WatchPositionSchema,
} from '../domain/watched-position'
import { CallerVisibleError } from './caller-visible-error'

/** Every statement here is scoped by `user_id`: another member's id resolves to nothing. */

type PositionRow = {
  checked_at: string | null
  contract_json: string | null
  dates_json: string
  entry_price: number
  filings_checked_at: string | null
  id: string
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

  const { data } = contract
  const key = data ? [data.expiry, data.optionType, data.strike, data.shortStrike ?? ''].join(':') : 'shares'
  const at = now.toISOString()
  // The count is checked in the statement that writes, so two agents cannot both take the last place.
  const row = await db.prepare(
    `INSERT INTO watched_positions
       (id, user_id, symbol, position_key, contract_json, entry_price, reason, proves_wrong, dates_json, watched_since, updated_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11
      WHERE (SELECT count(*) FROM watched_positions WHERE user_id = ?2) < ?12
         OR EXISTS (SELECT 1 FROM watched_positions WHERE user_id = ?2 AND symbol = ?3 AND position_key = ?4)
     ON CONFLICT (user_id, symbol, position_key) DO UPDATE SET
       entry_price = excluded.entry_price, reason = excluded.reason, proves_wrong = excluded.proves_wrong,
       dates_json = excluded.dates_json, updated_at = excluded.updated_at
     RETURNING id`,
  ).bind(
    crypto.randomUUID(), userId, symbol, key, data ? JSON.stringify(data) : null, input.entryPrice,
    reason, provesWrong, JSON.stringify(dates.data), marketDate(now), at, MAX_WATCHED_POSITIONS,
  ).first<{ id: string }>()
  if (!row) throw new CallerVisibleError(`You are already watching ${MAX_WATCHED_POSITIONS} positions. Remove one first.`)
  return { id: row.id, position: positionLabel({ contract: data, symbol }), symbol }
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
