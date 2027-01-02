// @vitest-environment jsdom

import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

import { MarketScreen } from '../src/components/market-screen'
import type { DailyBrief } from '../src/domain/brief'
import type { QuotedTicker, Ticker } from '../src/domain/market'
import { renderMarketScreen } from './fixtures/render-market-screen'

afterEach(cleanup)

function ticker(overrides: Partial<QuotedTicker> & Pick<QuotedTicker, 'symbol'>): QuotedTicker {
  return {
    change: 1,
    changePercent: 1,
    ivIndex: 40,
    ivPercentile: 50,
    ivRank: 50,
    liquidity: 4,
    marketCap: 100_000_000_000,
    name: `${overrides.symbol} Corp`,
    price: 100,
    updatedAt: '2026-09-04T15:00:00.000Z',
    volume: 10_000_000,
    ...overrides,
  }
}

describe('MarketScreen screener filters and expected move', () => {
  it('shows front expected move on the focus tape and filters by cheap vol, crush risk, earnings, and brief', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-04T15:00:00.000Z'))
    try {
      const nvda = ticker({
        ivIndex: 60,
        ivPercentile: 90,
        ivRank: 85,
        ivTermStructure: {
          backExpiration: '2026-10-16',
          backIv: 48,
          frontExpiration: '2026-09-18',
          frontIv: 60,
        },
        price: 200,
        symbol: 'NVDA',
      })
      const aapl = ticker({
        ivIndex: 22,
        ivPercentile: 20,
        ivRank: 18,
        price: 120,
        symbol: 'AAPL',
        yearHigh: 200,
      })
      const brief: DailyBrief = {
        id: 'brief-2026-09-04',
        links: [],
        marketDate: '2026-09-04',
        model: 'gemini-4-neon',
        publishedAt: '2026-09-04T11:30:00.000Z',
        recommendations: [],
        reviewed: [{ decision: 'pass', reason: 'Elevated pre-earnings IV.', symbol: 'NVDA' }],
      }

      renderMarketScreen({
        brief,
        catalysts: [{
          confidence: 'estimated', date: '2026-09-12', id: 'tastytrade:NVDA:earnings', kind: 'earnings',
          symbol: 'NVDA', timing: 'after-hours', title: 'NVDA earnings', updatedAt: '2026-09-04T15:00:00.000Z',
        }],
        selected: nvda,
        tickers: [nvda, aapl],
      })

      expect(screen.getByText('±11.8% (Sep 18, 2026)')).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: /Drawdown 30%\+/i }))
      expect(screen.getAllByRole('row')).toHaveLength(2) // header + AAPL (-40% off high)
      expect(screen.getByRole('button', { name: /^AAPL,/ })).toBeTruthy()
      expect(screen.queryByRole('button', { name: /^NVDA,/ })).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: /Cheap vol/i }))
      expect(screen.getAllByRole('row')).toHaveLength(2) // header + AAPL
      expect(screen.queryByRole('button', { name: /^NVDA,/ })).toBeNull()
      expect(screen.getByRole('button', { name: /^AAPL,/ })).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: /Earnings < 14d/i }))
      expect(screen.getAllByRole('row')).toHaveLength(2) // header + NVDA
      expect(screen.getByRole('button', { name: /^NVDA,/ })).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: /Crush risk/i }))
      expect(screen.getByRole('button', { name: /^NVDA,/ })).toBeTruthy()
      expect(screen.queryByRole('button', { name: /^AAPL,/ })).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: /Today's DD/i }))
      expect(screen.getByRole('button', { name: /^NVDA,/ })).toBeTruthy()

      // Clicking the active filter toggles back to All.
      fireEvent.click(screen.getByRole('button', { name: /Today's DD/i }))
      expect(screen.getAllByRole('row')).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops unavailable metric columns and brings them back when metrics readings arrive', () => {
    const eodNvda: Ticker = {
      change: 4,
      changePercent: 2.04,
      name: 'NVDA Corp',
      price: 200,
      priceAsOf: '2026-09-04',
      priceSource: 'yahoo-eod',
      symbol: 'NVDA',
      volume: 10_000_000,
    }
    const eodAapl: Ticker = {
      change: -1,
      changePercent: -0.83,
      name: 'AAPL Corp',
      price: 120,
      priceAsOf: '2026-09-04',
      priceSource: 'yahoo-eod',
      symbol: 'AAPL',
      volume: 25_000_000,
    }
    const props = {
      catalysts: [],
      connected: true,
      onSelectTicker: () => undefined,
      onTogglePinned: () => undefined,
      pinnedSymbols: [],
      quotesFailed: true,
      signedIn: true,
    }

    const view = render(createElement(MarketScreen, {
      ...props,
      selected: eodNvda,
      tickers: [eodNvda, eodAapl],
    }))

    expect(screen.queryByRole('columnheader', { name: /Market cap/i })).toBeNull()
    expect(screen.queryByRole('columnheader', { name: /IV rank/i })).toBeNull()
    expect(screen.queryByRole('columnheader', { name: /Liquidity/i })).toBeNull()
    expect(screen.getByRole('columnheader', { name: 'Close' })).toBeTruthy()
    expect(screen.queryByText('Unavailable')).toBeNull()
    expect(screen.queryByRole('button', { name: /Cheap vol/i })).toBeNull()

    const liveNvda = ticker({ ivIndex: 52, ivPercentile: 88, ivRank: 80, liquidity: 5, marketCap: 4_700_000_000_000, price: 201, symbol: 'NVDA' })
    const liveAapl = ticker({ ivIndex: 20, ivPercentile: 18, ivRank: 15, liquidity: 5, marketCap: 3_500_000_000_000, price: 121, symbol: 'AAPL' })

    view.rerender(createElement(MarketScreen, {
      ...props,
      quotesFailed: false,
      selected: liveNvda,
      tickers: [liveNvda, liveAapl],
    }))

    expect(screen.getByRole('columnheader', { name: /Market cap/i })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: /IV rank/i })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: /Liquidity/i })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'Price' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Cheap vol/i })).toBeTruthy()

    // Select Cheap vol filter and IV rank sort, then simulate metrics disappearing again:
    // both fall back cleanly so rows remain visible and aligned.
    fireEvent.click(screen.getByRole('button', { name: /Cheap vol/i }))
    fireEvent.click(screen.getByRole('button', { name: 'IV rank' }))
    expect(screen.getAllByRole('row')).toHaveLength(2)

    view.rerender(createElement(MarketScreen, {
      ...props,
      quotesFailed: true,
      selected: eodNvda,
      tickers: [eodNvda, eodAapl],
    }))

    expect(screen.queryByRole('columnheader', { name: /IV rank/i })).toBeNull()
    expect(screen.getAllByRole('row')).toHaveLength(3)
  })
})
