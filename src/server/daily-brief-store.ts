import { z } from 'zod'

import {
  dailyBriefId,
  DailyBriefSchema,
  DailyBriefSubmissionSchema,
  type DailyBrief,
  type DailyBriefSubmission,
} from '../domain/brief'
import { IsoDateSchema } from '../domain/iso-date'
import { optionalPublicText, publicText } from '../domain/licensed-prices'

const StoredRowSchema = z.object({ payload_json: z.string() })
const StoredArchiveRowSchema = z.object({ archived: z.number(), payload_json: z.string() })

type StoredRow = z.infer<typeof StoredRowSchema>
type StoredArchiveRow = z.infer<typeof StoredArchiveRowSchema>

/**
 * D1's row type is a claim, not a check: the row and its payload are both re-parsed on every
 * read. The price levels a brief was stored with score its theses and are market data this site
 * may not republish, so no read returns them, in a field or in the prose.
 */
function parseStored(row: StoredRow): DailyBrief {
  const { spyPrice: _spyPrice, ...brief } = DailyBriefSchema.parse(JSON.parse(StoredRowSchema.parse(row).payload_json))
  return {
    ...brief,
    recommendations: brief.recommendations.map((entry) => {
      const { variant, killSwitch, ...rest } = withoutPrice(entry)
      const publicVariant = optionalPublicText(variant)
      const publicKillSwitch = optionalPublicText(killSwitch)
      return {
        ...rest,
        ...(publicVariant !== null && { variant: publicVariant }),
        ...(publicKillSwitch !== null && { killSwitch: publicKillSwitch }),
        thesis: publicText(rest.thesis),
      }
    }),
    ...(brief.reviewed && { reviewed: brief.reviewed.map((entry) => ({ ...entry, reason: publicText(entry.reason) })) }),
    ...(brief.watching && { watching: brief.watching.map((entry) => ({
      ...entry, thesis: publicText(entry.thesis), trigger: publicText(entry.trigger),
    })) }),
    ...(brief.expired && { expired: brief.expired.map(withoutPrice) }),
  }
}

function withoutPrice<Entry extends { underlyingPrice?: number }>({ underlyingPrice: _price, ...entry }: Entry) {
  return entry
}

/**
 * Briefs are ordered by market date, never by publication instant: a retried Workflow step can
 * republish an older date after a newer one, and that must neither become the standing brief nor
 * put the archive out of order. The id is `brief-<YYYY-MM-DD>` (the table's CHECK enforces it),
 * so its lexical order is market-date order and the primary key serves both reads.
 *
 * Only non-archived (`archived = 0`) issues stand as the latest DD on `/dd`; archived legacy
 * briefs stay readable through `/briefs` and `/briefs/<date>`.
 *
 * The store owns only persistence shape; callers keep their audience-specific absence policy.
 */
export async function readLatestDailyBrief(db: D1Database): Promise<DailyBrief | undefined> {
  const row = await db.prepare('SELECT payload_json FROM daily_briefs WHERE archived = 0 ORDER BY id DESC LIMIT 1').first<StoredRow>()
  return row ? parseStored(row) : undefined
}

/** One archive neighbour, the brief for the latest market date before the given one. */
export async function readDailyBriefBefore(db: D1Database, marketDateBefore: string): Promise<DailyBrief | undefined> {
  const row = await db.prepare(
    'SELECT payload_json FROM daily_briefs WHERE id < ? ORDER BY id DESC LIMIT 1',
  ).bind(dailyBriefId(IsoDateSchema.parse(marketDateBefore))).first<StoredRow>()
  return row ? parseStored(row) : undefined
}

/** The brief published for exactly this market date, for that brief's own page. */
export async function readDailyBriefOn(db: D1Database, marketDate: string): Promise<DailyBrief | undefined> {
  const row = await db.prepare('SELECT payload_json FROM daily_briefs WHERE id = ?')
    .bind(dailyBriefId(IsoDateSchema.parse(marketDate))).first<StoredRow>()
  return row ? parseStored(row) : undefined
}

const StoredIdRowSchema = z.object({ id: z.string() })
/** Derived from the id builder, so the prefix read here is the one written at publish. */
const BRIEF_ID_PREFIX = dailyBriefId('')

/** The market date a stored id names; an id outside `brief-<date>` is refused, never guessed at. */
function marketDateOfStoredId(row: z.infer<typeof StoredIdRowSchema> | null): string | null {
  if (!row) return null
  const { id } = StoredIdRowSchema.parse(row)
  if (!id.startsWith(BRIEF_ID_PREFIX)) throw new Error('Stored brief id is outside the brief-<date> shape')
  return IsoDateSchema.parse(id.slice(BRIEF_ID_PREFIX.length))
}

/**
 * The market dates published directly before and after the given one, for a brief page's
 * previous and next links. Only the ids are read: a link needs the neighbour's date, and its
 * payload is parsed when that page is itself requested.
 */
export async function readAdjacentBriefDates(
  db: D1Database,
  marketDate: string,
): Promise<{ newer: string | null; older: string | null }> {
  const id = dailyBriefId(IsoDateSchema.parse(marketDate))
  const [olderResult, newerResult] = await db.batch<{ id: string }>([
    db.prepare('SELECT id FROM daily_briefs WHERE id < ? ORDER BY id DESC LIMIT 1').bind(id),
    db.prepare('SELECT id FROM daily_briefs WHERE id > ? ORDER BY id ASC LIMIT 1').bind(id),
  ])
  return {
    newer: marketDateOfStoredId(newerResult?.results[0] ?? null),
    older: marketDateOfStoredId(olderResult?.results[0] ?? null),
  }
}

/**
 * Every published brief, newest market date first, for the archive index and the sitemap.
 *
 * Unpaged on purpose: the table holds one row per market date, so a year is a few hundred rows,
 * and both readers need the whole list -- a sitemap that stopped at a page would silently drop
 * the older briefs from a crawler's view. Each payload is re-parsed like every other read, so a
 * stored brief that no longer meets the contract fails the listing rather than vanishing from it.
 */
export async function listDailyBriefs(db: D1Database): Promise<DailyBrief[]> {
  const { results } = await db.prepare('SELECT payload_json FROM daily_briefs ORDER BY id DESC').all<StoredRow>()
  return results.map(parseStored)
}

/** Every published brief with its archive flag, newest market date first, for the `/briefs` index. */
export async function listDailyBriefRecords(db: D1Database): Promise<Array<{ archived: boolean; brief: DailyBrief }>> {
  const { results } = await db.prepare('SELECT payload_json, archived FROM daily_briefs ORDER BY id DESC').all<StoredArchiveRow>()
  return results.map((row) => {
    const parsed = StoredArchiveRowSchema.parse(row)
    return { archived: parsed.archived !== 0, brief: parseStored(parsed) }
  })
}

/**
 * The publish boundary. What arrives is untrusted model output from the Workflow, typed only
 * by what the caller claims: it is re-parsed against the submission contract here, given its
 * id and instant, and stored whole or not at all. A second publication for the same market date
 * replaces the first, which is what lets a retried run land without a duplicate day.
 */
export async function publishDailyBrief(db: D1Database, submission: DailyBriefSubmission, now = new Date()): Promise<DailyBrief> {
  const parsed = DailyBriefSubmissionSchema.parse(submission)
  const brief = DailyBriefSchema.parse({
    ...parsed,
    id: dailyBriefId(parsed.marketDate),
    publishedAt: now.toISOString(),
  })
  await db.prepare(
    `INSERT INTO daily_briefs (id, published_at, payload_json, archived)
     VALUES (?, ?, ?, 0)
     ON CONFLICT(id) DO UPDATE SET published_at = excluded.published_at, payload_json = excluded.payload_json, archived = 0`,
  ).bind(brief.id, brief.publishedAt, JSON.stringify(brief)).run()
  return brief
}
