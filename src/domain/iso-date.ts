import { z } from 'zod'

import {
  addDays,
  ISO_DATE_PATTERN,
  ISO_DATE_REGEX,
  isValidIsoDate,
  textMentionsDateWithinHorizon,
  textMentionsIsoDate,
} from './calendar-date'

export {
  addDays,
  ISO_DATE_PATTERN,
  ISO_DATE_REGEX,
  isValidIsoDate,
  textMentionsDateWithinHorizon,
  textMentionsIsoDate,
}

/** The wire shape a tool parameter advertises; `IsoDateSchema` also checks the calendar. */
export const IsoDateType = z.string().regex(ISO_DATE_REGEX)

/**
 * The one zod spelling of a calendar date. `isValidIsoDate` tests the wire pattern before the
 * calendar, so a schema using this needs no `.regex()` of its own.
 */
export const IsoDateSchema = z.string().refine(isValidIsoDate, 'Use a real YYYY-MM-DD date')
