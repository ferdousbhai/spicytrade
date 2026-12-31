import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { BriefScreen, publishedLabel } from '../src/components/brief-screen'
import { type DailyBrief } from '../src/domain/brief'
import { dailyBriefFixture } from './fixtures/market'

function render(latest: DailyBrief | undefined): string {
  return renderToStaticMarkup(createElement(BriefScreen, { latest, listed: new Set(['NVDA', 'AMD', 'RKLB']), onSymbol: () => undefined }))
}

describe('the DD screen', () => {
  it('renders model markup as text, never as HTML', () => {
    const html = render({
      ...dailyBriefFixture,
      recommendations: [{
        ...dailyBriefFixture.recommendations[0]!,
        horizon: '6-12m LEAPS',
        killSwitch: 'Gross margin < 40% <b>next quarter</b>.',
        thesis: '<img src=x onerror=alert(1)> and [x](javascript:alert(1))',
        variant: 'Consensus misses HBM4 supply lock.',
      }],
    })
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).toContain('Gross margin &lt; 40% &lt;b&gt;next quarter&lt;/b&gt;.')
    expect(html).toContain('6-12m LEAPS')
    expect(html).toContain('Consensus misses HBM4 supply lock.')
    expect(html).not.toContain('href="javascript:')
    expect(html).toContain('[x](javascript:alert(1))')
  })

  it('puts theses before headlines, and shows a headline as its title, snippet and host', () => {
    const html = render({
      ...dailyBriefFixture,
      links: [
        { url: 'https://www.reuters.com/markets/us/capex-2026', title: 'Capex <b>holds</b>', snippet: 'Hyperscalers keep spending.' },
        { url: 'https://www.bloomberg.com/news/x' },
      ],
    })
    expect(html.indexOf('aria-label="Theses"')).toBeLessThan(html.indexOf('Headlines'))
    expect(html).toContain('Impersonal market commentary for all readers')
    expect(html).not.toContain('Reading')
    expect(html).toContain('Capex &lt;b&gt;holds&lt;/b&gt;')
    expect(html).toContain('Hyperscalers keep spending.')
    expect(html).toContain('>www.reuters.com<')
    expect(html).not.toContain('>https://www.reuters.com/markets/us/capex-2026')
    expect(html).toContain('<span class="brief-headline-title">www.bloomberg.com<')
    expect(html).toContain('>/news/x<')
    expect(html).toContain('href="https://www.bloomberg.com/news/x"')
    expect(html).toContain('rel="noreferrer" target="_blank"')
  })

  it('shows only the latest DD and sends the reader to the archive for earlier issues', () => {
    const html = render(dailyBriefFixture)
    expect(html).toMatch(/<a[^>]*href="\/briefs"[^>]*>Archive<\/a>/)
    expect(html).not.toContain('Previous')
    expect(html).not.toContain('/positions')
  })

  it('orders Plays, Watching triggers, Passed names, and Headlines cleanly and escapes model text', () => {
    const html = render({
      ...dailyBriefFixture,
      recommendations: [],
      reviewed: [
        { decision: 'pass', reason: 'Up 40% on the news <b>already</b>.', symbol: 'AMD' },
        { decision: 'hold', reason: 'The premise still stands.', symbol: 'MU' },
      ],
      watching: [
        {
          direction: 'bullish',
          symbol: 'RKLB',
          thesis: 'Neutron cadence reprices launch margin.',
          trigger: 'Enter 2027 calls under $22 <script>x</script>.',
        },
      ],
    })
    expect(html).toContain('No active theses')
    expect(html.indexOf('No active theses')).toBeLessThan(html.indexOf('Watching'))
    expect(html.indexOf('Watching')).toBeLessThan(html.indexOf('Held &amp; passed'))
    expect(html.indexOf('Held &amp; passed')).toBeLessThan(html.indexOf('Headlines'))
    expect(html).toContain('Enter 2027 calls under $22 &lt;script&gt;x&lt;/script&gt;.')
    expect(html).toContain('<span>Pass</span>')
    expect(html).toContain('<span>Held</span>')
    expect(html).toContain('Up 40% on the news &lt;b&gt;already&lt;/b&gt;.')
    expect(html).toMatch(/<button[^>]*title="Open RKLB in Watch"[^>]*>RKLB<\/button>/)
    expect(html).toMatch(/<button[^>]*title="Open AMD in Watch"[^>]*>AMD<\/button>/)
    expect(html).not.toContain('Open MU in Watch')
  })

  it('shows no watching or passed sections on a legacy brief without them', () => {
    const html = render(dailyBriefFixture)
    expect(html).not.toContain('Watching')
    expect(html).not.toContain('Passed')
  })

  it('says so when nothing has been published and links to the archive', () => {
    const html = render(undefined)
    expect(html).toContain('No DD yet')
    expect(html).toContain('href="/briefs"')
  })

  it('renders the Living DD Hub with active theses, monitoring check-ins, persistent watch setups, and closed track record', () => {
    const html = renderToStaticMarkup(createElement(BriefScreen, {
      latest: {
        ...dailyBriefFixture,
        recommendations: [],
        reviewed: [
          { decision: 'hold', reason: 'Still holding.', symbol: 'CHWY' },
          { decision: 'pass', reason: 'Too pricey.', symbol: 'AMD' },
        ],
      },
      listed: new Set(['CHWY', 'NVDA', 'AMD']),
      onSymbol: () => undefined,
      theses: {
        active: [{
          authorKind: 'house',
          byline: null,
          closeReason: null,
          closedAt: null,
          closedDate: null,
          direction: 'bullish',
          entryPrice: 30,
          entrySpyPrice: 600,
          exitPrice: null,
          exitSpyPrice: null,
          horizon: '6-12m LEAPS',
          id: 'chwy-2026-12-17',
          killSwitch: 'Active customers decline YoY.',
          lastReviewedDate: '2026-12-18',
          model: 'gemini-3.1-pro',
          openedAt: '2026-12-17T14:30:00.000Z',
          openedDate: '2026-12-17',
          sourceBriefId: 'brief-2026-12-17',
          status: 'active',
          symbol: 'CHWY',
          thesisMarkdown: 'Autoship ad margin expansion.',
          trade: 'Buy CHWY 30c 1/15/27',
          score: { asOf: '2026-12-18', movePercent: 10, vsSpyPercent: 9 },
          updates: [
            {
              id: 'chwy-2026-12-17:2026-12-18:hold',
              kind: 'hold',
              marketDate: '2026-12-18',
              note: 'Autoship retention confirmed.',
              recordedAt: '2026-12-18T14:30:00.000Z',
              sourceBriefId: 'brief-2026-12-18',
              spyPrice: 606,
              thesisId: 'chwy-2026-12-17',
              trade: null,
              underlyingPrice: 33,
            },
          ],
          variant: 'Street misses sponsored ads margin.',
        }],
        closed: [{
          authorKind: 'house',
          byline: null,
          closeReason: 'Target reached.',
          closedAt: '2026-12-18T14:30:00.000Z',
          closedDate: '2026-12-18',
          direction: 'bullish',
          entryPrice: 150,
          entrySpyPrice: 600,
          exitPrice: 180,
          exitSpyPrice: 606,
          horizon: '6-12m LEAPS',
          id: 'orcl-2026-12-15',
          killSwitch: null,
          lastReviewedDate: '2026-12-18',
          model: 'gemini-3.1-pro',
          openedAt: '2026-12-15T14:30:00.000Z',
          openedDate: '2026-12-15',
          sourceBriefId: 'brief-2026-12-15',
          status: 'closed',
          symbol: 'ORCL',
          thesisMarkdown: 'OCI backlog.',
          trade: 'ORCL 1/15/27: Buy 180c Sell 220c',
          score: { asOf: '2026-12-18', movePercent: 20, vsSpyPercent: null },
          updates: [],
          variant: null,
        }],
        latestBriefDate: '2026-12-18',
        watching: [{
          direction: 'bullish',
          firstWatchedDate: '2026-12-15',
          lastWatchedDate: '2026-12-18',
          promotedThesisId: null,
          sourceBriefId: 'brief-2026-12-18',
          status: 'watching',
          symbol: 'NVDA',
          thesis: 'Rubin rack cycle.',
          trigger: 'Enter on dip below $170.',
        }],
      },
    }))
    expect(html).toContain('Active DD')
    expect(html).toContain('href="/dd/chwy-2026-12-17"')
    expect(html).toContain('Autoship retention confirmed.')
    expect(html).toContain('+10%')
    expect(html).toContain('Track record')
    expect(html).toContain('+20%')
    expect(html).toContain('href="/dd/orcl-2026-12-15"')
    expect(html).toContain('Target reached.')
    expect(html).toContain('Enter on dip below $170.')
    // Hold already shown on CHWY's active thesis card is not duplicated in Passed.
    expect(html).toContain('Too pricey.')
    expect(html).not.toContain('Still holding.')
  })

  it('keeps Play/Watch/Pass labels in the DD rail when Yahoo EOD closes are present without IV rank', () => {
    const html = renderToStaticMarkup(createElement(BriefScreen, {
      latest: dailyBriefFixture,
      listed: new Set(['NVDA']),
      onSymbol: () => undefined,
      tickers: [{
        assetType: 'stock',
        changePercent: -2.5,
        name: 'NVIDIA Corporation',
        price: 150.34,
        priceAsOf: '2026-12-29',
        priceSource: 'yahoo-eod',
        symbol: 'NVDA',
      }],
    }))
    expect(html).toContain('$150.34')
    expect(html).toContain('−2.5%')
    expect(html).toContain('<span class="brief-ticker-muted">Thesis</span>')
    expect(html).not.toContain('<span class="brief-ticker-iv unavailable">—</span>')
  })
})

describe('brief publication line', () => {
  it('keeps the date when the New York day differs from the market day', () => {
    expect(publishedLabel({ marketDate: '2026-09-25', publishedAt: '2026-09-26T02:00:00.000Z' })).toBe('10:00 PM EDT')
    expect(publishedLabel({ marketDate: '2026-09-25', publishedAt: '2026-09-28T14:00:00.000Z' })).toBe('Sep 28, 2026, 10:00 AM EDT')
  })
})
