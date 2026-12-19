import { z } from 'zod'

import { BRIEF_ENVELOPE } from './brief-envelope'

import { CitedSourceUrlSchema } from './https-url'
import { EquitySymbolSchema } from './instrument'
import { IsoDateSchema } from './iso-date'

/*
 * The daily brief: a trade line and a thesis per name traded, the reason for every name reviewed
 * and left alone, and the morning's market-moving links. It is produced by exactly one writer,
 * the private spicy-workflow Workflow, and delivered through `BriefPublisher`; this schema is the
 * contract that boundary holds the submission to, and the shape every reader of a stored brief
 * gets back. It carries
 * what the site renders and nothing the producer keeps for itself: the structured legs stay in
 * the producer's ledger, and the trade line is the producer's own rendering of them.
 *
 * Every bound below is a rendering envelope for untrusted model text, not a research limit.
 */

const BRIEF_DIRECTIONS = ['bullish', 'bearish', 'neutral'] as const
export const BRIEF_DIRECTION_LABELS = {
  bearish: 'Bearish',
  bullish: 'Bullish',
  neutral: 'Neutral',
} as const satisfies Record<(typeof BRIEF_DIRECTIONS)[number], string>
/**
 * A thesis is untrusted model markdown rendered in full on the brief card, so this is its
 * rendering envelope: room for an argued page, not an essay the card was never laid out for.
 */
export const MAX_THESIS_LENGTH = BRIEF_ENVELOPE.thesis
/** A trade line is one short line: `NVDA 1/16/26: Buy 150c Sell 170c` is the long case. */
const MAX_TRADE_LABEL_LENGTH = BRIEF_ENVELOPE.trade
/** A holding window pill on a play card, e.g. `6-12m LEAPS`. */
const MAX_HORIZON_LENGTH = BRIEF_ENVELOPE.horizon
/** One line naming what consensus is mispricing on a play card. */
const MAX_VARIANT_LENGTH = BRIEF_ENVELOPE.variant
/** One line naming the falsifiable invalidation condition on a play card. */
const MAX_KILL_SWITCH_LENGTH = BRIEF_ENVELOPE.killSwitch
/** A morning's hot page yields a few dozen links at most; more than this is a sweep, not a reading list. */
const MAX_BRIEF_LINKS = BRIEF_ENVELOPE.links
/**
 * A headline is the link's text on the brief: one line on a desktop and at most a few wrapped
 * lines at phone width. Longer than this is a page's body, not its headline.
 */
const MAX_BRIEF_LINK_TITLE_LENGTH = BRIEF_ENVELOPE.linkTitle
/**
 * A snippet is the short paragraph under a headline that says why it moved: a few sentences, a
 * handful of lines at phone width. Longer is an excerpt of the article rather than its summary.
 */
const MAX_BRIEF_LINK_SNIPPET_LENGTH = BRIEF_ENVELOPE.linkSnippet
/** High conviction only: a brief that argues more names than this is a screener dump. */
const MAX_BRIEF_RECOMMENDATIONS = BRIEF_ENVELOPE.recommendations
/** A model id as its runtime names it, one line on the cover beside the date. */
const MAX_BRIEF_MODEL_LENGTH = BRIEF_ENVELOPE.model

/*
 * A headline, snippet, variant view, kill switch, watch note, or review reason is untrusted plain
 * text: rendered as escaped text, never markup, and held to one line each. An over-length, blank,
 * or multi-line value is refused rather than trimmed or cut; bounding it to this envelope is the
 * producer's job, and a cut here would publish words the page or model never said.
 */
const BriefTextSchema = (maxLength: number) => z.string()
  .max(maxLength)
  .regex(/\S/, 'blank')
  .regex(/^\P{Cc}*$/u, 'control character')

const BRIEF_RECOMMENDATION_ACTIONS = ['open', 'close'] as const

export const BriefRecommendationSchema = z.strictObject({
  symbol: EquitySymbolSchema,
  /** Explicit lifecycle transition; absent on legacy briefs, where omitted direction implies `close`. */
  action: z.enum(BRIEF_RECOMMENDATION_ACTIONS).optional(),
  /** Absent on an exit: closing a position is not a view on where the stock goes. */
  direction: z.enum(BRIEF_DIRECTIONS).optional(),
  /** The brief's one-line trade, as the producer rendered it from the legs it keeps. */
  trade: z.string().min(1).max(MAX_TRADE_LABEL_LENGTH),
  /** Holding window for the thesis, e.g. `6-12m LEAPS`; absent on exits and legacy briefs. */
  horizon: BriefTextSchema(MAX_HORIZON_LENGTH).optional(),
  /** What consensus is getting wrong; absent on exits and legacy briefs. */
  variant: BriefTextSchema(MAX_VARIANT_LENGTH).optional(),
  /** Falsifiable event or metric that invalidates the thesis; absent on exits and legacy briefs. */
  killSwitch: BriefTextSchema(MAX_KILL_SWITCH_LENGTH).optional(),
  /** Underlying price at publication, recorded on the durable thesis entry/exit; optional for legacy briefs. */
  underlyingPrice: z.number().finite().positive().optional(),
  /** Markdown, rendered by the site's own subset renderer; never HTML. */
  thesis: z.string().min(1).max(MAX_THESIS_LENGTH),
})

/**
 * Both texts are optional: a producer that sends only the URL, and every brief stored before
 * headlines existed, still parses, and the page falls back to showing the URL itself.
 */
export const BriefLinkSchema = z.strictObject({
  url: CitedSourceUrlSchema,
  title: BriefTextSchema(MAX_BRIEF_LINK_TITLE_LENGTH).optional(),
  snippet: BriefTextSchema(MAX_BRIEF_LINK_SNIPPET_LENGTH).optional(),
})

/*
 * Setups with a genuine asymmetric thesis that lack only a concrete entry trigger (a price level,
 * IV reset, or filing confirmation). Kept separate from passes so actionable near-misses do not
 * get buried beside rejected names.
 */
const MAX_BRIEF_WATCHING = BRIEF_ENVELOPE.watching
const MAX_BRIEF_WATCH_THESIS_LENGTH = BRIEF_ENVELOPE.watchThesis
const MAX_BRIEF_WATCH_TRIGGER_LENGTH = BRIEF_ENVELOPE.watchTrigger
export const BriefWatchSchema = z.strictObject({
  symbol: EquitySymbolSchema,
  direction: z.enum(BRIEF_DIRECTIONS),
  thesis: BriefTextSchema(MAX_BRIEF_WATCH_THESIS_LENGTH),
  trigger: BriefTextSchema(MAX_BRIEF_WATCH_TRIGGER_LENGTH),
})

/*
 * The day's review: every name the producer looked at and did not trade, with the reason. `hold`
 * is an open position kept for another day and `pass` a name weighed and left alone; a position
 * opened or closed is a recommendation above, never a review. The reason is untrusted model text
 * held to one line, and it is why a day with no trade still has something to read.
 */
const BRIEF_REVIEW_DECISIONS = ['hold', 'pass'] as const
/** A day's research weighs a few dozen names at most; more than this is a screener dump. */
const MAX_BRIEF_REVIEWED = BRIEF_ENVELOPE.reviewed
/** A reason is a few sentences under the name, the same handful of lines a link's snippet gets. */
const MAX_BRIEF_REVIEW_REASON_LENGTH = BRIEF_ENVELOPE.reviewReason
const BriefReviewSchema = z.strictObject({
  symbol: EquitySymbolSchema,
  decision: z.enum(BRIEF_REVIEW_DECISIONS),
  reason: BriefTextSchema(MAX_BRIEF_REVIEW_REASON_LENGTH),
})

/** Option thesis closed by contract expiration rather than an active exit trade. */
export const BriefExpiredSchema = z.strictObject({
  symbol: EquitySymbolSchema,
  trade: z.string().min(1).max(MAX_TRADE_LABEL_LENGTH),
  reason: BriefTextSchema(MAX_BRIEF_REVIEW_REASON_LENGTH),
  underlyingPrice: z.number().finite().positive().optional(),
})

/** What the producer submits. The id and the instant are assigned at the publish boundary. */
export const DailyBriefSubmissionSchema = z.strictObject({
  marketDate: IsoDateSchema,
  /** The model that produced it, as the producer's runtime names it. */
  model: z.string().min(1).max(MAX_BRIEF_MODEL_LENGTH),
  /** SPY benchmark price at publication for thesis excess-return tracking; optional for legacy briefs. */
  spyPrice: z.number().finite().positive().optional(),
  links: z.array(BriefLinkSchema).max(MAX_BRIEF_LINKS),
  recommendations: z.array(BriefRecommendationSchema).max(MAX_BRIEF_RECOMMENDATIONS),
  /** Option theses retired by expiration on this market date; absent on legacy briefs. */
  expired: z.array(BriefExpiredSchema).max(MAX_BRIEF_RECOMMENDATIONS).optional(),
  /** Asymmetric setups waiting on a concrete entry trigger; absent on legacy briefs. */
  watching: z.array(BriefWatchSchema).max(MAX_BRIEF_WATCHING).optional(),
  /** Absent on every brief stored before reviews were sent. */
  reviewed: z.array(BriefReviewSchema).max(MAX_BRIEF_REVIEWED).optional(),
})

export const DailyBriefSchema = DailyBriefSubmissionSchema.extend({
  id: z.string().regex(/^brief-\d{4}-\d{2}-\d{2}$/),
  publishedAt: z.string().datetime(),
})

/** One brief per market date: a second publication for the same date replaces the first. */
export function dailyBriefId(marketDate: string): string {
  return `brief-${marketDate}`
}

export type BriefExpired = z.infer<typeof BriefExpiredSchema>
export type BriefRecommendation = z.infer<typeof BriefRecommendationSchema>
export type BriefWatch = z.infer<typeof BriefWatchSchema>
export type DailyBriefSubmission = z.infer<typeof DailyBriefSubmissionSchema>
export type DailyBrief = z.infer<typeof DailyBriefSchema>
export type BriefReview = z.infer<typeof BriefReviewSchema>
