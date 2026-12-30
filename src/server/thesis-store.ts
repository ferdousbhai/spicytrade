import { z } from 'zod'

import { type DailyBrief } from '../domain/brief'
import { marketDate } from '../domain/catalyst'
import { errorName, toError } from '../domain/failure'
import { EquitySymbolSchema } from '../domain/instrument'
import { addDays } from '../domain/iso-date'
import { optionalPublicText, publicText } from '../domain/licensed-prices'
import { isAfterCashClose } from '../domain/market'
import {
  PublicThesesResponseSchema,
  ThesisSchema,
  ThesisSlugSchema,
  ThesisUpdateSchema,
  WATCHING_STALE_DAYS,
  WatchingSetupSchema,
  thesisScore,
  thesisSlug,
  thesisUpdateId,
  type PublicThesesResponse,
  type ThesisStatus,
  type ThesisWithUpdates,
  type WatchingSetup,
} from '../domain/thesis'
import { createYahooPriceHistoryProvider } from './market-research-tools'
import { yahooFinance } from './yahoo-finance-client'

/*
 * Durable thesis store backed by D1 (`theses`, `thesis_updates`, `watching_setups`).
 *
 * Every public read omits `created_by_user_id` at the SQL boundary, keeping member identity
 * server-side even once member DD authoring opens. Every row is re-parsed through Zod on read.
 * All public read functions execute only `SELECT` statements so SSR pages and sitemaps remain
 * strictly read-only.
 *
 * The rows keep the price levels a thesis is scored from; every read below turns them into
 * percentages before returning, so a level never leaves this module. The prose is held to the same
 * rule by `publicText`.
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

const StoredPriceSchema = z.number().finite().positive().nullable()
const StoredThesisSchema = ThesisSchema.extend({
  entryPrice: StoredPriceSchema,
  entrySpyPrice: StoredPriceSchema,
  exitPrice: StoredPriceSchema,
  exitSpyPrice: StoredPriceSchema,
})
const StoredThesisUpdateSchema = ThesisUpdateSchema.extend({
  spyPrice: StoredPriceSchema,
  underlyingPrice: StoredPriceSchema,
})
type StoredThesis = z.infer<typeof StoredThesisSchema>
type StoredThesisUpdate = z.infer<typeof StoredThesisUpdateSchema>
const IdRowSchema = z.object({ id: z.string() })
const LatestBriefIdRowSchema = z.object({ id: z.string() })

/** Calendar days to look back for a market date's close, which covers a three-day holiday weekend. */
const CLOSE_LOOKBACK_DAYS = 4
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

/** One symbol's daily closes over an inclusive date range, oldest first. */
export type DailyCloseReader = (
  symbol: string,
  range: { endDate: string; startDate: string },
) => Promise<ReadonlyArray<{ close: number; date: string }>>

/** Yahoo's end-of-day closes, so scoring a thesis never spends a tastytrade login. */
const readYahooCloses: DailyCloseReader = async (symbol, range) => (
  (await createYahooPriceHistoryProvider(yahooFinance).readDaily(symbol, range)).prices
)

/**
 * The last settled close before publication for each symbol. One that cannot be read is logged
 * and left out, so its thesis records no price rather than a guessed one; republishing the brief
 * fills it in.
 */
async function resolvePricesForDate(
  symbols: readonly string[],
  targetDate: string,
  publishedAt: Date,
  readCloses: DailyCloseReader,
): Promise<Map<string, number>> {
  const endDate = lastSettledDate(targetDate, publishedAt)
  const range = { endDate, startDate: addDays(endDate, -CLOSE_LOOKBACK_DAYS) }
  const resolved = new Map<string, number>()
  await Promise.all(symbols.map(async (symbol) => {
    try {
      const close = (await readCloses(symbol, range)).at(-1)?.close
      if (close !== undefined && close > 0) resolved.set(symbol, Math.round(close * 100) / 100)
    } catch (cause) {
      console.error('ThesisPriceReadFailed', errorName(toError(cause)))
    }
  }))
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
  readCloses: DailyCloseReader = readYahooCloses,
): Promise<void> {
  const neededPriceSymbols = new Set<string>(brief.spyPrice === undefined ? ['SPY'] : [])
  for (const rec of brief.recommendations) {
    if (rec.underlyingPrice === undefined) neededPriceSymbols.add(rec.symbol)
  }
  for (const exp of brief.expired ?? []) {
    if (exp.underlyingPrice === undefined) neededPriceSymbols.add(exp.symbol)
  }
  for (const rev of brief.reviewed ?? []) {
    if (rev.decision === 'hold') neededPriceSymbols.add(rev.symbol)
  }
  const fallbackPrices = await resolvePricesForDate([...neededPriceSymbols], brief.marketDate, new Date(brief.publishedAt), readCloses)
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

/** The score as of the exit, or of the latest review that recorded a price while still active. */
function scoreOf(thesis: StoredThesis, updates: readonly StoredThesisUpdate[]): ThesisWithUpdates['score'] {
  const entry = { price: thesis.entryPrice, spyPrice: thesis.entrySpyPrice }
  if (thesis.closedDate) {
    return thesisScore(thesis.direction, entry, {
      date: thesis.closedDate, price: thesis.exitPrice, spyPrice: thesis.exitSpyPrice,
    })
  }
  const review = updates.find((update) => update.kind !== 'opened' && update.underlyingPrice !== null)
  return review
    ? thesisScore(thesis.direction, entry, {
      date: review.marketDate, price: review.underlyingPrice, spyPrice: review.spyPrice,
    })
    : null
}

/** Watching setups for a public reader, without the licensed figures their prose may quote. */
function publicWatching(rows: readonly unknown[] | undefined): WatchingSetup[] {
  return WatchingSetupSchema.array().parse(rows ?? []).map((setup) => ({
    ...setup, thesis: publicText(setup.thesis), trigger: publicText(setup.trigger),
  }))
}

/** The public form: scored, with every price level left behind. */
function publicThesis(thesis: StoredThesis, updates: readonly StoredThesisUpdate[]): ThesisWithUpdates {
  const { entryPrice: _entry, entrySpyPrice: _entrySpy, exitPrice: _exit, exitSpyPrice: _exitSpy, ...rest } = thesis
  return {
    ...rest,
    closeReason: optionalPublicText(rest.closeReason),
    killSwitch: optionalPublicText(rest.killSwitch),
    score: scoreOf(thesis, updates),
    thesisMarkdown: publicText(rest.thesisMarkdown),
    updates: updates.map(({ spyPrice: _spy, underlyingPrice: _underlying, ...update }) => ({ ...update, note: publicText(update.note) })),
    variant: optionalPublicText(rest.variant),
  }
}

async function attachUpdates(db: D1Database, theses: readonly StoredThesis[]): Promise<ThesisWithUpdates[]> {
  if (!theses.length) return []
  const ids = theses.map((thesis) => thesis.id)
  const { results } = await db.prepare(
    `SELECT ${THESIS_UPDATE_SELECT_COLUMNS}
     FROM thesis_updates
     WHERE thesis_id IN (SELECT value FROM json_each(?))
     ORDER BY market_date DESC, recorded_at DESC, id ASC`,
  ).bind(JSON.stringify(ids)).all()
  const updates = StoredThesisUpdateSchema.array().parse(results ?? [])
  const byThesis = new Map<string, StoredThesisUpdate[]>()
  for (const update of updates) {
    const list = byThesis.get(update.thesisId) ?? []
    list.push(update)
    byThesis.set(update.thesisId, list)
  }
  return theses.map((thesis) => publicThesis(thesis, byThesis.get(thesis.id) ?? []))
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
  const activeRows = StoredThesisSchema.array().parse(activeResult?.results ?? [])
  const closedRows = StoredThesisSchema.array().parse(closedResult?.results ?? [])
  const watching = publicWatching(watchingResult?.results)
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
  const thesis = StoredThesisSchema.parse(row)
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
  const theses = await attachUpdates(db, StoredThesisSchema.array().parse(thesesResult?.results ?? []))
  const watching = publicWatching(watchingResult?.results)[0] ?? null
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
  const theses = await attachUpdates(db, StoredThesisSchema.array().parse(thesesRows.results ?? []))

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
    watching = publicWatching(watchRows.results)
  }
  return { theses, watching }
}
