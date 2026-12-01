import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { BriefScreen, publishedLabel } from '../src/components/brief-screen'
import { type DailyBrief } from '../src/domain/brief'
import { dailyBriefFixture } from './fixtures/market'

function render(latest: DailyBrief | undefined): string {
  return renderToStaticMarkup(createElement(BriefScreen, { latest, listed: new Set(['NVDA', 'AMD']), onSymbol: () => undefined }))
}

describe('the brief screen', () => {

  it('renders model markup as text, never as HTML', () => {
    const html = render({
      ...dailyBriefFixture,
      recommendations: [{ ...dailyBriefFixture.recommendations[0]!, thesis: '<img src=x onerror=alert(1)> and [x](javascript:alert(1))' }],
    })
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).not.toContain('href="javascript:')
    expect(html).toContain('[x](javascript:alert(1))')
  })

  it('puts the trades before the headlines, and shows a headline as its title, snippet and host', () => {
    const html = render({
      ...dailyBriefFixture,
      links: [
        { url: 'https://www.reuters.com/markets/us/capex-2026', title: 'Capex <b>holds</b>', snippet: 'Hyperscalers keep spending.' },
        { url: 'https://www.bloomberg.com/news/x' },
      ],
    })
    expect(html.indexOf('aria-label="Trades"')).toBeLessThan(html.indexOf('Headlines'))
    expect(html).not.toContain('Reading')
    expect(html).toContain('Capex &lt;b&gt;holds&lt;/b&gt;')
    expect(html).toContain('Hyperscalers keep spending.')
    expect(html).toContain('>www.reuters.com<')
    // A titled headline does not repeat its URL as text; an untitled one is titled by its host,
    // with its path, never a title derived from the slug.
    expect(html).not.toContain('>https://www.reuters.com/markets/us/capex-2026')
    expect(html).toContain('<span class="brief-headline-title">www.bloomberg.com<')
    expect(html).toContain('>/news/x<')
    expect(html).toContain('href="https://www.bloomberg.com/news/x"')
    expect(html).toContain('rel="noreferrer" target="_blank"')
  })

  it('shows only the latest brief and sends the reader to the archive for the days before it', () => {
    const html = render(dailyBriefFixture)
    expect(html).toMatch(/<a[^>]*href="\/briefs"[^>]*>Earlier briefs<\/a>/)
    expect(html).not.toContain('Previous')
    expect(html).not.toContain('/positions')
  })

  it('says why each reviewed name was left alone, between the trades and the headlines', () => {
    const html = render({
      ...dailyBriefFixture,
      recommendations: [],
      reviewed: [
        { decision: 'pass', reason: 'Up 40% on the news <b>already</b>.', symbol: 'AMD' },
        { decision: 'hold', reason: 'The premise still stands.', symbol: 'MU' },
      ],
    })
    expect(html).toContain('No trades')
    expect(html.indexOf('No trades')).toBeLessThan(html.indexOf('Reviewed'))
    expect(html.indexOf('Reviewed')).toBeLessThan(html.indexOf('Headlines'))
    expect(html).toContain('<span>No trade</span>')
    expect(html).toContain('<span>Held</span>')
    expect(html).toContain('Up 40% on the news &lt;b&gt;already&lt;/b&gt;.')
    // A name opens in Watch only when the market in hand carries it.
    expect(html).toMatch(/<button[^>]*title="Open AMD in Watch"[^>]*>AMD<\/button>/)
    expect(html).not.toContain('Open MU in Watch')
  })

  it('shows no review on a brief stored before reviews were sent', () => {
    expect(render(dailyBriefFixture)).not.toContain('Reviewed')
  })

  it('says so when nothing has been published', () => {
    const html = render(undefined)
    expect(html).toContain('No brief yet')
  })
})

describe('brief publication line', () => {

  it('keeps the date when the New York day differs from the market day', () => {
    // 02:00 UTC on Sep 26 is still Sep 25 in New York, so that is the same day...
    expect(publishedLabel({ marketDate: '2026-09-25', publishedAt: '2026-09-26T02:00:00.000Z' })).toBe('10:00 PM EDT')
    // ...while a republication days later names its own date.
    expect(publishedLabel({ marketDate: '2026-09-25', publishedAt: '2026-09-28T14:00:00.000Z' })).toBe('Sep 28, 2026, 10:00 AM EDT')
  })
})
