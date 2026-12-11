import { describe, expect, it } from 'vitest'

import {
  calendarDaysBetween,
  expectedMoveDollars,
  expectedMovePercent,
  frontExpectedMove,
  isCrushRisk,
  isTermInverted,
  TERM_INVERSION_POINTS,
  thirtyDayExpectedMove,
} from '../src/domain/expected-move'

describe('expected move math', () => {
  it('computes 1-SD percentage and dollar moves from annualized IV', () => {
    expect(expectedMovePercent(40, 30)).toBe(11.5)
    expect(expectedMovePercent(72, 7)).toBe(10)
    expect(expectedMoveDollars(125, 11.5)).toBe(14.38)
  })

  it('returns undefined for missing or non-positive inputs instead of synthesizing zero', () => {
    expect(expectedMovePercent(undefined, 30)).toBeUndefined()
    expect(expectedMovePercent(0, 30)).toBeUndefined()
    expect(expectedMovePercent(40, 0)).toBeUndefined()
    expect(expectedMoveDollars(0, 10)).toBeUndefined()
  })

  it('computes front-expiration implied move only for future expirations', () => {
    const move = frontExpectedMove({
      ivTermStructure: {
        backExpiration: '2026-10-16',
        backIv: 45,
        frontExpiration: '2026-09-18',
        frontIv: 60,
      },
      price: 200,
    }, '2026-09-04')

    expect(move).toEqual({
      days: 14,
      dollars: 23.6,
      expiration: '2026-09-18',
      percent: 11.8,
    })
    expect(frontExpectedMove({
      ivTermStructure: {
        backExpiration: '2026-10-16',
        backIv: 45,
        frontExpiration: '2026-09-04',
        frontIv: 60,
      },
      price: 200,
    }, '2026-09-04')).toBeUndefined()
  })

  it('pairs 30-day implied move with 30-day realized move when HV30 is reported', () => {
    expect(thirtyDayExpectedMove({
      historicalVolatility30Day: 30,
      ivIndex: 60,
      price: 100,
    })).toEqual({
      impliedDollars: 17.2,
      impliedPercent: 17.2,
      realizedPercent: 8.6,
    })
    expect(thirtyDayExpectedMove({ ivIndex: undefined, price: 100 })).toBeUndefined()
  })

  it('flags crush risk on rich IV or inverted front/back term structure', () => {
    expect(isTermInverted({
      backExpiration: '2026-10-16',
      backIv: 40,
      frontExpiration: '2026-09-18',
      frontIv: 40 + TERM_INVERSION_POINTS,
    })).toBe(true)
    expect(isTermInverted({
      backExpiration: '2026-10-16',
      backIv: 40,
      frontExpiration: '2026-09-18',
      frontIv: 44.9,
    })).toBe(false)
    expect(isCrushRisk({
      ivPercentile: 50,
      ivRank: 50,
      ivTermStructure: {
        backExpiration: '2026-10-16',
        backIv: 40,
        frontExpiration: '2026-09-18',
        frontIv: 52,
      },
    })).toBe(true)
    expect(isCrushRisk({ ivPercentile: 90, ivRank: 80 })).toBe(true)
    expect(isCrushRisk({ ivPercentile: 30, ivRank: 25 })).toBe(false)
    expect(calendarDaysBetween('2026-09-01', '2026-09-15')).toBe(14)
  })
})
