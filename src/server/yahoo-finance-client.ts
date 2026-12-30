import { z } from 'zod'

import { readBoundedJson } from './bounded-response'
import {
  MAX_YAHOO_RESPONSE_BYTES,
  openYahooSession,
  startYahooRead,
  type YahooFetch,
  type YahooSession,
} from './yahoo-finance-session'

/*
 * The slice of Yahoo Finance's JSON API this Worker reads, on platform `fetch` alone. Yahoo's field
 * names and encodings are decoded here; a body that does not match fails the read.
 */

const API_ORIGIN = 'https://query2.finance.yahoo.com'

/**
 * Yahoo renders a share class with a dash (`BRK-B`) where tastytrade uses a slash (`BRK/B`). Every
 * symbol spicytrade stores or returns stays in tastytrade symbology; only a request is translated.
 */
export function yahooSymbol(symbol: string): string {
  return symbol.replaceAll('/', '-')
}

function epochSeconds(isoDate: string): string {
  return String(Math.floor(Date.parse(isoDate) / 1_000))
}

const YahooText = z.string().nullish()

/**
 * Yahoo sends a number bare, as `{ raw, fmt }`, or as `{}` when it has none. A ratio over zero
 * arrives as the text `Infinity`, which is no value either.
 */
const EncodedNumber = z.union([
  z.number(),
  z.object({ raw: z.number() }).transform(({ raw }) => raw),
  z.strictObject({}).transform(() => null),
  z.literal('Infinity').transform(() => null),
])

const YahooNumber = EncodedNumber.nullish()

/** A date arrives as calendar text or as epoch seconds in any of the number encodings. */
const YahooDate = z.union([
  EncodedNumber.transform((seconds) => seconds === null ? null : new Date(seconds * 1_000).toISOString()),
  z.string(),
]).nullish()

const YahooEstimate = z.object({
  avg: YahooNumber,
  growth: YahooNumber,
  numberOfAnalysts: YahooNumber,
}).nullish()

/** Its keys are the modules requested, so nothing is fetched that nothing reads. */
const QuoteSummarySchema = z.object({
  calendarEvents: z.object({
    earnings: z.object({
      earningsDate: z.array(YahooDate).nullish(),
      isEarningsDateEstimate: z.boolean().nullish(),
    }).nullish(),
  }).nullish(),
  defaultKeyStatistics: z.object({
    beta: YahooNumber,
    dateShortInterest: YahooDate,
    enterpriseToEbitda: YahooNumber,
    enterpriseToRevenue: YahooNumber,
    enterpriseValue: YahooNumber,
    forwardPE: YahooNumber,
    heldPercentInsiders: YahooNumber,
    heldPercentInstitutions: YahooNumber,
    priceToBook: YahooNumber,
    sharesShort: YahooNumber,
    sharesShortPriorMonth: YahooNumber,
    shortPercentOfFloat: YahooNumber,
    shortRatio: YahooNumber,
  }).nullish(),
  earningsTrend: z.object({
    trend: z.array(z.object({
      earningsEstimate: YahooEstimate,
      endDate: YahooDate,
      period: YahooText,
      revenueEstimate: YahooEstimate,
    })).nullish(),
  }).nullish(),
  insiderTransactions: z.object({
    transactions: z.array(z.object({
      filerName: YahooText,
      filerRelation: YahooText,
      shares: YahooNumber,
      startDate: YahooDate,
      transactionText: YahooText,
      value: YahooNumber,
    })).nullish(),
  }).nullish(),
  majorHoldersBreakdown: z.object({
    insidersPercentHeld: YahooNumber,
    institutionsPercentHeld: YahooNumber,
  }).nullish(),
  summaryDetail: z.object({
    beta: YahooNumber,
    forwardPE: YahooNumber,
    trailingPE: YahooNumber,
  }).nullish(),
})

export type YahooQuoteSummary = z.output<typeof QuoteSummarySchema>

const QuoteSummaryResponseSchema = z.object({
  quoteSummary: z.object({ result: z.tuple([QuoteSummarySchema]) }),
})

const FUNDAMENTAL_FIELDS = [
  'capitalExpenditure',
  'cashAndCashEquivalents',
  'cashCashEquivalentsAndShortTermInvestments',
  'dilutedAverageShares',
  'freeCashFlow',
  'grossProfit',
  'netIncome',
  'operatingCashFlow',
  'operatingIncome',
  'operatingRevenue',
  'totalDebt',
  'totalRevenue',
] as const

type FundamentalField = typeof FUNDAMENTAL_FIELDS[number]

/** One quarter's reported values, keyed by the calendar date the quarter ended. */
export type YahooFundamentalsRow = Partial<Record<FundamentalField, number>> & { date: string }

/** Each result carries one series, under a key that repeats the requested type. */
const TimeseriesResponseSchema = z.object({
  timeseries: z.object({ result: z.array(z.looseObject({})) }),
})

const FundamentalPointsSchema = z.array(z.object({
  asOfDate: z.string(),
  reportedValue: z.object({ raw: z.number() }),
}).nullable()).optional()

function quarterlyType(field: FundamentalField): string {
  return `quarterly${field.charAt(0).toUpperCase()}${field.slice(1)}`
}

const ChartSeriesSchema = z.array(z.number().nullable()).optional()

const ChartResponseSchema = z.object({
  chart: z.object({
    result: z.tuple([z.object({
      // A window holding no sessions omits the timestamps and sends both indicators as `[{}]`.
      indicators: z.object({
        adjclose: z.tuple([z.object({ adjclose: ChartSeriesSchema })]).optional(),
        quote: z.tuple([z.object({
          close: ChartSeriesSchema,
          high: ChartSeriesSchema,
          low: ChartSeriesSchema,
          open: ChartSeriesSchema,
          volume: ChartSeriesSchema,
        })]),
      }),
      meta: z.object({
        currency: YahooText,
        exchangeName: YahooText,
        longName: YahooText,
        shortName: YahooText,
        symbol: YahooText,
      }),
      timestamp: z.array(z.number()).default([]),
    })]),
  }),
})

type YahooChartQuote = {
  adjclose?: number | null
  close: number | null
  date: Date
  high: number | null
  low: number | null
  open: number | null
  volume: number | null
}

export type YahooChart = {
  meta: z.output<typeof ChartResponseSchema>['chart']['result'][0]['meta']
  quotes: YahooChartQuote[]
}

/** ISO dates; Yahoo treats `period2` as exclusive. */
type YahooPeriod = { period1: string; period2: string }

type YahooChartWindow = YahooPeriod & { interval: '1d' }

/** The chart request itself, which is also the source link a reader is given. */
export function yahooChartUrl(symbol: string, { interval, period1, period2 }: YahooChartWindow): URL {
  return apiUrl('/v8/finance/chart/', symbol, {
    interval,
    period1: epochSeconds(period1),
    period2: epochSeconds(period2),
  })
}

function apiUrl(path: string, symbol: string, query: Record<string, string>): URL {
  const url = new URL(path + encodeURIComponent(symbol), API_ORIGIN)
  url.search = new URLSearchParams(query).toString()
  return url
}

async function readJson(response: Response) {
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`YahooFinance:http-${response.status}`)
  }
  return readBoundedJson(response, MAX_YAHOO_RESPONSE_BYTES, 'YahooFinance')
}

/** A bar lines up with its timestamp by position alone, so a short series would misdate prices. */
function aligned(series: (number | null)[] | undefined, length: number): (number | null)[] {
  const values = series ?? []
  if (values.length !== length) throw new Error('YahooFinance:chart-series-mismatch')
  return values
}

export function createYahooFinanceClient(fetcher?: typeof fetch) {
  // Only a finished session is kept. On Workers one request cannot wait on another's network I/O,
  // so two requests that arrive before there is a session each open their own.
  let session: YahooSession | undefined

  async function fetchWithSession(request: YahooFetch, url: URL): Promise<Response> {
    const send = ({ cookies, crumb }: YahooSession) => {
      url.searchParams.set('crumb', crumb)
      return request(url, { cookies })
    }
    if (session) {
      const response = await send(session)
      // Yahoo refuses a crumb whose session has ended with 401, and a new session replaces it. The
      // new one gets a single try, so a refusal that is about anything else is reported.
      if (response.status !== 401) return response
      await response.body?.cancel()
    }
    session = await openYahooSession(request)
    return send(session)
  }

  return {
    async chart(symbol: string, window: YahooChartWindow): Promise<YahooChart> {
      const body = await readJson(await startYahooRead(fetcher)(yahooChartUrl(symbol, window)))
      const { indicators, meta, timestamp } = ChartResponseSchema.parse(body).chart.result[0]
      const [quote] = indicators.quote
      const close = aligned(quote.close, timestamp.length)
      const high = aligned(quote.high, timestamp.length)
      const low = aligned(quote.low, timestamp.length)
      const open = aligned(quote.open, timestamp.length)
      const volume = aligned(quote.volume, timestamp.length)
      const adjusted = indicators.adjclose?.[0].adjclose
      const adjclose = adjusted && aligned(adjusted, timestamp.length)
      return {
        meta,
        quotes: timestamp.map((seconds, index) => ({
          adjclose: adjclose?.[index],
          close: close[index],
          date: new Date(seconds * 1_000),
          high: high[index],
          low: low[index],
          open: open[index],
          volume: volume[index],
        })),
      }
    },

    /** Quarterly statements, one row per quarter; a field Yahoo did not report is absent. */
    async fundamentalsTimeSeries(symbol: string, { period1, period2 }: YahooPeriod): Promise<YahooFundamentalsRow[]> {
      const url = apiUrl('/ws/fundamentals-timeseries/v1/finance/timeseries/', symbol, {
        period1: epochSeconds(period1),
        period2: epochSeconds(period2),
        type: FUNDAMENTAL_FIELDS.map(quarterlyType).join(','),
      })
      const { timeseries } = TimeseriesResponseSchema.parse(await readJson(await startYahooRead(fetcher)(url)))
      const rows = new Map<string, YahooFundamentalsRow>()
      for (const series of timeseries.result) {
        for (const field of FUNDAMENTAL_FIELDS) {
          for (const point of FundamentalPointsSchema.parse(series[quarterlyType(field)]) ?? []) {
            if (!point) continue
            const row = rows.get(point.asOfDate) ?? { date: point.asOfDate }
            row[field] = point.reportedValue.raw
            rows.set(point.asOfDate, row)
          }
        }
      }
      return [...rows.values()]
    },

    async quoteSummary(symbol: string): Promise<YahooQuoteSummary> {
      const url = apiUrl('/v10/finance/quoteSummary/', symbol, {
        formatted: 'false',
        modules: QuoteSummarySchema.keyof().options.join(','),
      })
      const body = await readJson(await fetchWithSession(startYahooRead(fetcher), url))
      return QuoteSummaryResponseSchema.parse(body).quoteSummary.result[0]
    },
  }
}

export type YahooFinanceClient = ReturnType<typeof createYahooFinanceClient>

/** One per isolate, so its session outlives the request that opened it. */
export const yahooFinance = createYahooFinanceClient()
