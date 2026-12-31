/**
 * Pure expiration payoff math for the defined-risk option structures spicytrade admits:
 * debit call vertical, debit put vertical, 6-12m LEAPS call, long call, and long put.
 *
 * Used by the `/options/$symbol` payoff explorer as a hypothetical calculator anchored to stored
 * spot price and expected move, never presented as live broker quotes.
 */

export type OptionStructureKind = 'call_spread' | 'put_spread' | 'leaps_call' | 'long_call' | 'long_put'

export const OPTION_STRUCTURE_LABELS = {
  call_spread: 'Call debit spread',
  leaps_call: 'LEAPS call',
  long_call: 'Long call',
  long_put: 'Long put',
  put_spread: 'Put debit spread',
} as const satisfies Record<OptionStructureKind, string>

export type StructureSeed = {
  debit: number
  longStrike: number
  shortStrike?: number
}

export type OptionStructureInput = {
  debit: number
  kind: OptionStructureKind
  longStrike: number
  shortStrike?: number
  spotPrice: number
}

export type OptionPayoffSummary = {
  breakevenMovePercent: number
  breakevenPrice: number
  maxLossDollars: number
  maxProfitDollars: number | undefined
  returnOnRiskPercent: number | undefined
  spreadWidth: number | undefined
}

const SHARES_PER_CONTRACT = 100

function round(value: number, places: number): number {
  const factor = 10 ** places
  return Math.round(value * factor) / factor
}

/** Standard option strike increment for a stock's price level, for pre-seeding calculator inputs. */
export function strikeIncrement(price: number): number {
  if (price >= 200) return 5
  if (price >= 50) return 2.5
  if (price >= 15) return 1
  return 0.5
}

function roundToIncrement(value: number, increment: number): number {
  return Math.max(increment, round(Math.round(value / increment) * increment, 2))
}

export function defaultStructureInputs(
  spotPrice: number,
  kind: OptionStructureKind,
  expectedMovePct = 10,
): StructureSeed {
  const step = strikeIncrement(spotPrice)
  const movePct = Math.max(3, Math.min(35, expectedMovePct))
  const width = Math.max(step, roundToIncrement(spotPrice * (movePct / 100), step))
  const atm = roundToIncrement(spotPrice, step)
  switch (kind) {
    case 'call_spread': {
      const shortStrike = round(atm + width, 2)
      return { debit: round(width * 0.4, 2), longStrike: atm, shortStrike }
    }
    case 'put_spread': {
      const longStrike = Math.max(step * 2, atm)
      const shortStrike = Math.max(step, round(longStrike - width, 2))
      const actualWidth = round(longStrike - shortStrike, 2)
      return { debit: round(actualWidth * 0.4, 2), longStrike, shortStrike }
    }
    case 'leaps_call': {
      // Seed ~10% OTM with a ~12-month time-scaled hypothetical debit (sqrt(12) over a 30d move).
      const leapsStrike = roundToIncrement(spotPrice * 1.1, step)
      const annualMovePct = Math.min(85, movePct * Math.sqrt(12))
      return { debit: round(Math.max(0.25, spotPrice * (annualMovePct / 300)), 2), longStrike: leapsStrike }
    }
    case 'long_call':
      return { debit: round(Math.max(0.1, spotPrice * (movePct / 200)), 2), longStrike: atm }
    case 'long_put':
      return { debit: round(Math.max(0.1, Math.min(atm * 0.8, spotPrice * (movePct / 200))), 2), longStrike: atm }
  }
}

/**
 * Expiration payoff and breakeven for one contract (100 shares). Returns `undefined` when the
 * inputs do not define a valid debit structure (e.g. debit >= spread width, inverted spread).
 */
export function computeOptionPayoff(input: OptionStructureInput): OptionPayoffSummary | undefined {
  const { debit, kind, longStrike, shortStrike, spotPrice } = input
  if (
    !Number.isFinite(spotPrice) || spotPrice <= 0
    || !Number.isFinite(longStrike) || longStrike <= 0
    || !Number.isFinite(debit) || debit <= 0
  ) {
    return undefined
  }
  const maxLossDollars = round(debit * SHARES_PER_CONTRACT, 2)
  switch (kind) {
    case 'call_spread': {
      if (shortStrike === undefined || !Number.isFinite(shortStrike) || shortStrike <= longStrike) return undefined
      const width = round(shortStrike - longStrike, 2)
      if (debit >= width) return undefined
      const maxProfitDollars = round((width - debit) * SHARES_PER_CONTRACT, 2)
      const breakevenPrice = round(longStrike + debit, 2)
      return {
        breakevenMovePercent: round(((breakevenPrice - spotPrice) / spotPrice) * 100, 1),
        breakevenPrice,
        maxLossDollars,
        maxProfitDollars,
        returnOnRiskPercent: round((maxProfitDollars / maxLossDollars) * 100, 1),
        spreadWidth: width,
      }
    }
    case 'put_spread': {
      if (shortStrike === undefined || !Number.isFinite(shortStrike) || shortStrike <= 0 || shortStrike >= longStrike) return undefined
      const width = round(longStrike - shortStrike, 2)
      if (debit >= width) return undefined
      const maxProfitDollars = round((width - debit) * SHARES_PER_CONTRACT, 2)
      const breakevenPrice = round(longStrike - debit, 2)
      return {
        breakevenMovePercent: round(((breakevenPrice - spotPrice) / spotPrice) * 100, 1),
        breakevenPrice,
        maxLossDollars,
        maxProfitDollars,
        returnOnRiskPercent: round((maxProfitDollars / maxLossDollars) * 100, 1),
        spreadWidth: width,
      }
    }
    case 'leaps_call':
    case 'long_call': {
      const breakevenPrice = round(longStrike + debit, 2)
      return {
        breakevenMovePercent: round(((breakevenPrice - spotPrice) / spotPrice) * 100, 1),
        breakevenPrice,
        maxLossDollars,
        maxProfitDollars: undefined,
        returnOnRiskPercent: undefined,
        spreadWidth: undefined,
      }
    }
    case 'long_put': {
      if (debit >= longStrike) return undefined
      const breakevenPrice = round(longStrike - debit, 2)
      const maxProfitDollars = round((longStrike - debit) * SHARES_PER_CONTRACT, 2)
      return {
        breakevenMovePercent: round(((breakevenPrice - spotPrice) / spotPrice) * 100, 1),
        breakevenPrice,
        maxLossDollars,
        maxProfitDollars,
        returnOnRiskPercent: round((maxProfitDollars / maxLossDollars) * 100, 1),
        spreadWidth: undefined,
      }
    }
  }
}

export function agentEvaluationPrompt(
  symbol: string,
  kind: OptionStructureKind,
  longStrike: number,
  shortStrike?: number,
): string {
  const structure = kind === 'call_spread' && shortStrike !== undefined
    ? `a ${longStrike}/${shortStrike} call debit spread`
    : kind === 'put_spread' && shortStrike !== undefined
      ? `a ${longStrike}/${shortStrike} put debit spread`
      : kind === 'leaps_call'
        ? `a ${longStrike} 6-12m LEAPS call (checking open interest and bid-ask spread)`
        : kind === 'long_call'
          ? `a ${longStrike} long call`
          : `a ${longStrike} long put`
  return `Using spicytrade, check live quotes, IV metrics, option chains, and upcoming catalysts for ${symbol}, and compare breakeven, max loss, liquidity, and implied vs realized volatility for ${structure}.`
}
