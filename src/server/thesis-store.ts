import { z } from 'zod'

import { type DailyBrief, DailyBriefSchema } from '../domain/brief'
import { CandlePointSchema, candleUtcDate, MAX_YEAR_CANDLES } from '../domain/candle'
import { marketDate } from '../domain/catalyst'
import { calendarDaysBetween } from '../domain/expected-move'
import { EquitySymbolSchema } from '../domain/instrument'
import { addDays } from '../domain/iso-date'
import { isAfterCashClose } from '../domain/market'
import {
  PublicThesesResponseSchema,
  ThesisSchema,
  ThesisSlugSchema,
  ThesisUpdateSchema,
  WATCHING_STALE_DAYS,
  WatchingSetupSchema,
  thesisSlug,
  thesisUpdateId,
  type PublicThesesResponse,
  type Thesis,
  type ThesisStatus,
  type ThesisUpdate,
  type ThesisWithUpdates,
  type WatchingSetup,
} from '../domain/thesis'

/*
 * Durable thesis store backed by D1 (`theses`, `thesis_updates`, `watching_setups`).
 *
 * Every public read omits `created_by_user_id` at the SQL boundary, keeping member identity
 * server-side even once member DD authoring opens. Every row is re-parsed through Zod on read.
 * All public read functions execute only `SELECT` statements so SSR pages and sitemaps remain
 * strictly read-only.
 */

const THESIS_SELECT_COLUMNS = `
  id, symbol, author_kind AS "authorKind", byline, status, direction, trade, horizon, variant,
  kill_switch AS "killSwitch", thesis_markdown AS "thesisMarkdown", model,
  opened_date AS "openedDate", opened_at AS "openedAt",
  entry_price AS "entryPrice", entry_spy_price AS "entrySpyPrice",
  closed_date AS "closedDate", closed_at AS "closedAt",
  exit_price AS "exitPrice", exit_spy_price AS "exitSpyPrice",
  close_reason AS "closeReason", last_reviewed_date AS "lastReviewedDate",
  source_brief_id AS "sourceBriefId"
`

const THESIS_UPDATE_SELECT_COLUMNS = `
  id, thesis_id AS "thesisId", market_date AS "marketDate", recorded_at AS "recordedAt",
  kind, note, trade, underlying_price AS "underlyingPrice", spy_price AS "spyPrice",
  source_brief_id AS "sourceBriefId"
`

const WATCHING_SETUP_SELECT_COLUMNS = `
  symbol, direction, thesis, trigger_text AS trigger,
  first_watched_date AS "firstWatchedDate", last_watched_date AS "lastWatchedDate",
  status, promoted_thesis_id AS "promotedThesisId", source_brief_id AS "sourceBriefId"
`

const StoredClosesSchema = z.array(CandlePointSchema).max(MAX_YEAR_CANDLES)
const CandleRowSchema = z.object({ as_of: z.string(), closes_json: z.string(), symbol: z.string() })
const QuoteRowSchema = z.object({ price: z.number(), symbol: z.string() })
const IdRowSchema = z.object({ id: z.string() })
const CountRowSchema = z.object({ count: z.number() })
const BriefPayloadRowSchema = z.object({ payload_json: z.string() })
const LatestBriefIdRowSchema = z.object({ id: z.string() })

/** Max calendar days to look back in `year_candles` when matching a market date's close (covers 3-day holiday weekends). */
const CANDLE_LOOKBACK_MAX_DAYS = 4

/**
 * The last session whose official close existed when a brief was published. A brief for a market
 * date is usually written before that day's open, so that day's own close is a price nobody could
 * have traded at from the brief and must never become its entry.
 */
function lastSettledDate(targetDate: string, publishedAt: Date): string {
  const publishedDay = marketDate(publishedAt)
  const settled = publishedDay > targetDate || (publishedDay === targetDate && isAfterCashClose(publishedAt))
  let day = settled ? targetDate : addDays(targetDate, -1)
  while ([0, 6].includes(new Date(`${day}T00:00:00.000Z`).getUTCDay())) day = addDays(day, -1)
  return day
}

/**
 * Looks up the last settled close before publication from `year_candles` (and, ONLY when
 * `targetDate` is today's New York market date and no usable close is stored, falls back to
 * `tastytrade_market_quotes`). Never attaches today's live quote to a past market date. The candle
 * job stamps `as_of` every weekday, holidays included, so a row stamped before the settled date
 * missed a refresh: its newest close is stale, and no price is recorded rather than that one.
 */
async function resolvePricesForDate(
  db: D1Database,
  symbols: readonly string[],
  targetDate: string,
  publishedAt: Date,
  now: Date,
): Promise<Map<string, number>> {
  const unique = [...new Set(symbols)]
  const resolved = new Map<string, number>()
  if (!unique.length) return resolved

  const settledDate = lastSettledDate(targetDate, publishedAt)
  const symbolsJson = JSON.stringify(unique)
  const candles = await db.prepare(
    `SELECT symbol, as_of, closes_json FROM year_candles WHERE symbol IN (SELECT value FROM json_each(?))`,
  ).bind(symbolsJson).all()
  for (const raw of candles.results ?? []) {
    const row = CandleRowSchema.safeParse(raw)
    if (!row.success || row.data.as_of < settledDate) continue
    let parsedCloses
    try {
      parsedCloses = StoredClosesSchema.safeParse(JSON.parse(row.data.closes_json))
    } catch {
      continue
    }
    if (!parsedCloses.success) continue
    // Find the latest daily close on or before `settledDate` within a holiday-weekend tolerance.
    let bestClose: number | undefined
    let bestDate: string | undefined
    for (const point of parsedCloses.data) {
      const pointDay = candleUtcDate(point.time)
      if (pointDay > settledDate) continue
      const gap = calendarDaysBetween(pointDay, settledDate)
      if (gap === undefined || gap > CANDLE_LOOKBACK_MAX_DAYS) continue
      if (bestDate === undefined || pointDay >= bestDate) {
        bestDate = pointDay
        bestClose = point.close
      }
    }
    if (bestClose !== undefined && bestClose > 0) {
      resolved.set(row.data.symbol, Math.round(bestClose * 100) / 100)
    }
  }

  // Only fill missing symbols from current quotes when publishing for today's live market date.
  const remaining = unique.filter((symbol) => !resolved.has(symbol))
  if (remaining.length > 0 && targetDate === marketDate(now)) {
    const quotes = await db.prepare(
      `SELECT symbol, price FROM tastytrade_market_quotes WHERE symbol IN (SELECT value FROM json_each(?))`,
    ).bind(JSON.stringify(remaining)).all()
    for (const raw of quotes.results ?? []) {
      const row = QuoteRowSchema.safeParse(raw)
      if (row.success && row.data.price > 0) {
        resolved.set(row.data.symbol, Math.round(row.data.price * 100) / 100)
      }
    }
  }

  return resolved
}

async function findTargetThesesForSymbol(
  db: D1Database,
  symbol: string,
  marketDay: string,
): Promise<string[]> {
  // Match every currently active thesis for this symbol, plus any thesis already closed/expired
  // on this exact market date so a retried publish updates it cleanly instead of skipping it.
  const rows = await db.prepare(
    `SELECT id FROM theses
     WHERE symbol = ?
       AND (status = 'active' OR closed_date = ?)
     ORDER BY opened_date DESC, id ASC`,
  ).bind(symbol, marketDay).all()
  return IdRowSchema.array().parse(rows.results ?? []).map((row) => row.id)
}

/**
 * Synchronizes `theses`, `thesis_updates`, and `watching_setups` from one published `DailyBrief`.
 *
 * Idempotent on `(brief.marketDate, symbol)`: republishing the same market date updates the same
 * thesis/update rows in place rather than duplicating entries.
 */
export async function syncThesesFromBrief(
  db: D1Database,
  brief: DailyBrief,
  now = new Date(),
): Promise<void> {
  const neededPriceSymbols = new Set<string>(['SPY'])
  for (const rec of brief.recommendations) {
    if (rec.underlyingPrice === undefined) neededPriceSymbols.add(rec.symbol)
  }
  for (const exp of brief.expired ?? []) {
    if (exp.underlyingPrice === undefined) neededPriceSymbols.add(exp.symbol)
  }
  for (const rev of brief.reviewed ?? []) {
    if (rev.decision === 'hold') neededPriceSymbols.add(rev.symbol)
  }
  const fallbackPrices = await resolvePricesForDate(db, [...neededPriceSymbols], brief.marketDate, new Date(brief.publishedAt), now)
  const spyPrice = brief.spyPrice ?? fallbackPrices.get('SPY') ?? null

  const statements: D1PreparedStatement[] = []

  // 1. Expired option theses.
  for (const expired of brief.expired ?? []) {
    const targets = await findTargetThesesForSymbol(db, expired.symbol, brief.marketDate)
    const exitPrice = expired.underlyingPrice ?? fallbackPrices.get(expired.symbol) ?? null
    for (const thesisId of targets) {
      statements.push(
        db.prepare(
          `UPDATE theses
           SET status = 'expired',
               closed_date = ?,
               closed_at = ?,
               exit_price = COALESCE(?, exit_price),
               exit_spy_price = COALESCE(?, exit_spy_price),
               close_reason = ?,
               last_reviewed_date = CASE WHEN last_reviewed_date < ? THEN ? ELSE last_reviewed_date END
           WHERE id = ?`,
        ).bind(
          brief.marketDate, brief.publishedAt, exitPrice, spyPrice,
          expired.reason, brief.marketDate, brief.marketDate, thesisId,
        ),
        db.prepare(
          `INSERT INTO thesis_updates
            (id, thesis_id, market_date, recorded_at, kind, note, trade, underlying_price, spy_price, source_brief_id)
           VALUES (?, ?, ?, ?, 'expired', ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
            recorded_at = excluded.recorded_at,
            note = excluded.note,
            trade = excluded.trade,
            underlying_price = COALESCE(excluded.underlying_price, thesis_updates.underlying_price),
            spy_price = COALESCE(excluded.spy_price, thesis_updates.spy_price),
            source_brief_id = excluded.source_brief_id`,
        ).bind(
          thesisUpdateId(thesisId, brief.marketDate, 'expired'),
          thesisId, brief.marketDate, brief.publishedAt, expired.reason, expired.trade,
          exitPrice, spyPrice, brief.id,
        ),
      )
    }
  }

  // 2. Opens and active closes from `recommendations`.
  const openedSymbols = new Set<string>()
  for (const rec of brief.recommendations) {
    const action = rec.action ?? (rec.direction === undefined ? 'close' : 'open')
    const price = rec.underlyingPrice ?? fallbackPrices.get(rec.symbol) ?? null

    if (action === 'close') {
      const targets = await findTargetThesesForSymbol(db, rec.symbol, brief.marketDate)
      for (const thesisId of targets) {
        statements.push(
          db.prepare(
            `UPDATE theses
             SET status = 'closed',
                 closed_date = ?,
                 closed_at = ?,
                 exit_price = COALESCE(?, exit_price),
                 exit_spy_price = COALESCE(?, exit_spy_price),
                 close_reason = ?,
                 last_reviewed_date = CASE WHEN last_reviewed_date < ? THEN ? ELSE last_reviewed_date END
             WHERE id = ?`,
          ).bind(
            brief.marketDate, brief.publishedAt, price, spyPrice,
            rec.thesis, brief.marketDate, brief.marketDate, thesisId,
          ),
          db.prepare(
            `INSERT INTO thesis_updates
              (id, thesis_id, market_date, recorded_at, kind, note, trade, underlying_price, spy_price, source_brief_id)
             VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
              recorded_at = excluded.recorded_at,
              note = excluded.note,
              trade = excluded.trade,
              underlying_price = COALESCE(excluded.underlying_price, thesis_updates.underlying_price),
              spy_price = COALESCE(excluded.spy_price, thesis_updates.spy_price),
              source_brief_id = excluded.source_brief_id`,
          ).bind(
            thesisUpdateId(thesisId, brief.marketDate, 'closed'),
            thesisId, brief.marketDate, brief.publishedAt, rec.thesis, rec.trade,
            price, spyPrice, brief.id,
          ),
        )
      }
      continue
    }

    // Opening a thesis.
    openedSymbols.add(rec.symbol)
    const id = thesisSlug(rec.symbol, brief.marketDate)
    const direction = rec.direction ?? 'neutral'
    const openNote = rec.variant ?? rec.trade
    statements.push(
      db.prepare(
        `INSERT INTO theses (
          id, symbol, author_kind, byline, created_by_user_id, status, direction, trade,
          horizon, variant, kill_switch, thesis_markdown, model,
          opened_date, opened_at, entry_price, entry_spy_price,
          last_reviewed_date, source_brief_id
        ) VALUES (?, ?, 'house', NULL, NULL, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          direction = excluded.direction,
          trade = excluded.trade,
          horizon = excluded.horizon,
          variant = excluded.variant,
          kill_switch = excluded.kill_switch,
          thesis_markdown = excluded.thesis_markdown,
          model = excluded.model,
          opened_at = excluded.opened_at,
          entry_price = COALESCE(excluded.entry_price, theses.entry_price),
          entry_spy_price = COALESCE(excluded.entry_spy_price, theses.entry_spy_price),
          last_reviewed_date = CASE WHEN theses.last_reviewed_date < excluded.last_reviewed_date THEN excluded.last_reviewed_date ELSE theses.last_reviewed_date END,
          source_brief_id = excluded.source_brief_id`,
      ).bind(
        id, rec.symbol, direction, rec.trade,
        rec.horizon ?? null, rec.variant ?? null, rec.killSwitch ?? null, rec.thesis, brief.model,
        brief.marketDate, brief.publishedAt, price, spyPrice,
        brief.marketDate, brief.id,
      ),
      db.prepare(
        `INSERT INTO thesis_updates
          (id, thesis_id, market_date, recorded_at, kind, note, trade, underlying_price, spy_price, source_brief_id)
         VALUES (?, ?, ?, ?, 'opened', ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
          recorded_at = excluded.recorded_at,
          note = excluded.note,
          trade = excluded.trade,
          underlying_price = COALESCE(excluded.underlying_price, thesis_updates.underlying_price),
          spy_price = COALESCE(excluded.spy_price, thesis_updates.spy_price),
          source_brief_id = excluded.source_brief_id`,
      ).bind(
        thesisUpdateId(id, brief.marketDate, 'opened'),
        id, brief.marketDate, brief.publishedAt, openNote, rec.trade,
        price, spyPrice, brief.id,
      ),
      db.prepare(
        `UPDATE watching_setups
         SET status = 'promoted', promoted_thesis_id = ?, last_watched_date = ?, source_brief_id = ?
         WHERE symbol = ? AND status = 'watching'`,
      ).bind(id, brief.marketDate, brief.id, rec.symbol),
    )
  }

  // 3. Reviews: `hold` appends a monitoring log on the active thesis; `pass` retires any stale watch setup.
  const watchedToday = new Set((brief.watching ?? []).map((entry) => entry.symbol))
  for (const review of brief.reviewed ?? []) {
    if (review.decision === 'hold') {
      const active = await db.prepare(
        `SELECT id FROM theses
         WHERE symbol = ? AND opened_date <= ? AND (status = 'active' OR closed_date > ?)
         ORDER BY opened_date DESC, id ASC
         LIMIT 1`,
      ).bind(review.symbol, brief.marketDate, brief.marketDate).first()
      const parsed = active ? IdRowSchema.safeParse(active).data : undefined
      if (parsed) {
        const price = fallbackPrices.get(review.symbol) ?? null
        statements.push(
          db.prepare(
            `INSERT INTO thesis_updates
              (id, thesis_id, market_date, recorded_at, kind, note, trade, underlying_price, spy_price, source_brief_id)
             VALUES (?, ?, ?, ?, 'hold', ?, NULL, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
              recorded_at = excluded.recorded_at,
              note = excluded.note,
              underlying_price = COALESCE(excluded.underlying_price, thesis_updates.underlying_price),
              spy_price = COALESCE(excluded.spy_price, thesis_updates.spy_price),
              source_brief_id = excluded.source_brief_id`,
          ).bind(
            thesisUpdateId(parsed.id, brief.marketDate, 'hold'),
            parsed.id, brief.marketDate, brief.publishedAt, review.reason,
            price, spyPrice, brief.id,
          ),
          db.prepare(
            `UPDATE theses
             SET last_reviewed_date = CASE WHEN last_reviewed_date < ? THEN ? ELSE last_reviewed_date END
             WHERE id = ?`,
          ).bind(brief.marketDate, brief.marketDate, parsed.id),
        )
      }
      continue
    }

    // Explicit `pass` on a symbol previously on watch (and not re-listed on watch today) drops it.
    if (!watchedToday.has(review.symbol) && !openedSymbols.has(review.symbol)) {
      statements.push(
        db.prepare(
          `UPDATE watching_setups
           SET status = 'dropped', source_brief_id = ?
           WHERE symbol = ? AND status = 'watching' AND last_watched_date < ?`,
        ).bind(brief.id, review.symbol, brief.marketDate),
      )
    }
  }

  // 4. Watching setups: deduplicated persistent Trigger Radar.
  for (const watch of brief.watching ?? []) {
    if (openedSymbols.has(watch.symbol)) continue
    statements.push(
      db.prepare(
        `INSERT INTO watching_setups (
          symbol, direction, thesis, trigger_text,
          first_watched_date, last_watched_date, status, promoted_thesis_id, source_brief_id
        ) VALUES (?, ?, ?, ?, ?, ?, 'watching', NULL, ?)
        ON CONFLICT(symbol) DO UPDATE SET
          direction = excluded.direction,
          thesis = excluded.thesis,
          trigger_text = excluded.trigger_text,
          first_watched_date = CASE
            WHEN watching_setups.status = 'watching' AND watching_setups.first_watched_date <= excluded.first_watched_date
            THEN watching_setups.first_watched_date
            ELSE excluded.first_watched_date
          END,
          last_watched_date = CASE
            WHEN watching_setups.last_watched_date > excluded.last_watched_date
            THEN watching_setups.last_watched_date
            ELSE excluded.last_watched_date
          END,
          status = 'watching',
          promoted_thesis_id = NULL,
          source_brief_id = excluded.source_brief_id`,
      ).bind(
        watch.symbol, watch.direction, watch.thesis, watch.trigger,
        brief.marketDate, brief.marketDate, brief.id,
      ),
    )
  }

  // Age out watching setups that have gone unmentioned past WATCHING_STALE_DAYS.
  const staleCutoff = addDays(brief.marketDate, -WATCHING_STALE_DAYS)
  statements.push(
    db.prepare(
      `UPDATE watching_setups
       SET status = 'dropped'
       WHERE status = 'watching' AND last_watched_date < ?`,
    ).bind(staleCutoff),
  )

  if (statements.length) await db.batch(statements)
}

/**
 * Deterministically replays all non-archived `daily_briefs` in chronological market-date order
 * into `theses`, `thesis_updates`, and `watching_setups`. Safe to call multiple times: every
 * write is idempotent on its primary key.
 */
export async function backfillThesesFromBriefs(db: D1Database, now = new Date()): Promise<number> {
  const { results } = await db.prepare(
    'SELECT payload_json FROM daily_briefs WHERE archived = 0 ORDER BY id ASC',
  ).all()
  const rows = BriefPayloadRowSchema.array().parse(results ?? [])
  for (const row of rows) {
    const brief = DailyBriefSchema.parse(JSON.parse(row.payload_json))
    await syncThesesFromBrief(db, brief, now)
  }
  return rows.length
}

/**
 * Ensures non-archived briefs have been materialized into `theses` and `watching_setups` on first
 * read after migration `0062_theses.sql` lands. Runs only when both tables are empty.
 */
export async function ensureThesesBackfilled(db: D1Database, now = new Date()): Promise<void> {
  const [thesesCount, watchingCount] = await db.batch([
    db.prepare('SELECT COUNT(*) AS count FROM theses'),
    db.prepare('SELECT COUNT(*) AS count FROM watching_setups'),
  ])
  const totalTheses = CountRowSchema.parse(thesesCount?.results[0] ?? { count: 0 }).count
  const totalWatching = CountRowSchema.parse(watchingCount?.results[0] ?? { count: 0 }).count
  if (totalTheses === 0 && totalWatching === 0) {
    await backfillThesesFromBriefs(db, now)
  }
}

async function attachUpdates(db: D1Database, theses: readonly Thesis[]): Promise<ThesisWithUpdates[]> {
  if (!theses.length) return []
  const ids = theses.map((thesis) => thesis.id)
  const { results } = await db.prepare(
    `SELECT ${THESIS_UPDATE_SELECT_COLUMNS}
     FROM thesis_updates
     WHERE thesis_id IN (SELECT value FROM json_each(?))
     ORDER BY market_date DESC, recorded_at DESC, id ASC`,
  ).bind(JSON.stringify(ids)).all()
  const updates = ThesisUpdateSchema.array().parse(results ?? [])
  const byThesis = new Map<string, ThesisUpdate[]>()
  for (const update of updates) {
    const list = byThesis.get(update.thesisId) ?? []
    list.push(update)
    byThesis.set(update.thesisId, list)
  }
  return theses.map((thesis) => ({
    ...thesis,
    updates: byThesis.get(thesis.id) ?? [],
  }))
}

/** Public read of the Living DD Hub: active theses, watching setups, and closed track record. */
export async function readThesesHub(db: D1Database): Promise<PublicThesesResponse> {
  const [activeResult, closedResult, watchingResult, latestBriefResult] = await db.batch([
    db.prepare(
      `SELECT ${THESIS_SELECT_COLUMNS}
       FROM theses
       WHERE status = 'active'
       ORDER BY opened_date DESC, id ASC`,
    ),
    db.prepare(
      `SELECT ${THESIS_SELECT_COLUMNS}
       FROM theses
       WHERE status IN ('closed', 'expired')
       ORDER BY closed_date DESC, opened_date DESC, id ASC`,
    ),
    db.prepare(
      `SELECT ${WATCHING_SETUP_SELECT_COLUMNS}
       FROM watching_setups
       WHERE status = 'watching'
       ORDER BY last_watched_date DESC, first_watched_date ASC, symbol ASC`,
    ),
    db.prepare(
      `SELECT id FROM daily_briefs WHERE archived = 0 ORDER BY id DESC LIMIT 1`,
    ),
  ])
  const activeRows = ThesisSchema.array().parse(activeResult?.results ?? [])
  const closedRows = ThesisSchema.array().parse(closedResult?.results ?? [])
  const watching = WatchingSetupSchema.array().parse(watchingResult?.results ?? [])
  const latestBriefRow = latestBriefResult?.results[0]
    ? LatestBriefIdRowSchema.parse(latestBriefResult.results[0])
    : undefined
  const latestBriefDate = latestBriefRow && latestBriefRow.id.startsWith('brief-')
    ? latestBriefRow.id.slice('brief-'.length)
    : null

  const allWithUpdates = await attachUpdates(db, [...activeRows, ...closedRows])
  const active = allWithUpdates.slice(0, activeRows.length)
  const closed = allWithUpdates.slice(activeRows.length)
  return PublicThesesResponseSchema.parse({ active, closed, latestBriefDate, watching })
}

/** One durable thesis and its complete chronological monitoring log, or `null` if absent. */
export async function readThesisBySlug(db: D1Database, slug: string): Promise<ThesisWithUpdates | null> {
  const canonicalSlug = ThesisSlugSchema.parse(slug)
  const row = await db.prepare(
    `SELECT ${THESIS_SELECT_COLUMNS} FROM theses WHERE id = ? LIMIT 1`,
  ).bind(canonicalSlug).first()
  if (!row) return null
  const thesis = ThesisSchema.parse(row)
  const [withUpdates] = await attachUpdates(db, [thesis])
  return withUpdates ?? null
}

/** Durable theses and optional active watching setup for one symbol (for `/options/$symbol` & `/watch`). */
export async function readThesesForSymbol(
  db: D1Database,
  symbol: string,
): Promise<{ theses: ThesisWithUpdates[]; watching: WatchingSetup | null }> {
  const canonicalSymbol = EquitySymbolSchema.parse(symbol)
  const [thesesResult, watchingResult] = await db.batch([
    db.prepare(
      `SELECT ${THESIS_SELECT_COLUMNS}
       FROM theses
       WHERE symbol = ?
       ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, opened_date DESC, id ASC`,
    ).bind(canonicalSymbol),
    db.prepare(
      `SELECT ${WATCHING_SETUP_SELECT_COLUMNS}
       FROM watching_setups
       WHERE symbol = ? AND status = 'watching'
       LIMIT 1`,
    ).bind(canonicalSymbol),
  ])
  const theses = await attachUpdates(db, ThesisSchema.array().parse(thesesResult?.results ?? []))
  const watching = watchingResult?.results[0] ? WatchingSetupSchema.parse(watchingResult.results[0]) : null
  return { theses, watching }
}

/** Every thesis slug, active first then newest opened, for `/sitemap.xml`. */
export async function listThesisSlugs(db: D1Database): Promise<string[]> {
  const { results } = await db.prepare(
    `SELECT id FROM theses ORDER BY opened_date DESC, id ASC`,
  ).all()
  return IdRowSchema.array().parse(results ?? []).map((row) => ThesisSlugSchema.parse(row.id))
}

/** Filtered public thesis query for the MCP `read_theses` tool. */
export async function queryTheses(
  db: D1Database,
  options: { slug?: string; status?: ThesisStatus | 'all'; symbol?: string },
): Promise<{ theses: ThesisWithUpdates[]; watching: WatchingSetup[] }> {
  if (options.slug) {
    const one = await readThesisBySlug(db, options.slug)
    return { theses: one ? [one] : [], watching: [] }
  }
  const where: string[] = []
  const bindings: string[] = []
  if (options.symbol) {
    where.push('symbol = ?')
    bindings.push(EquitySymbolSchema.parse(options.symbol))
  }
  if (options.status && options.status !== 'all') {
    where.push('status = ?')
    bindings.push(options.status)
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const thesesRows = await db.prepare(
    `SELECT ${THESIS_SELECT_COLUMNS}
     FROM theses
     ${clause}
     ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, opened_date DESC, id ASC`,
  ).bind(...bindings).all()
  const theses = await attachUpdates(db, ThesisSchema.array().parse(thesesRows.results ?? []))

  let watching: WatchingSetup[] = []
  if (!options.status || options.status === 'all' || options.status === 'active') {
    const watchRows = options.symbol
      ? await db.prepare(
        `SELECT ${WATCHING_SETUP_SELECT_COLUMNS}
         FROM watching_setups
         WHERE status = 'watching' AND symbol = ?
         ORDER BY last_watched_date DESC, symbol ASC`,
      ).bind(EquitySymbolSchema.parse(options.symbol)).all()
      : await db.prepare(
        `SELECT ${WATCHING_SETUP_SELECT_COLUMNS}
         FROM watching_setups
         WHERE status = 'watching'
         ORDER BY last_watched_date DESC, first_watched_date ASC, symbol ASC`,
      ).all()
    watching = WatchingSetupSchema.array().parse(watchRows.results ?? [])
  }
  return { theses, watching }
}
