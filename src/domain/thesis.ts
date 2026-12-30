import { z } from 'zod'

import { BRIEF_ENVELOPE } from './brief-envelope'
import { isValidIsoDate } from './calendar-date'
import { calendarDaysBetween } from './expected-move'
import { EquitySymbolSchema } from './instrument'
import { IsoDateSchema } from './iso-date'
import { MAX_EVIDENCE_BYLINE_LENGTH } from './symbol-evidence'

/*
 * Durable theses, monitoring timelines, and trigger-radar watch setups.
 *
 * A daily brief is one morning's issue; a thesis lives across days until it is closed or expires.
 * Keeping the thesis contract author-aware (`authorKind: 'house' | 'member'`) avoids a schema
 * rewrite if member DD publishing opens later, while `created_by_user_id` stays strictly server-side
 * and absent from every public schema below.
 */

const THESIS_DIRECTIONS = ['bullish', 'bearish', 'neutral'] as const
export const THESIS_STATUSES = ['active', 'closed', 'expired'] as const
export const THESIS_UPDATE_KINDS = ['opened', 'hold', 'closed', 'expired'] as const
export const WATCHING_SETUP_STATUSES = ['watching', 'promoted', 'dropped'] as const
export const THESIS_AUTHOR_KINDS = ['house', 'member'] as const

export const THESIS_STATUS_LABELS = {
  active: 'Active',
  closed: 'Closed',
  expired: 'Expired',
} as const satisfies Record<(typeof THESIS_STATUSES)[number], string>

export const THESIS_UPDATE_LABELS = {
  closed: 'Closed',
  expired: 'Expired',
  hold: 'Hold',
  opened: 'Opened',
} as const satisfies Record<(typeof THESIS_UPDATE_KINDS)[number], string>

/**
 * How long a setup on Watch remains active without being re-cited by a newer brief before aging
 * off the radar. Two calendar weeks covers ten trading sessions without turning the radar stale.
 */
export const WATCHING_STALE_DAYS = 14

/** Canonical URL slug: lowercase symbol (`/` -> `-`) plus the opening market date (`YYYY-MM-DD`). */
export const ThesisSlugSchema = z.string()
  .min(12)
  .max(40)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*-\d{4}-\d{2}-\d{2}$/, 'invalid thesis slug')
  .refine((slug) => isValidIsoDate(slug.slice(-10)), 'invalid thesis date')

export function thesisSlug(symbol: string, openedDate: string): string {
  const canonicalSymbol = EquitySymbolSchema.parse(symbol)
  const date = IsoDateSchema.parse(openedDate)
  return ThesisSlugSchema.parse(`${canonicalSymbol.toLowerCase().replaceAll('/', '-')}-${date}`)
}

/** Validates a `/dd/$slug` path segment, accepting only canonical slugs. */
export function thesisSlugFromPageAddress(segment: string): string | undefined {
  const parsed = ThesisSlugSchema.safeParse(segment)
  return parsed.success ? parsed.data : undefined
}

export function thesisUpdateId(thesisId: string, marketDate: string, kind: ThesisUpdateKind): string {
  return `${ThesisSlugSchema.parse(thesisId)}:${IsoDateSchema.parse(marketDate)}:${kind}`
}

export const ThesisUpdateSchema = z.strictObject({
  id: z.string().min(20).max(64),
  kind: z.enum(THESIS_UPDATE_KINDS),
  marketDate: IsoDateSchema,
  note: z.string().min(1).max(BRIEF_ENVELOPE.thesis),
  recordedAt: z.string().min(1),
  sourceBriefId: z.string().min(1).nullable(),
  spyPrice: z.number().finite().positive().nullable(),
  thesisId: ThesisSlugSchema,
  trade: z.string().min(1).max(BRIEF_ENVELOPE.trade).nullable(),
  underlyingPrice: z.number().finite().positive().nullable(),
})

/**
 * How the underlying has moved since the thesis opened, as of the last review that recorded it.
 */
export const ThesisScoreSchema = z.strictObject({
  asOf: IsoDateSchema,
  /** Raw move of the underlying since entry, not adjusted for the thesis's direction. */
  movePercent: z.number().finite(),
  /** Move in the thesis's favour beyond SPY's over the same window; null without both SPY prices. */
  vsSpyPercent: z.number().finite().nullable(),
})

export const ThesisSchema = z.strictObject({
  authorKind: z.enum(THESIS_AUTHOR_KINDS),
  byline: z.string().min(1).max(MAX_EVIDENCE_BYLINE_LENGTH).nullable(),
  closedAt: z.string().min(1).nullable(),
  closedDate: IsoDateSchema.nullable(),
  closeReason: z.string().min(1).max(BRIEF_ENVELOPE.thesis).nullable(),
  direction: z.enum(THESIS_DIRECTIONS),
  entryPrice: z.number().finite().positive().nullable(),
  entrySpyPrice: z.number().finite().positive().nullable(),
  exitPrice: z.number().finite().positive().nullable(),
  exitSpyPrice: z.number().finite().positive().nullable(),
  horizon: z.string().min(1).max(BRIEF_ENVELOPE.horizon).nullable(),
  id: ThesisSlugSchema,
  killSwitch: z.string().min(1).max(BRIEF_ENVELOPE.killSwitch).nullable(),
  lastReviewedDate: IsoDateSchema,
  model: z.string().min(1).max(BRIEF_ENVELOPE.model).nullable(),
  openedAt: z.string().min(1),
  openedDate: IsoDateSchema,
  sourceBriefId: z.string().min(1).nullable(),
  status: z.enum(THESIS_STATUSES),
  symbol: EquitySymbolSchema,
  thesisMarkdown: z.string().min(1).max(BRIEF_ENVELOPE.thesis),
  trade: z.string().min(1).max(BRIEF_ENVELOPE.trade),
  variant: z.string().min(1).max(BRIEF_ENVELOPE.variant).nullable(),
})

export const ThesisWithUpdatesSchema = ThesisSchema.extend({
  score: ThesisScoreSchema.nullable(),
  updates: z.array(ThesisUpdateSchema),
})

export const WatchingSetupSchema = z.strictObject({
  direction: z.enum(THESIS_DIRECTIONS),
  firstWatchedDate: IsoDateSchema,
  lastWatchedDate: IsoDateSchema,
  promotedThesisId: ThesisSlugSchema.nullable(),
  sourceBriefId: z.string().min(1),
  status: z.enum(WATCHING_SETUP_STATUSES),
  symbol: EquitySymbolSchema,
  thesis: z.string().min(1).max(BRIEF_ENVELOPE.watchThesis),
  trigger: z.string().min(1).max(BRIEF_ENVELOPE.watchTrigger),
})

export const PublicThesesResponseSchema = z.strictObject({
  active: z.array(ThesisWithUpdatesSchema),
  closed: z.array(ThesisWithUpdatesSchema),
  latestBriefDate: IsoDateSchema.nullable(),
  watching: z.array(WatchingSetupSchema),
})

export type ThesisStatus = z.infer<typeof ThesisSchema>['status']
export type ThesisUpdateKind = z.infer<typeof ThesisUpdateSchema>['kind']
export type ThesisUpdate = z.infer<typeof ThesisUpdateSchema>
export type Thesis = z.infer<typeof ThesisSchema>
export type ThesisWithUpdates = z.infer<typeof ThesisWithUpdatesSchema>
export type ThesisScore = z.infer<typeof ThesisScoreSchema>
export type WatchingSetup = z.infer<typeof WatchingSetupSchema>
export type PublicThesesResponse = z.infer<typeof PublicThesesResponseSchema>

/**
 * Score a thesis from the prices recorded at its entry and at a later review. A missing or
 * unusable price yields no score rather than a zero one.
 */
export function thesisScore(
  direction: Thesis['direction'],
  entry: { price: number | null; spyPrice: number | null },
  reference: { date: string; price: number | null; spyPrice: number | null },
): ThesisScore | null {
  if (entry.price === null || reference.price === null) return null
  const move = percentMove(entry.price, reference.price)
  const spyMove = entry.spyPrice === null || reference.spyPrice === null
    ? null
    : percentMove(entry.spyPrice, reference.spyPrice)
  const sign = direction === 'bearish' ? -1 : 1
  return {
    asOf: reference.date,
    movePercent: roundPercent(move),
    vsSpyPercent: spyMove === null ? null : roundPercent(sign * (move - spyMove)),
  }
}

function percentMove(from: number, to: number): number {
  return ((to - from) / from) * 100
}

/** Two decimals, with a negative zero normalized so it can never print as a loss. */
function roundPercent(value: number): number {
  return Math.round(value * 100) / 100 + 0
}

/** Whether the move so far favours the thesis: up when it is working, down when it is not. */
export function thesisTone(thesis: Pick<ThesisWithUpdates, 'direction' | 'score'>): 'up' | 'down' | 'flat' {
  const move = (thesis.score?.movePercent ?? 0) * (thesis.direction === 'bearish' ? -1 : 1)
  // Anything that would print as 0.0% is flat, so a colour never claims a move the number does not.
  if (Math.abs(move) < 0.05) return 'flat'
  return move > 0 ? 'up' : 'down'
}

/** Whole days from open to close, or to `asOfDate` while the thesis is still active. */
export function thesisHoldingDays(
  thesis: Pick<Thesis, 'closedDate' | 'openedDate'>,
  asOfDate?: string,
): number | undefined {
  const endDate = thesis.closedDate ?? asOfDate
  const days = endDate ? calendarDaysBetween(thesis.openedDate, endDate) : undefined
  return days !== undefined && days >= 0 ? days : undefined
}

/**
 * Latest monitoring entry worth surfacing on a hub card (prefers a `hold`, `closed`, or `expired`
 * check-in over the initial `opened` row so cards never repeat their own opening thesis).
 */
export function latestThesisCheckIn(updates: readonly ThesisUpdate[]): ThesisUpdate | undefined {
  return updates.find((update) => update.kind !== 'opened')
}
