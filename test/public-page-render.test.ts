// @vitest-environment jsdom

import { createElement, type ReactElement } from 'react'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BriefArchivePage, BriefPage } from '../src/components/brief-page'
import { DdWorkbenchPanels } from '../src/components/dd-workbench-panels'
import { briefArchiveHead, briefPageHead, publicPageHead, symbolPageHead } from '../src/components/public-page-head'
import { SymbolPage } from '../src/components/symbol-page'
import type { SymbolDdResearchResponse } from '../src/domain/fundamentals'
import { type SymbolPageData } from '../src/domain/public-page'
import { Route as RootRoute } from '../src/routes/__root'
import { ThesisPage } from '../src/components/thesis-page'
import { quoteCollection } from '../src/data/member-quotes'
import { TASTYTRADE_CONNECTED_COOKIE } from '../src/domain/tastytrade-connection'
import { type ThesisWithUpdates } from '../src/domain/thesis'
import { dailyBriefFixture, marketSnapshotFixture, memberQuotesFixture } from './fixtures/market'

afterEach(() => {
  cleanup()
  document.cookie = `${TASTYTRADE_CONNECTED_COOKIE}=; Max-Age=0`
  if (quoteCollection.size) quoteCollection.delete([...quoteCollection.keys()])
})

/** A browser holding a tastytrade login, with NVDA already quoted on it. */
function connectMember(): void {
  document.cookie = `${TASTYTRADE_CONNECTED_COOKIE}=1`
  const quote = memberQuotesFixture().find(({ symbol }) => symbol === 'NVDA')!
  quoteCollection.insert(quote)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ quotes: [quote] })))
}

/**
 * The real tree would pull in every API route, so the page renders under a bare root beside
 * stand-ins for the routes its links name: enough for the router to write each href.
 */
async function renderPage(page: ReactElement): Promise<HTMLElement> {
  // The router scrolls to the top after a load; jsdom has no viewport to scroll.
  vi.stubGlobal('scrollTo', () => undefined)
  const root = createRootRoute()
  const paths = ['/watch', '/dd', '/terms', '/privacy', '/disclosures', '/briefs', '/briefs/$date', '/options/$symbol']
  const routes = [
    createRoute({ component: () => page, getParentRoute: () => root, path: '/' }),
    ...paths.map((path) => createRoute({ getParentRoute: () => root, path })),
  ]
  const router = createRouter({ history: createMemoryHistory({ initialEntries: ['/'] }), routeTree: root.addChildren(routes) })
  await router.load()
  // SAFETY: the provider is typed for the app's registered router; this stand-in tree has the same shape.
  return render(createElement(RouterProvider, { router } as never)).container
}

const hrefs = (container: HTMLElement) => [...container.querySelectorAll('a')].map((link) => link.getAttribute('href'))

const HOSTILE = '<script>alert(1)</script>'
const nvda = marketSnapshotFixture().tickers.find((ticker) => ticker.symbol === 'NVDA')!

const symbolPage: SymbolPageData = {
  catalysts: [{
    confidence: 'estimated',
    date: '2026-09-22',
    description: `Roadmap ${HOSTILE}`,
    id: 'exa:NVDA:investor-event:2026-09-22',
    kind: 'investor-event',
    sourceUrl: 'https://investor.nvidia.com/events/default.aspx',
    symbol: 'NVDA',
    timing: 'pre-market',
    title: 'Investor <b>day</b>',
    updatedAt: '2026-08-13T13:31:00.000Z',
  }],
  readAt: '2026-08-13T13:31:00.000Z',
  ticker: { ...nvda, name: 'NVIDIA <i>Corporation</i> - Common Stock' },
}

describe('symbol page', () => {
  it('shows a public reader the calendar and no price, volatility or payoff of any kind', async () => {
    const container = await renderPage(createElement(SymbolPage, { page: symbolPage }))
    const text = container.textContent ?? ''
    expect(container.querySelector('h1')?.textContent).toBe('NVDA options')
    expect(text).not.toMatch(/IV rank|IV percentile|Payoff calculator|52-week/)
    expect(container.querySelector('.symbol-hero-metrics')).toBeNull()
    expect(text).toContain('Sep 22, 2026 · investor day · estimated · Pre-market')
    expect(text).toContain('Not financial advice.')
    expect(hrefs(container)).toEqual(expect.arrayContaining([
      '/watch', '/briefs', '/disclosures', 'https://glama.ai/mcp/connectors/trade.spicy/mcp', 'https://investor.nvidia.com/events/default.aspx',
    ]))
  })

  it('adds a connected member\'s own quote and the payoff calculator priced from it', async () => {
    connectMember()
    const text = (await renderPage(createElement(SymbolPage, { page: symbolPage }))).textContent ?? ''
    expect(text).toContain('IV rank72')
    expect(text).toContain('IV percentile81')
    expect(text).toContain('Price$191.68')
    expect(text).toContain('Payoff calculator')
    expect(text).toContain('compare breakeven, max loss, liquidity')
    expect(text).not.toContain('preview_order')
  })

  it('keeps provider and model text as text, never markup', async () => {
    const container = await renderPage(createElement(SymbolPage, { page: symbolPage }))
    expect(container.querySelector('main script, main i, main b')).toBeNull()
    expect(container.textContent).toContain(HOSTILE)
    expect(container.textContent).toContain('NVIDIA <i>Corporation</i>')
    expect(container.textContent).toContain('Investor <b>day</b>')
    // An older morning's call is on that brief's own page, never carried onto the symbol's.
    expect(container.querySelector('.brief-card')).toBeNull()
  })

  it('says that an empty calendar is not a search', async () => {
    const container = await renderPage(createElement(SymbolPage, { page: { ...symbolPage, catalysts: [] } }))
    expect(container.textContent).toContain('None on file; this page does not run a search.')
  })

  it('uses a Unicode minus sign on 52-week drawdown labels', async () => {
    const container = await renderPage(createElement(SymbolPage, {
      page: {
        ...symbolPage,
        ticker: { ...symbolPage.ticker, price: 115, priceAsOf: '2026-12-29', priceSource: 'yahoo-eod', yearHigh: 250, yearLow: 100 },
      },
    }))
    expect(container.textContent).toContain('(−54% off high)')
    expect(container.textContent).not.toContain('(-54% off high)')
  })

  it('renders DD positioning KPIs in a multi-column grid, labels Yahoo quarterly statements neutrally, and cleans redundant SEC filing noise', async () => {
    const research: SymbolDdResearchResponse = {
      filings: {
        data: {
          cik: '0001437107',
          entityName: 'Warner Bros. Discovery, Inc.',
          filings: [
            { accessionNumber: '0001437107-26-000010', category: 'event', description: '8-K', filingDate: '2026-12-20', form: '8-K', url: 'https://www.sec.gov/Archives/edgar/data/1437107/10/d1.htm' },
            { accessionNumber: '0001437107-26-000009', category: 'insider', description: 'PRIMARY DOCUMENT', filingDate: '2026-12-18', form: '4', url: 'https://www.sec.gov/Archives/edgar/data/1437107/09/d2.htm' },
            { accessionNumber: '0001437107-26-000008', category: 'dilution', description: 'EX-FILING FEES', filingDate: '2026-12-10', form: 'S-3ASR', url: 'https://www.sec.gov/Archives/edgar/data/1437107/08/d3.htm' },
            { accessionNumber: '0001437107-26-000007', category: 'periodic', description: 'Quarterly report on Form 10-Q', filingDate: '2026-11-05', form: '10-Q', reportDate: '2026-09-30', url: 'https://www.sec.gov/Archives/edgar/data/1437107/07/d4.htm' },
          ],
          flags: { activistFilings90d: 0, dilutionFilings180d: 1, form4Count30d: 1 },
          provider: 'sec-edgar',
        },
        fetchedAt: '2026-12-29T12:00:00.000Z',
        status: 'ready',
      },
      fundamentals: { data: null, fetchedAt: null, status: 'unavailable' },
      positioning: {
        data: {
          adrQuarterly: [{ endDate: '2026-09-30', fiscalLabel: "Q3 '26", operatingMarginPercent: -0.8, revenue: 8_500_000_000 }],
          delayNote: 'Delayed market, insider, and bi-monthly short-interest snapshot via Yahoo Finance',
          estimates: [],
          insiderTransactions: [
            { filerName: 'DOE JANE', kind: 'other', shares: 11_000, startDate: '2026-12-04', transactionText: 'Transaction' },
            { filerName: 'ROE RICHARD', kind: 'sale', shares: 2_000, startDate: '2026-12-03', transactionText: 'Sale at price 12.50 per share.', value: 25_000 },
          ],
          ownership: { heldPercentInsiders: 2.1, heldPercentInstitutions: 71.4 },
          provider: 'yahoo-finance',
          shortInterest: { shortPercentOfFloat: 5.4, shortRatioDays: 3.2 },
          valuation: { beta: 1.4 },
        },
        fetchedAt: '2026-12-29T12:00:00.000Z',
        status: 'ready',
      },
      symbol: 'WBD',
    }

    const container = await renderPage(createElement(DdWorkbenchPanels, { initialResearch: research, symbol: 'WBD' }))
    expect(container.querySelector('dl.symbol-readings-grid.dd-positioning-grid')).not.toBeNull()
    expect(container.textContent).toContain('Yahoo Finance quarterly statements')
    expect(container.textContent).not.toContain('non-US ADR')
    expect(container.textContent).toContain('−0.8%')
    // Neither margin nor net cash is reported in any period, so neither column is drawn.
    expect([...container.querySelectorAll('.dd-financials-table thead th')].map((cell) => cell.textContent))
      .toEqual(['Period', 'Revenue', 'YoY', 'Op %', 'FCF', 'Shares YoY'])
    // The provider's bare "Transaction" is dropped; a described trade keeps its words and value.
    const insiderRows = [...container.querySelectorAll('.dd-insiders-list li')].map((row) => row.textContent)
    expect(insiderRows[0]).toBe('FilingDOE JANE11K shDec 4, 2026')
    expect(insiderRows[1]).toContain('Sale at price 12.50 per share.')
    const filingRows = [...container.querySelectorAll('.dd-filings-list li')].map((row) => ({
      desc: row.querySelector('.dd-filing-desc')?.textContent,
      form: row.querySelector('.dd-filing-form')?.textContent,
      tag: row.querySelector('.dd-filing-tag')?.textContent,
    }))
    expect(filingRows).toEqual([
      { desc: 'Current report', form: '8-K', tag: 'Event' },
      { desc: 'Insider transaction', form: '4', tag: 'Insider' },
      { desc: 'Shelf registration', form: 'S-3ASR', tag: 'Dilution' },
      { desc: 'Quarterly report on Form 10-Q', form: '10-Q', tag: 'Periodic' },
    ])
  })
})

describe('thesis page', () => {
  const thesis: ThesisWithUpdates = {
    authorKind: 'house', byline: null, closeReason: null, closedAt: null, closedDate: null, direction: 'bearish',
    entryPrice: null, entrySpyPrice: null, exitPrice: null, exitSpyPrice: null,
    horizon: null, id: 'nvda-2026-08-10', killSwitch: null, lastReviewedDate: '2026-08-13', model: null,
    openedAt: '2026-08-10T13:35:00.000Z', openedDate: '2026-08-10',
    score: { asOf: '2026-08-13', movePercent: -4.2, vsSpyPercent: 5.1 },
    sourceBriefId: 'brief-2026-08-10', status: 'active', symbol: 'NVDA', thesisMarkdown: 'Stretched.',
    trade: 'Buy NVDA 180p 10/16/26', updates: [], variant: null,
  }
  const page = { catalysts: [], evidence: [], hasSymbolPage: true, readAt: '2026-08-13T15:00:00.000Z', thesis }

  it('scores the call in percentages with entry and Yahoo close prices when present', async () => {
    const container = await renderPage(createElement(ThesisPage, { page }))
    const scoreboard = container.querySelector('.thesis-scoreboard')
    expect(scoreboard?.textContent).toBe('Spot move to Aug 13, 2026−4.2%vs SPY+5.1%')
    // A fall is a bearish call working.
    expect(scoreboard?.querySelector('[data-tone]')?.getAttribute('data-tone')).toBe('up')
    expect(container.textContent).toContain('Impersonal market commentary for all readers')

    const priced = await renderPage(createElement(ThesisPage, {
      page: {
        ...page,
        thesis: { ...thesis, entryPrice: 198.5 },
        ticker: { name: 'NVIDIA', price: 190.16, priceAsOf: '2026-08-12', priceSource: 'yahoo-eod', symbol: 'NVDA' },
      },
    }))
    expect(priced.querySelector('.thesis-scoreboard')?.textContent).toContain('Spot at pub$198.50')
    expect(priced.querySelector('.thesis-scoreboard')?.textContent).toContain('Close Aug 12, 2026$190.16')
    expect(priced.textContent).toContain('Payoff calculator')
  })

  it('leaves out a score the store could not make', async () => {
    const container = await renderPage(createElement(ThesisPage, { page: { ...page, hasSymbolPage: false, thesis: { ...thesis, score: null } } }))
    expect(container.querySelector('.thesis-scoreboard')?.textContent).toBe('')
    expect(hrefs(container)).not.toContain('/options/NVDA')
  })

  it('adds the current price for a connected member', async () => {
    connectMember()
    const container = await renderPage(createElement(ThesisPage, { page }))
    expect(container.querySelector('.thesis-scoreboard')?.textContent).toContain('Now$191.68')
  })
})

describe('brief pages', () => {
  const brief = {
    ...dailyBriefFixture,
    links: [{ snippet: `Snippet ${HOSTILE}`, title: 'Capex <img src=x onerror=alert(1)>', url: 'https://www.reuters.com/markets/us/capex-2026' }],
    recommendations: [
      { ...dailyBriefFixture.recommendations[0]!, thesis: `**Catalyst:** capex.\n\n- IV rank 22.\n\n${HOSTILE}\n\n[bad](javascript:alert(1))` },
      { direction: 'bearish' as const, symbol: 'TSLA', thesis: 'Unlisted.', trade: 'Buy TSLA 300p' },
    ],
    reviewed: [
      { decision: 'pass' as const, reason: `Already up 40% on the news ${HOSTILE}`, symbol: 'AMD' },
      { decision: 'hold' as const, reason: 'The premise still stands.', symbol: 'MU' },
    ],
  }
  const page = { brief, newerMarketDate: '2026-08-14', olderMarketDate: '2026-08-12', symbolsWithPages: ['NVDA', 'AMD'] }

  it('lists each name reviewed and left alone with the decision and the reason, after the trades', async () => {
    const container = await renderPage(createElement(BriefPage, { page }))
    const rows = [...container.querySelectorAll('.brief-reviewed li')].map((row) => row.textContent)
    expect(rows).toEqual([`AMDPassAlready up 40% on the news ${HOSTILE}`, 'MUHeldThe premise still stands.'])
    const text = container.textContent ?? ''
    expect(text.indexOf('Buy TSLA 300p')).toBeLessThan(text.indexOf('Held & passed'))
    expect(text.indexOf('Held & passed')).toBeLessThan(text.indexOf('Headlines'))
    // A reviewed name is linked on the same rule as a traded one: only when it has a page.
    expect(hrefs(container)).toContain('/options/AMD')
    expect(hrefs(container)).not.toContain('/options/MU')
  })

  it('shows no review section on a brief stored before reviews were sent', async () => {
    const { reviewed: _reviewed, ...unreviewed } = brief
    const container = await renderPage(createElement(BriefPage, { page: { ...page, brief: unreviewed } }))
    expect(container.querySelector('.brief-reviewed-section')).toBeNull()
  })

  it('prints each trade, thesis and headline as text and links the archive neighbours', async () => {
    const container = await renderPage(createElement(BriefPage, { page }))
    const text = container.textContent ?? ''
    expect(container.querySelector('h1')?.textContent).toBe('Options brief, Aug 13, 2026')
    const tradeHeadings = [...container.querySelectorAll('.public-brief-trade h2')].map((heading) => heading.textContent)
    expect(tradeHeadings).toEqual(['NVDA', 'TSLA'])
    const directionPills = [...container.querySelectorAll('.public-brief-trade .brief-dir-pill')].map((pill) => pill.textContent)
    expect(directionPills).toEqual(['Bullish', 'Bearish'])
    expect(text).toContain('Buy NVDA 205c 10/16/26')
    expect(text).toContain('@cf/zai-org/glm-5.3')
    expect(container.querySelector('.site-title p')).toBeNull()
    expect(text).toContain('Not financial advice.')
    expect(container.querySelector('.thesis li')?.textContent).toBe('IV rank 22.')
    expect(container.querySelector('time[datetime="2026-08-13T13:35:00.000Z"]')).not.toBeNull()
    const links = hrefs(container)
    expect(links).toEqual(expect.arrayContaining(['/briefs/2026-08-12', '/briefs/2026-08-14', '/briefs', '/options/NVDA', '/disclosures']))
    // A name the snapshot no longer shows has no page, so it is printed without a link to a 404.
    expect(links).not.toContain('/options/TSLA')
  })

  it('escapes model and third-party text and publishes no uncitable address', async () => {
    const container = await renderPage(createElement(BriefPage, { page }))
    expect(container.querySelector('main script, main img')).toBeNull()
    expect(container.textContent).toContain(HOSTILE)
    expect(container.textContent).toContain('Capex <img src=x onerror=alert(1)>')
    expect(hrefs(container).some((href) => href?.startsWith('javascript:'))).toBe(false)
  })

  it('omits a neighbour the archive does not have and says when a brief argued nothing', async () => {
    const container = await renderPage(createElement(BriefPage, {
      page: { brief: { ...brief, recommendations: [] }, newerMarketDate: null, olderMarketDate: null, symbolsWithPages: [] },
    }))
    expect(container.textContent).toContain('No trades')
    expect(container.textContent).not.toContain('Previous')
    expect(container.textContent).not.toContain('Next')
  })

  it('lists the archive newest first as given, linking each market date and marking legacy issues', async () => {
    const container = await renderPage(createElement(BriefArchivePage, {
      briefs: [
        { marketDate: '2026-08-14', reviewed: ['AMD', 'MU'], symbols: [], watching: ['RKLB'] },
        { archived: true, marketDate: '2026-08-13', reviewed: ['TSLA'], symbols: ['NVDA', 'BRK/B'] },
        { marketDate: '2026-08-12', reviewed: [], symbols: [] },
      ],
    }))
    const rows = [...container.querySelectorAll('.public-brief-archive li')].map((row) => row.textContent)
    expect(rows).toEqual([
      'Aug 14, 2026Watching RKLB · Reviewed AMD, MU',
      'Aug 13, 2026LegacyNVDA, BRK/B · Reviewed TSLA',
      'Aug 12, 2026No trades',
    ])
    expect(container.querySelector('.site-title p')).toBeNull()
    expect(container.textContent).not.toContain('Record since')
    expect(container.textContent).not.toContain('Cash days')
    expect(hrefs(container)).toEqual(expect.arrayContaining(['/briefs/2026-08-13', '/briefs/2026-08-12', '/dd', '/briefs/feed.xml']))
    expect(hrefs(container)).not.toContain('/positions')
    const empty = await renderPage(createElement(BriefArchivePage, { briefs: [] }))
    expect(empty.textContent).toContain('No briefs yet.')
  })
})

describe('public page heads', () => {
  const metaContent = (head: { meta: Array<{ content?: string; name?: string; property?: string; title?: string }> }, key: string) =>
    head.meta.find((entry) => entry.name === key || entry.property === key)?.content

  it('titles a symbol page without a figure, names the company, and gives the canonical address', () => {
    const head = symbolPageHead({ name: 'NVIDIA Corporation - Common Stock', symbol: 'NVDA' })
    expect(head.meta[0]).toEqual({ title: 'NVDA options research: catalysts, filings and financials | spicytrade' })
    expect(head.meta[0]?.title).not.toMatch(/\d/)
    expect(metaContent(head, 'description')).toContain('NVIDIA Corporation (NVDA) options research')
    expect(metaContent(head, 'og:title')).toBe(head.meta[0]?.title)
    expect(head.links).toEqual([{ href: 'https://spicy.trade/options/NVDA', rel: 'canonical' }])
    expect(symbolPageHead({ name: 'Berkshire Hathaway Inc. Class B Common Stock', symbol: 'BRK/B' }).links[0]?.href)
      .toBe('https://spicy.trade/options/BRK%2FB')
  })

  it('titles a brief by its market date and names, and the archive by what it is', () => {
    const head = briefPageHead(dailyBriefFixture)
    expect(head.meta[0]).toEqual({ title: 'Options brief for Aug 13, 2026: NVDA | spicytrade' })
    expect(head.links).toEqual([{ href: 'https://spicy.trade/briefs/2026-08-13', rel: 'canonical' }])
    expect(metaContent(briefPageHead({ marketDate: '2026-08-13', recommendations: [] }), 'description')).toContain('no trades')
    expect(metaContent(briefPageHead({
      marketDate: '2026-08-13', recommendations: [],
      reviewed: [{ decision: 'pass', reason: 'r', symbol: 'AMD' }, { decision: 'hold', reason: 'r', symbol: 'MU' }],
    }), 'description')).toBe('The spicytrade daily options DD for Aug 13, 2026: no trades, why AMD and MU were reviewed and left alone, with the morning\'s links.')
    expect(briefArchiveHead().links).toEqual([{ href: 'https://spicy.trade/briefs', rel: 'canonical' }])
  })

  it('emits image MIME and alt metadata on the root and caps long descriptions to 200 characters', () => {
    // SAFETY: `__root` `head` takes no arguments.
    const rootHead = RootRoute.options.head?.({} as never)
    const rootMeta = rootHead && 'meta' in rootHead ? rootHead.meta : []
    expect(rootMeta).toEqual(expect.arrayContaining([
      { content: 'yes', name: 'mobile-web-app-capable' },
      { content: 'image/png', property: 'og:image:type' },
      expect.objectContaining({ property: 'og:image:alt' }),
      expect.objectContaining({ name: 'twitter:image:alt' }),
    ]))
    expect((rootMeta ?? []).some((entry) => entry !== undefined && 'name' in entry && entry.name === 'apple-mobile-web-app-capable')).toBe(false)

    const longHead = publicPageHead({
      description: `Line one\n${'word '.repeat(60)}`,
      path: '/privacy',
      title: 'Privacy',
    })
    const description = metaContent(longHead, 'description') ?? ''
    expect(description.length).toBeLessThanOrEqual(200)
    expect(description).not.toContain('\n')
    expect(metaContent(longHead, 'og:url')).toBe('https://spicy.trade/privacy')
    expect(metaContent(longHead, 'twitter:title')).toBe('Privacy | spicytrade')
  })
})
