import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { MarketScreen } from '../src/components/market-screen'
import { type MarketSnapshot } from '../src/domain/market'
import { marketSnapshotFixture } from './fixtures/market'

function renderMarket(
  snapshot: ReturnType<typeof marketSnapshotFixture>,
  overrides: {
    catalysts?: MarketSnapshot['catalysts']
    symbol: string
  },
): string {
  return renderToStaticMarkup(createElement(MarketScreen, {
    activeWatchlist: { ...snapshot.watchlists[0]!, kind: 'public' },
    brief: snapshot.brief,
    catalysts: overrides.catalysts ?? snapshot.catalysts,
    onSelectTicker: () => undefined,
    onTogglePinned: () => undefined,
    pinnedSymbols: [],
    selected: snapshot.tickers.find((ticker) => ticker.symbol === overrides.symbol)!,
    tickers: snapshot.tickers,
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
  it('keeps the 52-week range slider in the price cell without an intraday sparkline', () => {
    const html = renderMarket(marketSnapshotFixture(), { symbol: 'NVDA' })
    expect(html).not.toContain('session-sparkline')
    expect(html).toContain('price-range')
    expect(html).toContain('aria-label="96% of 52-week range"')
  })

  it('dates the quote and the metrics separately, and says when the metrics carry no date', () => {
    const snapshot = marketSnapshotFixture()
    const nvda = snapshot.tickers.find((ticker) => ticker.symbol === 'NVDA')!
    nvda.metricsUpdatedAt = '2026-08-13T05:00:00.000Z'

    const dated = renderMarket(snapshot, { symbol: 'NVDA' })
    const freshness = dated.match(/<p class="focus-freshness">(.*?)<\/p>/s)?.[1]
    expect(freshness).toContain('dateTime="2026-08-13T13:31:00.000Z"')
    expect(freshness).toContain('dateTime="2026-08-13T05:00:00.000Z"')
    expect(freshness).toMatch(/Quote <time[^>]*>\d+ days? ago<\/time>/)
    expect(freshness).toMatch(/IV &amp; liquidity <time[^>]*>\d+ days? ago<\/time>/)

    const undated = renderMarket(snapshot, { symbol: 'SPY' })
    expect(undated.match(/<p class="focus-freshness">(.*?)<\/p>/s)?.[1]).toContain('age not reported')
  })
})
