import { describe, expect, it, vi } from 'vitest'

import { type JsonObject } from '../src/domain/json-payload'
import { createYahooFinanceClient } from '../src/server/yahoo-finance-client'

/*
 * Bodies and exchanges follow live Yahoo responses, and for consent the exchange European visitors
 * get, so a decoder that drifts from the wire format fails here rather than in production.
 */

type SentRequest = { body: string | undefined; cookies: string; method: string; url: URL }

const QUOTE_PAGE = 'https://finance.yahoo.com/quote/AAPL'
const CRUMB_PATH = '/v1/test/getcrumb'
const VISITOR = 'A1=visitor; Max-Age=31557600; Domain=.yahoo.com; Path=/; SameSite=Lax; Secure; HttpOnly'
const INVALID_CRUMB = { finance: { error: { code: 'Unauthorized', description: 'Invalid Crumb' }, result: null } }
const WINDOW = { interval: '1d', period1: '2026-08-13', period2: '2026-08-15' } as const
const PERIOD = { period1: '2026-01-01', period2: '2026-12-19' }

function page(status: number, headers: [string, string][] = [], body: string | null = null): Response {
  return new Response(body, { headers, status })
}

function yahoo(reply: (request: SentRequest) => Response) {
  const sent: SentRequest[] = []
  const client = createYahooFinanceClient(async (input, init) => {
    const request = new Request(input, init)
    const body = init?.body?.toString()
    sent.push({ body, cookies: request.headers.get('cookie') ?? '', method: request.method, url: new URL(request.url) })
    return reply(sent.at(-1)!)
  })
  return { client, paths: () => sent.map(({ url }) => url.pathname), sent }
}

/** Yahoo's session pages behaving normally, issuing `crumb1`, `crumb2`, and so on. */
function withSession(reply: (request: SentRequest) => Response) {
  let crumbs = 0
  return yahoo((request) => {
    if (request.url.href === QUOTE_PAGE) return page(301, [['location', `${QUOTE_PAGE}/`], ['set-cookie', VISITOR]])
    if (request.url.pathname === CRUMB_PATH) return page(200, [], `crumb${++crumbs}`)
    return reply(request)
  })
}

function summary(modules: JsonObject): Response {
  return Response.json({ quoteSummary: { error: null, result: [modules] } })
}

describe('Yahoo session', () => {
  it('opens one session and reuses its cookies and crumb', async () => {
    const { client, paths, sent } = withSession(() => summary({}))

    await client.quoteSummary('CHWY')
    await client.quoteSummary('BRK-B')

    expect(paths()).toEqual([
      '/quote/AAPL',
      CRUMB_PATH,
      '/v10/finance/quoteSummary/CHWY',
      '/v10/finance/quoteSummary/BRK-B',
    ])
    expect(sent.map(({ cookies }) => cookies)).toEqual(['', 'A1=visitor', 'A1=visitor', 'A1=visitor'])
    expect(Object.fromEntries(sent[3]!.url.searchParams)).toEqual({
      crumb: 'crumb1',
      formatted: 'false',
      modules: 'calendarEvents,defaultKeyStatistics,earningsTrend,insiderTransactions,majorHoldersBreakdown,summaryDetail',
    })
  })

  it('replaces a session whose crumb Yahoo no longer accepts, once', async () => {
    let accepted = 'crumb1'
    const { client, paths } = withSession(({ url }) => (
      url.searchParams.get('crumb') === accepted ? summary({}) : Response.json(INVALID_CRUMB, { status: 401 })
    ))
    const sessions = () => paths().filter((path) => path === CRUMB_PATH).length

    await client.quoteSummary('CHWY')
    accepted = 'crumb2'
    await expect(client.quoteSummary('CHWY')).resolves.toEqual({})
    expect(sessions()).toBe(2)

    // A crumb refused while new is reported rather than retried.
    accepted = 'none'
    await expect(client.quoteSummary('CHWY')).rejects.toThrow('YahooFinance:http-401')
    expect(sessions()).toBe(3)
  })

  it('reports a refused or empty crumb, and tries again on the next read', async () => {
    let crumb = () => page(429, [], 'Too Many Requests')
    const { client } = yahoo(({ url }) => {
      if (url.pathname === CRUMB_PATH) return crumb()
      return url.href === QUOTE_PAGE ? page(200, [['set-cookie', VISITOR]], '<html>') : summary({})
    })

    await expect(client.quoteSummary('CHWY')).rejects.toThrow('YahooFinance:crumb-http-429')
    crumb = () => page(200, [], '')
    await expect(client.quoteSummary('CHWY')).rejects.toThrow('YahooFinance:no-crumb')
    crumb = () => page(200, [], 'fresh')
    await expect(client.quoteSummary('CHWY')).resolves.toEqual({})
  })

  it('accepts the European cookie-consent form', async () => {
    const form = 'https://consent.yahoo.com/v2/collectConsent?sessionId=3_cc'
    const copy = 'https://guce.yahoo.com/copyConsent?sessionId=3_cc'
    const replies = new Map<string, () => Response>([
      [`GET ${QUOTE_PAGE}`, () => page(307, [['location', 'https://guce.yahoo.com/consent?done=x'], ['set-cookie', 'GUCS=g; Max-Age=1800; Domain=.yahoo.com']])],
      ['GET https://guce.yahoo.com/consent?done=x', () => page(302, [['location', form]])],
      [`GET ${form}`, () => page(200, [], `
        <input type="hidden" name="csrfToken" value="t&#x2F;k&amp;n">
        <input type="hidden" name="originalDoneUrl" value="${QUOTE_PAGE}?guccounter&#x3D;1">`)],
      [`POST ${form}`, () => page(302, [['location', copy], ['set-cookie', 'CFC=c; Domain=consent.yahoo.com']])],
      [`GET ${copy}`, () => page(302, [
        ['location', `${QUOTE_PAGE}?guccounter=1`],
        ['set-cookie', VISITOR],
        ['set-cookie', 'GUCS=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Domain=yahoo.com'],
      ])],
      [`GET ${QUOTE_PAGE}?guccounter=1`, () => page(301, [['location', `${QUOTE_PAGE}/`]])],
    ])
    const { client, sent } = yahoo(({ method, url }) => {
      if (url.pathname === CRUMB_PATH) return page(200, [], 'eu-crumb')
      return replies.get(`${method} ${url}`)?.() ?? summary({})
    })

    await client.quoteSummary('CHWY')

    expect([...new URLSearchParams(sent[3]!.body)]).toEqual([
      ['csrfToken', 't/k&n'],
      ['originalDoneUrl', `${QUOTE_PAGE}?guccounter=1`],
      ['agree', 'agree'],
      ['agree', 'agree'],
    ])
    // Consent's own cookie stays on its host, and the one Yahoo expired is gone.
    expect(sent.map(({ cookies }) => cookies)).toEqual([
      '', 'GUCS=g', 'GUCS=g', 'GUCS=g', 'GUCS=g', 'A1=visitor', 'A1=visitor', 'A1=visitor',
    ])
    expect(sent.at(-1)!.url.searchParams.get('crumb')).toBe('eu-crumb')
  })

  it('never follows a redirect off Yahoo, or round in circles', async () => {
    for (const location of ['https://guce.yahoo.com.evil.example/', 'http://guce.yahoo.com/consent']) {
      const { client, sent } = yahoo(({ url }) => page(302, [
        ['location', url.hostname === 'guce.yahoo.com' ? location : 'https://guce.yahoo.com/consent'],
      ]))
      await expect(client.quoteSummary('CHWY')).rejects.toThrow('YahooFinance:unexpected-host')
      expect(sent).toHaveLength(2)
    }
    const { client } = yahoo(() => page(302, [['location', 'https://guce.yahoo.com/consent']]))
    await expect(client.quoteSummary('CHWY')).rejects.toThrow('YahooFinance:too-many-redirects')
  })
})

describe('Yahoo quote summary', () => {
  it('reads every encoding Yahoo uses for a number or a date', async () => {
    const { client } = withSession(() => summary({
      defaultKeyStatistics: {
        beta: null,
        category: null,
        dateShortInterest: 1795996800,
        forwardPE: 'Infinity',
        sharesShort: 25888437,
        sharesShortPriorMonth: 24952795,
      },
      earningsTrend: {
        trend: [{
          earningsEstimate: { avg: { fmt: '0.39', raw: 0.38511 }, growth: {}, numberOfAnalysts: { fmt: null, raw: 0 } },
          endDate: '2027-01-31',
          period: '0q',
        }],
      },
      insiderTransactions: {
        transactions: [{ filerName: 'A', startDate: { fmt: '2026-12-14', raw: 1797206400 } }, { startDate: {} }],
      },
    }))

    await expect(client.quoteSummary('CHWY')).resolves.toEqual({
      defaultKeyStatistics: {
        beta: null,
        dateShortInterest: '2026-11-30T00:00:00.000Z',
        forwardPE: null,
        sharesShort: 25888437,
        sharesShortPriorMonth: 24952795,
      },
      earningsTrend: {
        trend: [{
          earningsEstimate: { avg: 0.38511, growth: null, numberOfAnalysts: 0 },
          endDate: '2027-01-31',
          period: '0q',
        }],
      },
      insiderTransactions: {
        transactions: [{ filerName: 'A', startDate: '2026-12-14T00:00:00.000Z' }, { startDate: null }],
      },
    })
  })

  it('fails on an unknown symbol or an unrecognized value, without relaying the body', async () => {
    const unknown = withSession(() => Response.json({
      quoteSummary: { error: { code: 'Not Found', description: 'Quote not found for symbol: ZZZZQQ' }, result: null },
    }, { status: 404 }))
    await expect(unknown.client.quoteSummary('ZZZZQQ')).rejects.toThrow(/^YahooFinance:http-404$/)

    const odd = withSession(() => summary({ summaryDetail: { trailingPE: 'n/a' } }))
    await expect(odd.client.quoteSummary('CHWY')).rejects.toThrow('trailingPE')
  })
})

describe('Yahoo quarterly fundamentals', () => {
  it('pivots the series Yahoo sends into one row per quarter, without a session', async () => {
    const point = (asOfDate: string, raw: number) => ({ asOfDate, currencyCode: 'TWD', periodType: '3M', reportedValue: { fmt: '', raw } })
    const { client, sent } = yahoo(() => Response.json({
      timeseries: {
        error: null,
        result: [
          { meta: { symbol: ['TSM'], type: ['quarterlyTotalRevenue'] } },
          {
            meta: { symbol: ['TSM'], type: ['quarterlyTotalDebt'] },
            quarterlyTotalDebt: [point('2026-06-30', 0), null],
            timestamp: [1782777600, 1790726400],
          },
          {
            meta: { symbol: ['TSM'], type: ['quarterlyOperatingRevenue'] },
            quarterlyOperatingRevenue: [point('2026-09-30', 989_920)],
            timestamp: [1790726400],
          },
          {
            meta: { symbol: ['TSM'], type: ['quarterlyCapitalExpenditure'] },
            quarterlyCapitalExpenditure: [point('2026-06-30', -508), point('2026-09-30', -410)],
            timestamp: [1782777600, 1790726400],
          },
        ],
      },
    }))

    await expect(client.fundamentalsTimeSeries('TSM', PERIOD)).resolves.toEqual([
      // A reported zero is a value: this issuer has no debt, rather than none reported.
      { capitalExpenditure: -508, date: '2026-06-30', totalDebt: 0 },
      { capitalExpenditure: -410, date: '2026-09-30', operatingRevenue: 989_920 },
    ])
    expect(sent).toHaveLength(1)
    const query = sent[0]!.url.searchParams
    expect(query.get('period1')).toBe(String(Date.parse(PERIOD.period1) / 1_000))
    expect(query.get('type')?.split(',')).toEqual(expect.arrayContaining([
      'quarterlyCashCashEquivalentsAndShortTermInvestments',
      'quarterlyOperatingRevenue',
      'quarterlyTotalRevenue',
    ]))
  })
})

describe('Yahoo price chart', () => {
  const meta = { currency: 'USD', exchangeName: 'NYQ', longName: 'Chewy, Inc.', symbol: 'CHWY' }

  function chart(indicators: JsonObject, timestamp?: number[]) {
    return yahoo(() => Response.json({ chart: { error: null, result: [{ indicators, meta, timestamp }] } }))
  }

  const quote = { close: [2, null], high: [3, null], low: [1, null], open: [1.5, null], volume: [100, null] }
  const timestamps = [1786627800, 1786714200]

  it('lines each bar up with its timestamp and keeps missing prices missing', async () => {
    const { client, sent } = chart({ adjclose: [{ adjclose: [1.9, null] }], quote: [quote] }, timestamps)

    const result = await client.chart('CHWY', WINDOW)

    expect(result.meta).toMatchObject(meta)
    expect(result.quotes).toEqual([
      { adjclose: 1.9, close: 2, date: new Date('2026-08-13T13:30:00.000Z'), high: 3, low: 1, open: 1.5, volume: 100 },
      { adjclose: null, close: null, date: new Date('2026-08-14T13:30:00.000Z'), high: null, low: null, open: null, volume: null },
    ])
    expect(sent.map(({ url }) => url.href)).toEqual([
      'https://query2.finance.yahoo.com/v8/finance/chart/CHWY?interval=1d&period1=1786579200&period2=1786752000',
    ])
  })

  it('returns no bars for a window with no sessions', async () => {
    const { client } = chart({ adjclose: [{}], quote: [{}] })
    await expect(client.chart('CHWY', WINDOW)).resolves.toMatchObject({ quotes: [] })
  })

  it('refuses a series that does not line up with its timestamps', async () => {
    const short = chart({ quote: [{ ...quote, close: [2] }] }, timestamps)
    await expect(short.client.chart('CHWY', WINDOW)).rejects.toThrow('YahooFinance:chart-series-mismatch')
    const misadjusted = chart({ adjclose: [{ adjclose: [1.9] }], quote: [quote] }, timestamps)
    await expect(misadjusted.client.chart('CHWY', WINDOW)).rejects.toThrow('YahooFinance:chart-series-mismatch')
  })

  it('gives every read its own deadline', async () => {
    const signals: (AbortSignal | null | undefined)[] = []
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const client = createYahooFinanceClient(async (_input, init) => {
      signals.push(init?.signal)
      return Response.json({ chart: { result: [{ indicators: { quote: [{}] }, meta }] } })
    })
    await client.chart('CHWY', WINDOW)
    await client.chart('CHWY', WINDOW)
    expect(signals).toEqual(timeout.mock.results.map(({ value }) => value))
    expect(new Set(signals).size).toBe(2)
  })
})
