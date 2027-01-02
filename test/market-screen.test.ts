import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { MarketScreen } from '../src/components/market-screen'
import { type MarketSnapshot, type Ticker } from '../src/domain/market'
import { marketSnapshotFixture, marketTickersFixture } from './fixtures/market'

function renderMarket(
  snapshot: ReturnType<typeof marketSnapshotFixture>,
  overrides: {
    connected?: boolean
    tickers?: readonly Ticker[]
    catalysts?: MarketSnapshot['catalysts']
    symbol: string
  },
): string {
  const tickers = overrides.tickers ?? marketTickersFixture
  return renderToStaticMarkup(createElement(MarketScreen, {
    brief: snapshot.brief,
    catalysts: overrides.catalysts ?? snapshot.catalysts,
    connected: overrides.connected ?? true,
    onSelectTicker: () => undefined,
    onTogglePinned: () => undefined,
    pinnedSymbols: [],
    quotesFailed: false,
    selected: tickers.find((ticker) => ticker.symbol === overrides.symbol)!,
    signedIn: true,
    tickers,
  }))
}

describe('selected market context', () => {
  it('leads with the selected symbol\'s recommendation from the brief and shows none for another name', () => {
    const snapshot = marketSnapshotFixture()
    expect(renderMarket(snapshot, { symbol: 'NVDA' })).toContain('Buy NVDA 205c 10/16/26')
    expect(renderMarket(snapshot, { symbol: 'SPY' })).not.toContain('Recommendation')
  })

  it('lists every upcoming catalyst nearest first and drops past dates', () => {
    const snapshot = marketSnapshotFixture()
    const template = snapshot.catalysts[0]!
    const catalysts = [
      { ...template, id: 'test:NVDA:later', date: '2099-06-01', kind: 'regulatory' as const, title: 'Later NVDA review' },
      { ...template, id: 'test:NVDA:past', date: '2000-01-01', title: 'Stale NVDA event' },
      { ...template, id: 'test:NVDA:sooner', date: '2099-01-01', title: 'Sooner NVDA print', confidence: 'confirmed' as const },
    ]

    const html = renderMarket(snapshot, { catalysts, symbol: 'NVDA' })

    expect(html).not.toContain('Stale NVDA event')
    expect(html.indexOf('Sooner NVDA print')).toBeLessThan(html.indexOf('Later NVDA review'))
  })

  it('cites a member-recorded date by its host and says it is estimated, like any research row', () => {
    const snapshot = marketSnapshotFixture()
    const recorded = {
      ...snapshot.catalysts[0]!,
      confidence: 'estimated' as const,
      date: '2099-03-02',
      id: 'member-research:NVDA:conference:2099-03-02',
      source: 'Member research · reuters.com',
      sourceUrl: 'https://www.reuters.com/technology/nvidia-analyst-day',
      title: 'NVIDIA analyst day',
    }

    const html = renderMarket(snapshot, { catalysts: [recorded], symbol: 'NVDA' })

    // The producer is ours to know; what a reader is shown is the page and how sure the date is.
    expect(html).toContain('NVIDIA analyst day')
    expect(html).toContain('https://www.reuters.com/technology/nvidia-analyst-day')
    expect(html).toContain('reuters.com')
    expect(html).toContain('estimated')
    expect(html).not.toContain('member-research')
  })

  it('states that nothing is scheduled instead of leaving a gap', () => {
    const snapshot = marketSnapshotFixture()

    const html = renderMarket(snapshot, {
      catalysts: [],
      symbol: 'SPY',
    })

    expect(html).toContain('No catalysts on file.')
    expect(html).not.toContain('Recommendation')
  })

  it('shows the 52-week range gauge in the focus header when reported and omits it when missing', () => {
    const snapshot = marketSnapshotFixture()

    const withRange = renderMarket(snapshot, { symbol: 'NVDA' })
    expect(withRange).toContain('class="range-gauge"')
    expect(withRange).toContain('52-week range')
    expect(withRange).toContain('$86.62')
    expect(withRange).toContain('$195.95')
    expect(withRange).toContain('96%')
    expect(withRange).toContain('96% of 52-week range, $86.62 to $195.95')

    const withoutRange = renderMarket(snapshot, { symbol: 'SPCX' })
    expect(withoutRange).not.toContain('class="range-gauge"')
  })

  it('shows only non-table options metrics in the focus card instead of repeating the table IV rank tile', () => {
    const snapshot = marketSnapshotFixture()
    const html = renderMarket(snapshot, { symbol: 'NVDA' })
    const focus = html.match(/<div[^>]*class="[^"]*instrument-focus[^"]*"[\s\S]*?<section[^>]*class="watch-table"/)?.[0] ?? ''

    expect(focus).not.toContain('Option premium')
    expect(focus).not.toContain('class="premium-gauge"')
    expect(focus).toContain('Implied move')
    expect(focus).toContain('HV30')
    expect(focus).toContain('IV percentile')
    expect(focus).toContain('Term slope')
  })
})

describe('watchlist market data', () => {
  it('keeps the 52-week range slider in the price cell', () => {
    const html = renderMarket(marketSnapshotFixture(), { symbol: 'NVDA' })
    expect(html).toContain('price-range')
    expect(html).toContain('aria-label="96% of 52-week range"')
  })

  it('dates the quote and the metrics separately, and says when the metrics carry no date', () => {
    const snapshot = marketSnapshotFixture()
    const tickers = marketTickersFixture.map((ticker) => (
      ticker.symbol === 'NVDA' ? { ...ticker, metricsUpdatedAt: '2026-08-13T05:00:00.000Z' } : ticker
    ))

    const dated = renderMarket(snapshot, { symbol: 'NVDA', tickers })
    const freshness = dated.match(/<p class="focus-freshness">(.*?)<\/p>/s)?.[1]
    expect(freshness).toContain('dateTime="2026-08-13T13:31:00.000Z"')
    expect(freshness).toContain('dateTime="2026-08-13T05:00:00.000Z"')
    expect(freshness).toMatch(/Quote <time[^>]*>\d+ days? ago<\/time>/)
    expect(freshness).toMatch(/IV &amp; liquidity <time[^>]*>\d+ days? ago<\/time>/)

    const undated = renderMarket(snapshot, { symbol: 'SPY' })
    expect(undated.match(/<p class="focus-freshness">(.*?)<\/p>/s)?.[1]).toContain('age not reported')
  })

  it('drops Market cap, IV rank, and Liquidity columns when connected without metrics readings', () => {
    const snapshot = marketSnapshotFixture()
    const eodTickers: Ticker[] = [
      {
        assetType: 'stock',
        change: 3.1,
        changePercent: 1.64,
        name: 'NVIDIA',
        price: 191.68,
        priceAsOf: '2026-12-31',
        priceSource: 'yahoo-eod',
        symbol: 'NVDA',
        volume: 128_400_000,
        yearAgoClose: 134.2,
        yearHigh: 195.95,
        yearLow: 86.62,
      },
      {
        assetType: 'etf',
        change: 1.8,
        changePercent: 0.26,
        name: 'SPDR S&P 500 ETF',
        price: 691.24,
        priceAsOf: '2026-12-31',
        priceSource: 'yahoo-eod',
        symbol: 'SPY',
        volume: 42_000_000,
      },
    ]

    const html = renderMarket(snapshot, { connected: true, symbol: 'NVDA', tickers: eodTickers })

    expect(html).toContain('<table')
    expect(html).toContain('>Close<')
    expect(html).toContain('>Volume<')
    for (const absent of ['Market cap', 'IV rank', 'Liquidity', 'Unavailable', 'Cheap vol', 'Crush risk', 'market-cap-cell', 'premium-cell', 'liquidity-cell']) {
      expect(html).not.toContain(absent)
    }
  })
})

describe('a reader without a tastytrade connection', () => {
  it('gets the names, research and calendar, with no figure and no control that sorts by one', () => {
    const snapshot = marketSnapshotFixture()
    const html = renderMarket(snapshot, { connected: false, symbol: 'NVDA', tickers: snapshot.tickers })
    expect(html).toContain('Connect tastytrade')
    expect(html).toContain('Buy NVDA 205c 10/16/26')
    expect(html).toContain('data-names="true"')
    for (const absent of ['<table', 'IV percentile', '52-week', 'Cheap vol', 'Crush risk', 'Drawdown', 'focus-metrics', 'NaN', '—']) {
      expect(html).not.toContain(absent)
    }
  })
})
