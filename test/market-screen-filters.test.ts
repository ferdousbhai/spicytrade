// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen } from '@testing-library/react'

import type { DailyBrief } from '../src/domain/brief'
import type { QuotedTicker } from '../src/domain/market'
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
})
