import { describe, expect, it } from 'vitest'

import {
  agentEvaluationPrompt,
  computeOptionPayoff,
  defaultStructureInputs,
} from '../src/domain/option-payoff'
import { briefArchiveStats } from '../src/domain/brief-stats'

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
    expect(agentEvaluationPrompt('NVDA', 'call_spread', 125, 140))
      .toContain('preview_brokerage_order')
  })

  it('summarizes the brief archive deterministically', () => {
    expect(briefArchiveStats([])).toBeUndefined()
    expect(briefArchiveStats([
      { marketDate: '2026-12-10', reviewed: ['NVDA', 'TSLA'], symbols: [] },
      { marketDate: '2026-12-09', reviewed: ['AAPL'], symbols: ['SPY'] },
      { marketDate: '2026-12-01', reviewed: ['AMD', 'GME', 'LULU'], symbols: [] },
    ])).toEqual({
      briefCount: 3,
      cashDays: 2,
      cashRatePercent: 67,
      reviewedCount: 6,
      sinceDate: '2026-12-01',
      tradeCount: 1,
    })
  })
})
