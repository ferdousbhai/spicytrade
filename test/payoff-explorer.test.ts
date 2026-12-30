// @vitest-environment jsdom

import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { StructureExplorer } from '../src/components/payoff-explorer'
import { defaultKindForThesis, thesisPayoffSeed } from '../src/components/thesis-page'

afterEach(() => {
  cleanup()
})

describe('thesis payoff seeding', () => {
  it('does not misclassify plain share turnarounds with 12m horizons as LEAPS calls', () => {
    expect(defaultKindForThesis({ direction: 'bullish', horizon: '6-12m turnaround', trade: 'Buy INTU' })).toBe('long_call')
    expect(thesisPayoffSeed({ direction: 'bullish', horizon: '6-12m turnaround', trade: 'Buy INTU' })).toEqual({
      kind: 'long_call',
    })
  })

  it('extracts explicit spread and single-leg strikes from thesis trades', () => {
    expect(thesisPayoffSeed({
      direction: 'bullish',
      horizon: '12-24m LEAPS',
      trade: 'ORCL 1/21/28: Buy 100c Sell 150c',
    })).toEqual({
      kind: 'call_spread',
      longStrike: 100,
      shortStrike: 150,
    })

    expect(thesisPayoffSeed({
      direction: 'bearish',
      horizon: '2-4m lock-up catalyst',
      trade: 'ANT 4/16/27: Buy 150p Sell 125p',
    })).toEqual({
      kind: 'put_spread',
      longStrike: 150,
      shortStrike: 125,
    })

    expect(thesisPayoffSeed({
      direction: 'bullish',
      horizon: '6-12m LEAPS',
      trade: 'Buy ZM 90c 1/21/28',
    })).toEqual({
      kind: 'leaps_call',
      longStrike: 90,
    })

    expect(thesisPayoffSeed({
      direction: 'bullish',
      horizon: null,
      trade: 'Buy NVDA 130/140c < $4',
    })).toEqual({
      kind: 'call_spread',
      longStrike: 130,
      shortStrike: 140,
    })

    expect(thesisPayoffSeed({
      direction: 'bearish',
      horizon: null,
      trade: 'Buy NVDA 180p 10/16/26',
    })).toEqual({
      kind: 'long_put',
      longStrike: 180,
    })
  })
})

describe('StructureExplorer', () => {
  it('seeds explicit thesis strikes with a valid initial payoff', () => {
    render(createElement(StructureExplorer, {
      expectedMovePct: undefined,
      initialKind: 'call_spread',
      initialLongStrike: 100,
      initialShortStrike: 150,
      price: 115.26,
      symbol: 'ORCL',
    }))

    expect(screen.getByLabelText('Long strike')).toHaveProperty('value', '100')
    expect(screen.getByLabelText('Short strike')).toHaveProperty('value', '150')
    expect(screen.getByText('Max profit')).toBeTruthy()
    expect(screen.getByText(/100\/150 call debit spread/)).toBeTruthy()

    // Switching away and back restores the thesis strikes.
    fireEvent.click(screen.getByRole('button', { name: 'Long call' }))
    fireEvent.click(screen.getByRole('button', { name: 'Call debit spread' }))
    expect(screen.getByLabelText('Long strike')).toHaveProperty('value', '100')
    expect(screen.getByLabelText('Short strike')).toHaveProperty('value', '150')
  })

  it('shows a specific validation message when a long put debit meets or exceeds the strike', () => {
    render(createElement(StructureExplorer, {
      expectedMovePct: undefined,
      initialKind: 'long_put',
      initialLongStrike: 100,
      price: 100,
      symbol: 'ORCL',
    }))

    const debitInput = screen.getByLabelText('Debit per share')
    fireEvent.change(debitInput, { target: { value: '105' } })
    expect(screen.getByText('Debit must be below the strike.')).toBeTruthy()

    fireEvent.change(debitInput, { target: { value: '100' } })
    expect(screen.getByText('Debit must be below the strike.')).toBeTruthy()

    fireEvent.change(debitInput, { target: { value: '0' } })
    expect(screen.getByText('Enter a debit above $0.')).toBeTruthy()
  })
})
