import { z } from 'zod'

import { CitedSourceUrlSchema } from './https-url'
import { EquitySymbolSchema, ModelTextEquitySymbolType } from './instrument'
import { IsoDateSchema, IsoDateType } from './iso-date'

/*
 * A position a member asks spicytrade to watch: the contract, what they paid, why they hold it
 * and what would prove them wrong. No quantity, account or balance has a field here, and the
 * strict objects refuse one, because what is never sent cannot be stored.
 */

/** A resource budget: each distinct symbol costs up to one SEC request per check. */
export const MAX_WATCHED_POSITIONS = 50
/** Room for a paragraph, which is what an alert has to show back beside the news. */
export const MAX_POSITION_TEXT_LENGTH = 600
/** Enough for a lock-up schedule with several tranches. */
export const MAX_POSITION_DATES = 10
export const MAX_POSITION_DATE_LABEL_LENGTH = 120

const optionTypeSchema = z.enum(['C', 'P'])

export const WatchedContractSchema = z.strictObject({
  expiry: IsoDateSchema,
  optionType: optionTypeSchema,
  shortStrike: z.number().positive().optional(),
  strike: z.number().positive(),
})
export type WatchedContract = z.infer<typeof WatchedContractSchema>

export const WatchedDateSchema = z.strictObject({
  date: IsoDateSchema,
  label: z.string().trim().min(1).max(MAX_POSITION_DATE_LABEL_LENGTH),
})

export const WatchPositionSchema = z.strictObject({
  contract: z.strictObject({
    expiry: IsoDateType,
    optionType: optionTypeSchema,
    shortStrike: z.number().positive().describe('Short leg of a vertical.').optional(),
    strike: z.number().positive().describe('Long strike.'),
  }).describe('Omit for shares.').optional(),
  dates: z.array(z.strictObject({
    date: IsoDateType,
    label: z.string().min(1).max(MAX_POSITION_DATE_LABEL_LENGTH),
  })).max(MAX_POSITION_DATES)
    .describe('Dates that matter to the case, such as lock-up expiries or a deadline. Omit to keep the saved ones.')
    .optional(),
  entryPrice: z.number().positive().describe('Per share or per contract share, as quoted.'),
  kind: z.literal('watch'),
  movePercent: z.number().min(1).max(100).describe('EOD day-move % threshold.').optional(),
  priceAbove: z.number().positive().describe('EOD close target.').optional(),
  priceBelow: z.number().positive().describe('EOD close floor.').optional(),
  provesWrong: z.string().min(1).max(MAX_POSITION_TEXT_LENGTH)
    .describe('The observation that would prove the case wrong, in the user\'s words.'),
  reason: z.string().min(1).max(MAX_POSITION_TEXT_LENGTH).describe('Why they hold it, in the user\'s words.'),
  symbol: ModelTextEquitySymbolType,
})

export const POSITION_ALERT_KINDS = ['filing', 'catalyst', 'date', 'expiry', 'price'] as const

export const PositionAlertSchema = z.strictObject({
  createdAt: z.string().min(1),
  eventDate: IsoDateSchema,
  id: z.string().min(1),
  kind: z.enum(POSITION_ALERT_KINDS),
  sourceUrl: CitedSourceUrlSchema.optional(),
  title: z.string().min(1),
})
export type PositionAlert = z.infer<typeof PositionAlertSchema>

export const WatchedPositionSchema = z.strictObject({
  alerts: z.array(PositionAlertSchema),
  /** Null until the first check. */
  checkedAt: z.string().nullable(),
  contract: WatchedContractSchema.optional(),
  dates: z.array(WatchedDateSchema),
  entryPrice: z.number().positive(),
  /** When the SEC filings behind the last check were read; null when none could be. */
  filingsCheckedAt: z.string().nullable(),
  id: z.string().min(1),
  movePercent: z.number().min(1).max(100).optional(),
  priceAbove: z.number().positive().optional(),
  priceBelow: z.number().positive().optional(),
  provesWrong: z.string().min(1),
  reason: z.string().min(1),
  symbol: EquitySymbolSchema,
  watchedSince: IsoDateSchema,
})
export type WatchedPosition = z.infer<typeof WatchedPositionSchema>

/** What the website reads: `canWatch` is whether this member's plan can add one. */
export const WatchedPositionsSchema = z.strictObject({ canWatch: z.boolean(), positions: z.array(WatchedPositionSchema) })
export type WatchedPositions = z.infer<typeof WatchedPositionsSchema>
export const RemoveWatchedPositionSchema = z.strictObject({ id: z.string().min(1) })

/** `NVDA`, `NVDA 180C 2027-01-15`, or `ANT 150/125P 2027-04-16`. */
export function positionLabel({ contract, symbol }: Pick<WatchedPosition, 'contract' | 'symbol'>): string {
  if (!contract) return symbol
  const strikes = contract.shortStrike === undefined ? `${contract.strike}` : `${contract.strike}/${contract.shortStrike}`
  return `${symbol} ${strikes}${contract.optionType} ${contract.expiry}`
}
