import { describe, expect, it } from 'vitest'

import { optionalPublicText, publicText, WITHHELD_TEXT } from '../src/domain/licensed-prices'

describe('licensed prices in published prose', () => {
  it('drops the sentences that quote a price, volatility, or an option market, and keeps the rest', () => {
    expect(publicText([
      'Oracle trades at $99.80 pre-market. Cloud revenue climbed 80% to $14.3B.',
      '',
      '**Structure and Liquidity Check**',
      'IV sits at 74.6% IV rank. The $100 call trades $25.55/$26.55 (mark $26.05).',
      '',
      '**Key Risks**',
      'OpenAI is 45% of the $638B backlog.',
    ].join('\n'))).toBe([
      'Cloud revenue climbed 80% to $14.3B.',
      '',
      '**Key Risks**',
      'OpenAI is 45% of the $638B backlog.',
    ].join('\n'))
  })

  it('follows a stated price to the sentences that reason from it', () => {
    expect(publicText('ANT trades at $155.13. Revenue was $16.96B. $155.13 implies a rich multiple.')).toBe('Revenue was $16.96B.')
  })

  it.each([
    'Management guided FY27 adjusted EPS to $0.90, raised from $0.85.',
    'Q3 free cash flow climbed 23.7% to $217.4M while revenue fell to $3.3B.',
    'Freddie reaches EBITDA breakeven in 2027 at 50,000 patients.',
    'Adjusted EPS missed ($0.57 vs $0.60) and tangible book value was $7.48 per share.',
    'Guided FY26 Adj. EBITDA of $920M supports the buyback.',
  ])('leaves reported company figures alone: %s', (text) => {
    expect(publicText(text)).toBe(text)
  })

  it.each([
    'At $439.87, shares are down over 20 days.',
    'Apple leads the mega-caps and is $352.64.',
    'Down 43.4% from its high to $135.72 (8.2x FY28E EPS of $16.65).',
    'Pullback under $22 on cycle-peak selling.',
  ])('withholds a price however it is phrased: %s', (text) => {
    expect(publicText(text)).toBe(WITHHELD_TEXT)
  })

  it('says so when nothing is left, or leaves an optional text out', () => {
    const quote = 'Premise intact at $17.68 ahead of earnings.'
    expect(publicText(quote)).toBe(WITHHELD_TEXT)
    expect(optionalPublicText(quote)).toBeNull()
    expect(optionalPublicText(undefined)).toBeNull()
  })
})
