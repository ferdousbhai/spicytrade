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

  it('puts plays before headlines, and shows a headline as its title, snippet and host', () => {
    const html = render({
      ...dailyBriefFixture,
      links: [
        { url: 'https://www.reuters.com/markets/us/capex-2026', title: 'Capex <b>holds</b>', snippet: 'Hyperscalers keep spending.' },
        { url: 'https://www.bloomberg.com/news/x' },
      ],
    })
    expect(html.indexOf('aria-label="Plays"')).toBeLessThan(html.indexOf('Headlines'))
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
    expect(html).toContain('No active plays')
    expect(html.indexOf('No active plays')).toBeLessThan(html.indexOf('Watching'))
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
})

describe('brief publication line', () => {
  it('keeps the date when the New York day differs from the market day', () => {
    expect(publishedLabel({ marketDate: '2026-09-25', publishedAt: '2026-09-26T02:00:00.000Z' })).toBe('10:00 PM EDT')
    expect(publishedLabel({ marketDate: '2026-09-25', publishedAt: '2026-09-28T14:00:00.000Z' })).toBe('Sep 28, 2026, 10:00 AM EDT')
  })
})
