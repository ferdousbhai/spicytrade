import { z } from 'zod'

import { EquitySymbolSchema } from './instrument'
import { CitedSourceUrlSchema, HttpsSourceUrlSchema } from './https-url'
import { IsoDateSchema } from './iso-date'
import {
  catalystKindName,
  catalystSourceLink,
  catalystTimingLabel,
} from './display-format'

export { catalystKindName, catalystSourceLink, catalystTimingLabel }

/**
 * How far ahead a catalyst may be scheduled and still be worth carrying. Every research producer
 * refuses a finding dated past it at its write boundary, and the agent's catalyst read admits no
 * wider window, since nothing a research producer bound lies beyond it. The site's own reads bound
 * rows per symbol rather than by date, and the broker's earnings feed is stored as reported -- a
 * next quarterly report falls well inside this window anyway.
 */
export const CATALYST_HORIZON_DAYS = 180
/**
 * How many upcoming events one symbol contributes to a snapshot, nearest first.
 *
 * The store holds every dated event any producer ever bound, and members' own agents can now
 * add to it, so "every upcoming row" is a set that only grows and that every visitor loads.
 * Ten is what a runway is for: a reader is deciding what is coming next for a name, and the
 * eleventh-nearest event is months out and will be inside this bound long before it matters.
 * The busiest symbol on the live surface carries six. What the cap drops is always the far end
 * of the calendar, never something nearer that a reader is actually trading against.
 */
export const MAX_CATALYSTS_PER_SYMBOL = 10
export const MAX_CATALYST_DESCRIPTION_LENGTH = 500
export const MAX_CATALYST_TITLE_LENGTH = 120

export const CatalystKindSchema = z.enum([
  'earnings', 'investor-event', 'product-event', 'regulatory', 'clinical',
  'conference', 'shareholder',
])
const CatalystConfidenceSchema = z.enum(['confirmed', 'estimated'])
export const CatalystTimingSchema = z.enum(['pre-market', 'intraday', 'after-hours', 'unknown'])

export const CatalystSchema = z.object({
  id: z.string(),
  symbol: EquitySymbolSchema,
  kind: CatalystKindSchema,
  title: z.string().min(1).max(MAX_CATALYST_TITLE_LENGTH),
  description: z.string().min(1).max(MAX_CATALYST_DESCRIPTION_LENGTH).nullable().optional(),
  date: IsoDateSchema,
  timing: CatalystTimingSchema,
  confidence: CatalystConfidenceSchema,
  source: z.string().min(1).optional(),
  sourceUrl: HttpsSourceUrlSchema.optional(),
  updatedAt: z.string(),
})

export type Catalyst = z.infer<typeof CatalystSchema>

/**
 * What a producer may write: a recorded catalyst is a citation like any other, so its page
 * address is held to the same envelope an evidence card or a brief link is. Only the write is:
 * Exa's addresses were stored as given, with no length bound, and a read that refused one
 * overlong legacy row would fail every visitor's snapshot rather than that row. Reads keep
 * `CatalystSchema`'s https rule, and every row written from here on meets both.
 */
export const RecordedCatalystSchema = CatalystSchema.extend({ sourceUrl: CitedSourceUrlSchema.optional() })

/** Calendar fields every visitor needs for stories and the runway. Description and source
 *  ride a per-symbol fetch, the same way year closes left the snapshot. */
export function snapshotCatalyst(catalyst: Catalyst): Catalyst {
  return {
    confidence: catalyst.confidence,
    date: catalyst.date,
    id: catalyst.id,
    kind: catalyst.kind,
    symbol: catalyst.symbol,
    timing: catalyst.timing,
    title: catalyst.title,
    updatedAt: catalyst.updatedAt,
  }
}

/**
 * What a catalyst search hands back to the reader who provoked it. `ran` is true only when a
 * search finished and answered; the rows already stored for the symbol reach the browser with
 * the next snapshot either way.
 */
export const CatalystRefreshSchema = z.strictObject({
  catalysts: z.array(CatalystSchema),
  ran: z.boolean(),
  // Why no search happened. Without it, "searched and found nothing", "refused, one ran this
  // month" and "not a name this site tracks" reach a reader as the same empty calendar.
  // `failed` is a search that was paid for and never answered, which says nothing about the
  // calendar and must not read as one searched and found empty.
  reason: z.enum(['failed', 'fresh', 'unknown-symbol', 'untracked']).optional(),
})

export type CatalystRefresh = z.infer<typeof CatalystRefreshSchema>

const KIND_PRIORITY = {
  earnings: 0,
  regulatory: 1,
  clinical: 2,
  'investor-event': 3,
  'product-event': 4,
  conference: 5,
  shareholder: 6,
} satisfies Record<Catalyst['kind'], number>

const MARKET_DATE_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

export function marketDate(date = new Date()): string {
  const parts = Object.fromEntries(MARKET_DATE_FORMATTER.formatToParts(date).map((part) => [part.type, part.value]))
  return `${parts.year}-${parts.month}-${parts.day}`
}

function epochDay(date: string): number {
  const [year, month, day] = date.split('-').map(Number)
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000)
}

const CONFIDENCE_PRIORITY = {
  confirmed: 0,
  estimated: 1,
} satisfies Record<Catalyst['confidence'], number>

/**
 * Which of two sightings of the same event a reader is shown. A confirmed row beats an
 * estimated one, whichever producer wrote it; among rows of equal confidence the more recent
 * sighting wins, because a producer that looked again is answering for what is scheduled now --
 * so a broker calendar row the broker itself marked estimated yields to a newer estimated
 * search; then the id, so the choice is stable. Every `updatedAt` a producer writes is an ISO
 * instant, which compares lexically.
 */
function compareCatalystStanding(left: Catalyst, right: Catalyst): number {
  return CONFIDENCE_PRIORITY[left.confidence] - CONFIDENCE_PRIORITY[right.confidence]
    || right.updatedAt.localeCompare(left.updatedAt)
    || left.id.localeCompare(right.id)
}

/** Soonest date first, then by kind priority, then by standing. */
function compareCatalystOrder(left: Catalyst, right: Catalyst): number {
  return left.date.localeCompare(right.date)
    || KIND_PRIORITY[left.kind] - KIND_PRIORITY[right.kind]
    || compareCatalystStanding(left, right)
}

/**
 * How far apart two earnings dates of one symbol can be and still be the same report. A company
 * reports once a quarter, so two dates closer than half a quarter cannot be two reports: they
 * are one report's estimate and its confirmation, or an estimate the company has since moved.
 * `CURRENT_CATALYSTS` applies the same window in SQL.
 */
const QUARTER_DAYS = 91
export const EARNINGS_SAME_REPORT_DAYS = Math.floor(QUARTER_DAYS / 2)

/**
 * Drops each estimated earnings date that a confirmed one has replaced: the same symbol's
 * confirmed earnings within `EARNINGS_SAME_REPORT_DAYS`. A confirmed date is the company's answer
 * for that report, so an estimate of it on another date is a date nobody holds any more, and
 * beside the confirmation it reads as two earnings a week apart. Exact-date identity cannot fold
 * them, because the dates differ. The estimate drops whole and only from display; it stays
 * stored, answerable to its producer. `CURRENT_CATALYSTS` already hides it from every server read;
 * this keeps a calendar the browser merges from several reads -- a fresh search's answer among
 * them -- in agreement.
 */
function withoutSupersededEstimates(catalysts: readonly Catalyst[]): Catalyst[] {
  const confirmedDays = new Map<string, number[]>()
  for (const catalyst of catalysts) {
    if (catalyst.kind !== 'earnings' || catalyst.confidence !== 'confirmed') continue
    confirmedDays.set(catalyst.symbol, [...confirmedDays.get(catalyst.symbol) ?? [], epochDay(catalyst.date)])
  }
  return catalysts.filter((catalyst) => catalyst.kind !== 'earnings'
    || catalyst.confidence !== 'estimated'
    || !(confirmedDays.get(catalyst.symbol) ?? [])
      .some((day) => Math.abs(day - epochDay(catalyst.date)) <= EARNINGS_SAME_REPORT_DAYS))
}

/**
 * Order-insensitive word fingerprint of a catalyst title, used only within one `(symbol, date)`
 * to catch the same event filed under two kinds (e.g. `product-event` vs `conference` for CES,
 * or reordered phrasing of the same corporate action).
 */
function canonicalTitleKey(title: string): string {
  const words = title.toLowerCase().match(/[a-z0-9]+/g)
  return words ? [...new Set(words)].sort().join(' ') : ''
}

/**
 * Two producers (or two runs of one producer) that saw one event wrote two rows, and both are
 * kept: each is answerable for what it observed, and a search going quiet is not proof an event
 * moved. A reader is looking at a calendar rather than at our producers, so a display shows one
 * row per event and lets `compareCatalystStanding` say which, nearest first.
 *
 * Within one `(symbol, date)`, two rows represent the same event when they share either `kind`
 * (every research producer's own event key) or their word-normalized title (catching the same
 * event tagged `product-event` on one run and `conference` on the next). Standing (confirmed,
 * then newer sighting) chooses the winner BEFORE final display ordering so a newer reclassification
 * beats an older one regardless of kind priority. An earnings estimate a confirmed date replaced on
 * another date is dropped first by `withoutSupersededEstimates`.
 *
 * Never a merge of the group: a timing or a link shown beside another producer's confidence
 * would be a claim no producer made, under a citation that does not support it. A row drops
 * whole, with whatever it alone carried.
 */
export function distinctCatalysts(catalysts: readonly Catalyst[]): Catalyst[] {
  const byKind = new Set<string>()
  const byTitle = new Set<string>()
  // Choose each event's winner by standing (confirmed, then newest sighting) before ordering by
  // date and kind for display, so a newer reclassification beats an older sighting of the same event.
  const ranked = withoutSupersededEstimates(catalysts).sort((left, right) =>
    compareCatalystStanding(left, right)
    || KIND_PRIORITY[left.kind] - KIND_PRIORITY[right.kind]
    || left.date.localeCompare(right.date))
  const kept = ranked.filter((catalyst) => {
    const kindKey = `${catalyst.symbol}:${catalyst.date}:${catalyst.kind}`
    const titleWords = canonicalTitleKey(catalyst.title)
    const titleKey = titleWords ? `${catalyst.symbol}:${catalyst.date}:${titleWords}` : undefined
    if (byKind.has(kindKey) || (titleKey !== undefined && byTitle.has(titleKey))) return false
    byKind.add(kindKey)
    if (titleKey !== undefined) byTitle.add(titleKey)
    return true
  })
  return kept.sort(compareCatalystOrder)
}

/** One pass that indexes the next dated event for every symbol at once. */
export function nextCatalystsBySymbol(
  catalysts: readonly Catalyst[],
  now: Date,
): ReadonlyMap<string, Catalyst> {
  const today = marketDate(now)
  const next = new Map<string, Catalyst>()
  // The list names the same next event the runway opens with, so a replaced estimate is no
  // candidate here either.
  for (const catalyst of withoutSupersededEstimates(catalysts)) {
    if (catalyst.date < today) continue
    const current = next.get(catalyst.symbol)
    if (!current || compareCatalystOrder(catalyst, current) < 0) next.set(catalyst.symbol, catalyst)
  }
  return next
}

function daysUntilCatalyst(catalyst: Catalyst, now: Date): number {
  return epochDay(catalyst.date) - epochDay(marketDate(now))
}

export function upcomingCatalystsForSymbol(
  symbol: string,
  catalysts: readonly Catalyst[],
  now: Date,
): Catalyst[] {
  const today = marketDate(now)
  return distinctCatalysts(catalysts.filter(
    (catalyst) => catalyst.symbol === symbol && catalyst.date >= today,
  ))
}

export function catalystLabel(catalyst: Catalyst, now: Date): string {
  const days = daysUntilCatalyst(catalyst, now)
  const event = ({
    earnings: 'EARN', 'investor-event': 'INVESTOR', 'product-event': 'PRODUCT', regulatory: 'REG',
    clinical: 'CLINICAL', conference: 'CONF', shareholder: 'VOTE',
  } satisfies Record<Catalyst['kind'], string>)[catalyst.kind]
  if (days === 0) return `${event} TODAY`
  return `${event} ${days}D`
}

export function catalystCountdown(catalyst: Catalyst, now: Date): string {
  const days = daysUntilCatalyst(catalyst, now)
  return days <= 0 ? 'TODAY' : `${days}D`
}
