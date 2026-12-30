import { type Catalyst, distinctCatalysts, marketDate } from '../domain/catalyst'
import { formatMarketPrice, formatSignedMarketMetric } from '../domain/display-format'
import { addDays } from '../domain/iso-date'
import { errorName, toError } from '../domain/failure'
import { type SecFilingItem } from '../domain/fundamentals'
import { CONNECT_URL } from '../domain/site'
import { type PositionAlert, positionLabel, type WatchedPosition } from '../domain/watched-position'
import { calendarDaysBetween } from '../domain/expected-move'
import { readUpcomingCatalysts } from './catalysts'
import { type AppEnv } from './env'
import { readOrRefreshSecFilings } from './sec-edgar'
import { isBillingOwnerEmail, isProSubscriptionStatus } from './stripe-billing'
import { noteSymbolAttention } from './symbol-attention'
import { positionFromRow } from './watched-positions'
import { positionAlertEmail } from './position-alert-email'
import { readLatestYahooCloses, type YahooDailySummary } from './yahoo-daily-candles'

/*
 * The watch behind Pro. It reports dated public facts (SEC filings, catalysts, user dates,
 * expiry, and optional Yahoo Finance EOD close/move thresholds) beside the member's own reason
 * for holding, and never says what to do about them: judging a fact against the reason is the
 * member's, with their agent. It never reads a tastytrade quote.
 */

/** A trading week's notice before a dated event. */
const EVENT_NOTICE_DAYS = 7
/** Warnings before expiry: a month out, while there is time value to act on, and the final week. */
const EXPIRY_NOTICE_DAYS = [30, 7] as const

/** Every kind but insider: a large company files Form 4s weekly, and they would bury the rest. */
const ALERTED_FILINGS: ReadonlySet<SecFilingItem['category']> = new Set(['activist', 'dilution', 'event', 'periodic'])

type FoundAlert = Pick<PositionAlert, 'eventDate' | 'kind' | 'sourceUrl' | 'title'> & { key: string }

const inDays = (days: number) => (days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`)

/** What is worth telling the member today. Pure, and repeatable: the key makes a fact alert once. */
export function findPositionAlerts(
  position: Pick<WatchedPosition, 'contract' | 'dates' | 'movePercent' | 'priceAbove' | 'priceBelow' | 'symbol' | 'watchedSince'>,
  filings: readonly SecFilingItem[],
  catalysts: readonly Catalyst[],
  now: Date,
  close?: YahooDailySummary,
): FoundAlert[] {
  const today = marketDate(now)
  const { contract } = position
  // An expired contract is over, so nothing about it is news.
  if (contract && contract.expiry < today) return []
  const horizon = addDays(today, EVENT_NOTICE_DAYS)
  const found: FoundAlert[] = []
  for (const filing of filings) {
    if (!ALERTED_FILINGS.has(filing.category) || filing.filingDate < position.watchedSince) continue
    found.push({
      eventDate: filing.filingDate,
      key: `filing:${filing.accessionNumber}`,
      kind: 'filing',
      sourceUrl: filing.url,
      title: `${position.symbol} filed ${filing.form}${filing.description ? `: ${filing.description}` : ''}`,
    })
  }
  for (const event of distinctCatalysts(catalysts.filter(({ symbol }) => symbol === position.symbol))) {
    if (event.date < today || event.date > horizon) continue
    found.push({
      eventDate: event.date,
      key: `catalyst:${event.kind}:${event.date}`,
      kind: 'catalyst',
      sourceUrl: event.sourceUrl,
      title: `${event.title} (${event.confidence} ${event.date})`,
    })
  }
  for (const { date, label } of position.dates) {
    if (date < today || date > horizon) continue
    found.push({ eventDate: date, key: `date:${date}:${label}`, kind: 'date', title: `${label} (${date})` })
  }
  if (contract) {
    // Both are parsed dates, so the difference is always a number.
    const left = calendarDaysBetween(today, contract.expiry) ?? 0
    // Only the closest threshold reached, so a contract recorded in its last week warns once.
    const notice = EXPIRY_NOTICE_DAYS.filter((days) => left <= days).at(-1)
    if (notice !== undefined) {
      found.push({
        eventDate: contract.expiry, key: `expiry:${notice}`, kind: 'expiry',
        title: `${positionLabel(position)} expires ${inDays(left)}`,
      })
    }
  }
  if (close && close.asOf >= position.watchedSince) {
    if (position.priceAbove !== undefined && close.close >= position.priceAbove) {
      found.push({
        eventDate: close.asOf,
        key: `price:above:${position.priceAbove}`,
        kind: 'price',
        title: `${position.symbol} closed at ${formatMarketPrice(close.close)} (at or above ${formatMarketPrice(position.priceAbove)} target)`,
      })
    }
    if (position.priceBelow !== undefined && close.close <= position.priceBelow) {
      found.push({
        eventDate: close.asOf,
        key: `price:below:${position.priceBelow}`,
        kind: 'price',
        title: `${position.symbol} closed at ${formatMarketPrice(close.close)} (at or below ${formatMarketPrice(position.priceBelow)} floor)`,
      })
    }
    if (position.movePercent !== undefined && close.changePercent !== undefined && Math.abs(close.changePercent) >= position.movePercent) {
      found.push({
        eventDate: close.asOf,
        key: `price:move:${close.asOf}`,
        kind: 'price',
        title: `${position.symbol} moved ${formatSignedMarketMetric(close.changePercent, '%')} to ${formatMarketPrice(close.close)} close (≥${position.movePercent}% threshold)`,
      })
    }
  }
  return found
}

type MonitoredRow = Parameters<typeof positionFromRow>[0] & {
  email: string
  email_verified: number
  subscription_status: string | null
  user_id: string
}

export type PositionMonitorResult = { alertCount: number; emailCount: number; positionCount: number }

/** Check every paying member's positions, store what is new, and email it. */
export async function monitorPositions(
  env: AppEnv,
  now = new Date(),
  readFilings: typeof readOrRefreshSecFilings = readOrRefreshSecFilings,
  noteAttention: typeof noteSymbolAttention = noteSymbolAttention,
  readCloses: typeof readLatestYahooCloses = readLatestYahooCloses,
): Promise<PositionMonitorResult> {
  const { DB: db } = env
  if (!db) throw new Error('PositionMonitor:store-unavailable')
  const stored = await db.prepare(
    `SELECT p.*, u.email AS email, u."emailVerified" AS email_verified, s.status AS subscription_status
       FROM watched_positions p
       JOIN "user" u ON u.id = p.user_id
       LEFT JOIN member_subscriptions s ON s.user_id = p.user_id
      ORDER BY p.user_id, p.symbol`,
  ).all<MonitoredRow>()
  // A lapsed member's positions stay theirs to read and delete, but are not watched.
  const rows = stored.results.filter((row) => (
    isBillingOwnerEmail(row.email, env) || (row.subscription_status !== null && isProSubscriptionStatus(row.subscription_status))
  ))
  const symbols = [...new Set(rows.map(({ symbol }) => symbol))]
  const priceSymbols = [...new Set(
    rows
      .filter((row) => row.price_above != null || row.price_below != null || row.move_percent != null)
      .map(({ symbol }) => symbol),
  )]
  const [catalysts, closes] = await Promise.all([
    readUpcomingCatalysts(env, symbols, now),
    priceSymbols.length ? readCloses(db, priceSymbols, now) : Promise.resolve(new Map<string, YahooDailySummary>()),
  ])
  const at = now.toISOString()
  let alertCount = 0
  // One symbol at a time, which keeps this under the SEC's published request rate.
  for (const symbol of symbols) {
    const filings = await readFilings(db, symbol, now)
    const symbolClose = closes.get(symbol)
    for (const row of rows.filter((candidate) => candidate.symbol === symbol)) {
      const alerts = findPositionAlerts(positionFromRow(row, []), filings.data?.filings ?? [], catalysts, now, symbolClose)
      const results = await db.batch([
        ...alerts.map((alert) => db.prepare(
          `INSERT INTO position_alerts (position_id, alert_key, kind, title, event_date, source_url, created_at)
           SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM watched_positions WHERE id = ?)
           ON CONFLICT DO NOTHING`,
        ).bind(row.id, alert.key, alert.kind, alert.title, alert.eventDate, alert.sourceUrl ?? null, at, row.id)),
        // A read that failed leaves the older filings date standing, so its age stays visible.
        db.prepare('UPDATE watched_positions SET checked_at = ?, filings_checked_at = coalesce(?, filings_checked_at) WHERE id = ?')
          .bind(at, filings.data ? filings.fetchedAt : null, row.id),
      ])
      alertCount += results.slice(0, -1).reduce((sum, result) => sum + result.meta.changes, 0)
    }
  }
  const emailCount = await emailNewAlerts(env, db, rows, now)
  // Last, because a web search is slow: what it finds is in the calendar for the next check. Its
  // own receipts and budget decide how many of these names are searched.
  await noteAttention(env, { symbols })
  return { alertCount, emailCount, positionCount: rows.length }
}

type PendingAlertRow = { alert_key: string; position_id: string; source_url: string | null; title: string }

/**
 * One message per member for everything not yet sent. An alert is marked after the send, so one
 * that fails is tried again on the next check; a crash in between can repeat a message, never lose it.
 */
async function emailNewAlerts(env: AppEnv, db: D1Database, rows: readonly MonitoredRow[], now: Date): Promise<number> {
  if (!env.EMAIL) {
    console.error('PositionAlertEmailUnconfigured')
    return 0
  }
  let sent = 0
  for (const userId of new Set(rows.map((row) => row.user_id))) {
    const own = rows.filter((row) => row.user_id === userId)
    const [{ email, email_verified: verified }] = own
    if (!verified) continue
    const pending = await db.prepare(
      `SELECT a.alert_key, a.position_id, a.source_url, a.title
         FROM position_alerts a JOIN watched_positions p ON p.id = a.position_id
        WHERE p.user_id = ? AND a.emailed_at IS NULL AND a.dismissed_at IS NULL
        ORDER BY a.event_date, a.alert_key`,
    ).bind(userId).all<PendingAlertRow>()
    if (!pending.results.length) continue
    const sections = own.flatMap((row) => {
      const alerts = pending.results.filter((alert) => alert.position_id === row.id)
      return alerts.length ? [{ alerts, position: positionFromRow(row, []) }] : []
    })
    try {
      await env.EMAIL.send({ ...positionAlertEmail(sections, CONNECT_URL), to: email })
      await db.batch(pending.results.map((alert) => db.prepare(
        'UPDATE position_alerts SET emailed_at = ? WHERE position_id = ? AND alert_key = ?',
      ).bind(now.toISOString(), alert.position_id, alert.alert_key)))
      sent += 1
    } catch (cause) {
      console.error('PositionAlertEmailFailed', errorName(toError(cause)))
    }
  }
  return sent
}
