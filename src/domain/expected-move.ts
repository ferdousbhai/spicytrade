import { type IvTermStructure, type Ticker, volatilityVerdict } from './market'

const CALENDAR_DAYS_PER_YEAR = 365
const MS_PER_DAY = 86_400_000

/**
 * Front-month implied volatility exceeding back-month by at least five volatility points marks
 * meaningful term-structure inversion (classic pre-earnings or binary-event IV crush risk).
 */
export const TERM_INVERSION_POINTS = 5

/** Standard 30-day horizon for comparing implied against 30-day realized volatility. */
export const THIRTY_DAY_HORIZON = 30

function round(value: number, places: number): number {
  const factor = 10 ** places
  return Math.round(value * factor) / factor
}

/**
 * One-standard-deviation expected percentage move over `calendarDays` from an annualized
 * volatility quoted in percentage points (e.g. `40` for 40% IV -> `±11.5%` over 30 days).
 * Returns `undefined` when either input is missing or non-positive rather than synthesizing zero.
 */
export function expectedMovePercent(volatilityPoints: number | undefined, calendarDays: number): number | undefined {
  if (
    volatilityPoints === undefined
    || !Number.isFinite(volatilityPoints)
    || volatilityPoints <= 0
    || !Number.isFinite(calendarDays)
    || calendarDays <= 0
  ) {
    return undefined
  }
  return round(volatilityPoints * Math.sqrt(calendarDays / CALENDAR_DAYS_PER_YEAR), 1)
}

export function expectedMoveDollars(price: number | undefined, movePercent: number): number | undefined {
  if (price === undefined || !Number.isFinite(price) || price <= 0 || !Number.isFinite(movePercent) || movePercent <= 0) return undefined
  return round(price * (movePercent / 100), 2)
}

/** Whole calendar days from `fromIsoDate` to `toIsoDate` (`YYYY-MM-DD`). */
export function calendarDaysBetween(fromIsoDate: string, toIsoDate: string): number | undefined {
  const start = Date.parse(`${fromIsoDate}T00:00:00Z`)
  const end = Date.parse(`${toIsoDate}T00:00:00Z`)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined
  return Math.round((end - start) / MS_PER_DAY)
}

export type FrontExpectedMove = {
  days: number
  dollars: number | undefined
  expiration: string
  percent: number
}

/**
 * Implied 1-SD move to the front listed expiration reported in `ivTermStructure`. Returns
 * `undefined` when the front expiration is already past or today, or when IV is unreported.
 */
export function frontExpectedMove(
  ticker: Pick<Ticker, 'price' | 'ivTermStructure'>,
  todayIsoDate: string,
): FrontExpectedMove | undefined {
  const term = ticker.ivTermStructure
  if (!term) return undefined
  const days = calendarDaysBetween(todayIsoDate, term.frontExpiration)
  if (days === undefined || days < 1) return undefined
  const percent = expectedMovePercent(term.frontIv, days)
  if (percent === undefined) return undefined
  return {
    days,
    dollars: expectedMoveDollars(ticker.price, percent),
    expiration: term.frontExpiration,
    percent,
  }
}

export type ThirtyDayMoveComparison = {
  impliedDollars: number | undefined
  impliedPercent: number
  realizedPercent: number | undefined
}

/** 30-day implied 1-SD move, paired with 30-day realized move when HV30 is reported. */
export function thirtyDayExpectedMove(
  ticker: Pick<Ticker, 'price' | 'ivIndex' | 'historicalVolatility30Day'>,
): ThirtyDayMoveComparison | undefined {
  const impliedPercent = expectedMovePercent(ticker.ivIndex, THIRTY_DAY_HORIZON)
  if (impliedPercent === undefined) return undefined
  return {
    impliedDollars: expectedMoveDollars(ticker.price, impliedPercent),
    impliedPercent,
    realizedPercent: expectedMovePercent(ticker.historicalVolatility30Day, THIRTY_DAY_HORIZON),
  }
}

export function isTermInverted(term: IvTermStructure | undefined): boolean {
  return term !== undefined && term.frontIv - term.backIv >= TERM_INVERSION_POINTS
}

/** Elevated option premium: rich IV rank/percentile, or meaningful front-month inversion. */
export function isCrushRisk(
  ticker: Pick<Ticker, 'ivRank' | 'ivPercentile' | 'ivTermStructure'>,
): boolean {
  return volatilityVerdict(ticker) === 'rich' || isTermInverted(ticker.ivTermStructure)
}
