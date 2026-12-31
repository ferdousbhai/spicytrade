import { describe, expect, it } from 'vitest'

import {
  agentEvaluationPrompt,
  computeOptionPayoff,
  defaultStructureInputs,
} from '../src/domain/option-payoff'

describe('defined-risk option payoff math', () => {
  it('computes call debit spread max loss, max profit, return on risk, and breakeven', () => {
    expect(computeOptionPayoff({
      debit: 3.5,
      kind: 'call_spread',
      longStrike: 125,
      shortStrike: 135,
      spotPrice: 125,
    })).toEqual({
      breakevenMovePercent: 2.8,
      breakevenPrice: 128.5,
      maxLossDollars: 350,
      maxProfitDollars: 650,
      returnOnRiskPercent: 185.7,
      spreadWidth: 10,
    })
  })

  it('computes put debit spread payoff and refuses inverted or overpriced spreads', () => {
    expect(computeOptionPayoff({
      debit: 2,
      kind: 'put_spread',
      longStrike: 100,
      shortStrike: 90,
      spotPrice: 100,
    })).toEqual({
      breakevenMovePercent: -2,
      breakevenPrice: 98,
      maxLossDollars: 200,
      maxProfitDollars: 800,
      returnOnRiskPercent: 400,
      spreadWidth: 10,
    })
    expect(computeOptionPayoff({ debit: 10, kind: 'put_spread', longStrike: 100, shortStrike: 90, spotPrice: 100 })).toBeUndefined()
    expect(computeOptionPayoff({ debit: 2, kind: 'put_spread', longStrike: 90, shortStrike: 100, spotPrice: 100 })).toBeUndefined()
  })

  it('computes single-leg long call and long put payoffs and builds an agent prompt', () => {
    expect(computeOptionPayoff({ debit: 5, kind: 'long_call', longStrike: 200, spotPrice: 200 })).toEqual({
      breakevenMovePercent: 2.5,
      breakevenPrice: 205,
      maxLossDollars: 500,
      maxProfitDollars: undefined,
      returnOnRiskPercent: undefined,
      spreadWidth: undefined,
    })
    expect(computeOptionPayoff({ debit: 4, kind: 'long_put', longStrike: 50, spotPrice: 50 })).toEqual({
      breakevenMovePercent: -8,
      breakevenPrice: 46,
      maxLossDollars: 400,
      maxProfitDollars: 4600,
      returnOnRiskPercent: 1150,
      spreadWidth: undefined,
    })

    const defaults = defaultStructureInputs(124.5, 'call_spread', 12)
    expect(defaults.shortStrike).toBeGreaterThan(defaults.longStrike)
    const evalPrompt = agentEvaluationPrompt('NVDA', 'call_spread', 125, 140)
    expect(evalPrompt).toContain('compare breakeven, max loss, liquidity')
    expect(evalPrompt).not.toContain('preview_order')

    const leaps = defaultStructureInputs(100, 'leaps_call', 10)
    expect(leaps.longStrike).toBe(110)
    expect(leaps.shortStrike).toBeUndefined()
    expect(leaps.debit).toBeGreaterThan(0)
    expect(computeOptionPayoff({ debit: 12, kind: 'leaps_call', longStrike: 110, spotPrice: 100 })).toEqual({
      breakevenMovePercent: 22,
      breakevenPrice: 122,
      maxLossDollars: 1200,
      maxProfitDollars: undefined,
      returnOnRiskPercent: undefined,
      spreadWidth: undefined,
    })
    expect(agentEvaluationPrompt('MU', 'leaps_call', 110)).toContain('6-12m LEAPS call')
  })
})
