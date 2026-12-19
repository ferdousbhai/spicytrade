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
export type WatchingSetup = z.infer<typeof WatchingSetupSchema>
export type PublicThesesResponse = z.infer<typeof PublicThesesResponseSchema>

export type ThesisScoreboard = {
  /** Underlying price move aligned with thesis direction (`+` = thesis working). */
  directionalMovePercent?: number
  entryPrice?: number
  /** Underlying move minus SPY move over the same window (sign-adjusted for bearish theses). */
  excessVsSpyPercent?: number
  holdingDays?: number
  referencePrice?: number
  spyMovePercent?: number
  tone: 'up' | 'down' | 'flat'
  /** Raw stock move from `entryPrice` to `referencePrice`. */
  underlyingMovePercent?: number
}

/**
 * Pure thesis performance scorecard from entry price to live price (while active) or exit price
 * (once closed/expired), benchmarked against SPY over the exact same window. Missing entry or
 * reference prices remain omitted rather than coerced to zero.
 */
export function thesisScoreboard(
  thesis: Pick<Thesis, 'closedDate' | 'direction' | 'entryPrice' | 'entrySpyPrice' | 'exitPrice' | 'exitSpyPrice' | 'openedDate' | 'status'>,
  livePrice?: number,
  liveSpyPrice?: number,
  asOfDate?: string,
): ThesisScoreboard {
  const referencePrice = thesis.status === 'active'
    ? (livePrice !== undefined && Number.isFinite(livePrice) && livePrice > 0 ? livePrice : undefined)
    : (thesis.exitPrice ?? undefined)
  const referenceSpyPrice = thesis.status === 'active'
    ? (liveSpyPrice !== undefined && Number.isFinite(liveSpyPrice) && liveSpyPrice > 0 ? liveSpyPrice : undefined)
    : (thesis.exitSpyPrice ?? undefined)

  const entryPrice = thesis.entryPrice ?? undefined
  const underlyingMovePercent = entryPrice !== undefined && referencePrice !== undefined
    ? ((referencePrice - entryPrice) / entryPrice) * 100
    : undefined
  const spyMovePercent = thesis.entrySpyPrice !== null && referenceSpyPrice !== undefined
    ? ((referenceSpyPrice - thesis.entrySpyPrice) / thesis.entrySpyPrice) * 100
    : undefined
  const directionalMovePercent = underlyingMovePercent === undefined
    ? undefined
    : thesis.direction === 'bearish'
      ? -underlyingMovePercent
      : underlyingMovePercent
  const excessVsSpyPercent = directionalMovePercent !== undefined && spyMovePercent !== undefined
    ? directionalMovePercent - (thesis.direction === 'bearish' ? -spyMovePercent : spyMovePercent)
    : undefined

  const endDate = thesis.closedDate ?? asOfDate
  const rawDays = endDate ? calendarDaysBetween(thesis.openedDate, endDate) : undefined
  const holdingDays = rawDays !== undefined && rawDays >= 0 ? rawDays : undefined

  const tone: ThesisScoreboard['tone'] = directionalMovePercent === undefined || Math.abs(directionalMovePercent) < 0.05
    ? 'flat'
    : directionalMovePercent > 0
      ? 'up'
      : 'down'

  const scoreboard: ThesisScoreboard = { tone }
  if (directionalMovePercent !== undefined) scoreboard.directionalMovePercent = directionalMovePercent
  if (entryPrice !== undefined) scoreboard.entryPrice = entryPrice
  if (excessVsSpyPercent !== undefined) scoreboard.excessVsSpyPercent = excessVsSpyPercent
  if (holdingDays !== undefined) scoreboard.holdingDays = holdingDays
  if (referencePrice !== undefined) scoreboard.referencePrice = referencePrice
  if (spyMovePercent !== undefined) scoreboard.spyMovePercent = spyMovePercent
  if (underlyingMovePercent !== undefined) scoreboard.underlyingMovePercent = underlyingMovePercent
  return scoreboard
}

/**
 * Latest monitoring entry worth surfacing on a hub card (prefers a `hold`, `closed`, or `expired`
 * check-in over the initial `opened` row so cards never repeat their own opening thesis).
 */
export function latestThesisCheckIn(updates: readonly ThesisUpdate[]): ThesisUpdate | undefined {
  return updates.find((update) => update.kind !== 'opened')
}
