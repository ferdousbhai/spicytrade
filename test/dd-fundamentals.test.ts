import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DdWorkbenchPanels } from '../src/components/dd-workbench-panels'
import { type FinancialPeriod, type SymbolDdResearchResponse } from '../src/domain/fundamentals'
import {
  parseSecCompanyFacts,
  parseSecSubmissions,
  readOrRefreshSecFilings,
  readOrRefreshSecFundamentals,
  resetSecTickerIndexForTest,
} from '../src/server/sec-edgar'
import { readStoredSymbolDdResearch } from '../src/server/symbol-dd-research'
import { parseYahooPositioning, readOrRefreshYahooPositioning } from '../src/server/yahoo-positioning'
import { migrationStore, type SqliteD1Store } from './sqlite-d1'

let store: SqliteD1Store

beforeEach(async () => {
  resetSecTickerIndexForTest()
  store = await migrationStore()
})

afterEach(() => {
  store.close()
  resetSecTickerIndexForTest()
})

describe('SEC EDGAR parsers and attention-funded cache', () => {
  const sampleFacts = {
    cik: 1766502,
    entityName: 'Chewy, Inc.',
    facts: {
      'us-gaap': {
        CashAndCashEquivalentsAtCarryingValue: {
          units: {
            USD: [
              { end: '2025-05-04', form: '10-Q', val: 500_000_000 },
              { end: '2026-02-01', form: '10-K', val: 650_000_000 },
              { end: '2026-05-03', form: '10-Q', val: 720_000_000 },
            ],
          },
        },
        GrossProfit: {
          units: {
            USD: [
              { end: '2025-05-04', form: '10-Q', fp: 'Q1', fy: 2025, start: '2025-02-03', val: 870_000_000 },
              { end: '2025-08-03', form: '10-Q', fp: 'Q2', fy: 2025, start: '2025-05-05', val: 880_000_000 },
              { end: '2025-11-02', form: '10-Q', fp: 'Q3', fy: 2025, start: '2025-08-04', val: 900_000_000 },
              { end: '2026-02-01', form: '10-K', fp: 'FY', fy: 2025, start: '2025-02-03', val: 3_600_000_000 },
              { end: '2026-05-03', form: '10-Q', fp: 'Q1', fy: 2026, start: '2026-02-02', val: 960_000_000 },
            ],
          },
        },
        LongTermDebtNoncurrent: {
          units: {
            USD: [
              { end: '2026-02-01', form: '10-K', val: 200_000_000 },
              { end: '2026-05-03', form: '10-Q', val: 120_000_000 },
            ],
          },
        },
        NetCashProvidedByUsedInOperatingActivities: {
          units: {
            USD: [
              { end: '2025-05-04', form: '10-Q', fp: 'Q1', fy: 2025, start: '2025-02-03', val: 150_000_000 },
              { end: '2025-08-03', form: '10-Q', fp: 'Q2', fy: 2025, start: '2025-05-05', val: 160_000_000 },
              { end: '2025-11-02', form: '10-Q', fp: 'Q3', fy: 2025, start: '2025-08-04', val: 170_000_000 },
              { end: '2026-02-01', form: '10-K', fp: 'FY', fy: 2025, start: '2025-02-03', val: 680_000_000 },
              { end: '2026-05-03', form: '10-Q', fp: 'Q1', fy: 2026, start: '2026-02-02', val: 210_000_000 },
            ],
          },
        },
        OperatingIncomeLoss: {
          units: {
            USD: [
              { end: '2025-05-04', form: '10-Q', fp: 'Q1', fy: 2025, start: '2025-02-03', val: 90_000_000 },
              { end: '2025-08-03', form: '10-Q', fp: 'Q2', fy: 2025, start: '2025-05-05', val: 95_000_000 },
              { end: '2025-11-02', form: '10-Q', fp: 'Q3', fy: 2025, start: '2025-08-04', val: 100_000_000 },
              { end: '2026-02-01', form: '10-K', fp: 'FY', fy: 2025, start: '2025-02-03', val: 400_000_000 },
              { end: '2026-05-03', form: '10-Q', fp: 'Q1', fy: 2026, start: '2026-02-02', val: 140_000_000 },
            ],
          },
        },
        PaymentsToAcquirePropertyPlantAndEquipment: {
          units: {
            USD: [
              { end: '2025-05-04', form: '10-Q', fp: 'Q1', fy: 2025, start: '2025-02-03', val: 40_000_000 },
              { end: '2025-08-03', form: '10-Q', fp: 'Q2', fy: 2025, start: '2025-05-05', val: 40_000_000 },
              { end: '2025-11-02', form: '10-Q', fp: 'Q3', fy: 2025, start: '2025-08-04', val: 40_000_000 },
              { end: '2026-02-01', form: '10-K', fp: 'FY', fy: 2025, start: '2025-02-03', val: 180_000_000 },
              { end: '2026-05-03', form: '10-Q', fp: 'Q1', fy: 2026, start: '2026-02-02', val: 45_000_000 },
            ],
          },
        },
        RevenueFromContractWithCustomerExcludingAssessedTax: {
          units: {
            USD: [
              // Proxy statement DEF 14A entries in real SEC companyfacts have null fy/fp.
              { end: '2024-02-01', filed: '2025-05-22', form: 'DEF 14A', fp: null, fy: null, start: '2023-02-01', val: 11_100_000_000 },
              // 6-month YTD entry must be filtered out from single-quarter series.
              { end: '2025-08-03', filed: '2025-09-01', form: '10-Q', fp: 'Q2', fy: 2025, start: '2025-02-03', val: 6_050_000_000 },
              { end: '2025-05-04', filed: '2025-06-01', form: '10-Q', fp: 'Q1', fy: 2025, start: '2025-02-03', val: 3_000_000_000 },
              { end: '2025-08-03', filed: '2025-09-01', form: '10-Q', fp: 'Q2', fy: 2025, start: '2025-05-05', val: 3_050_000_000 },
              { end: '2025-11-02', filed: '2025-12-01', form: '10-Q', fp: 'Q3', fy: 2025, start: '2025-08-04', val: 3_100_000_000 },
              { end: '2026-02-01', filed: '2026-03-25', form: '10-K', fp: 'FY', fy: 2025, start: '2025-02-03', val: 12_400_000_000 },
              { end: '2026-05-03', filed: '2026-06-05', form: '10-Q', fp: 'Q1', fy: 2026, start: '2026-02-02', val: 3_300_000_000 },
            ],
          },
        },
        WeightedAverageNumberOfDilutedSharesOutstanding: {
          units: {
            shares: [
              { end: '2025-05-04', form: '10-Q', fp: 'Q1', fy: 2025, start: '2025-02-03', val: 440_000_000 },
              { end: '2026-05-03', form: '10-Q', fp: 'Q1', fy: 2026, start: '2026-02-02', val: 418_000_000 },
            ],
          },
        },
      },
    },
  }

  it('filters out YTD figures, derives standalone Q4, and computes YoY growth, FCF, net cash, and buybacks', () => {
    const parsed = parseSecCompanyFacts(sampleFacts, '0001766502', 'Chewy, Inc.')
    expect(parsed).not.toBeNull()
    expect(parsed?.cik).toBe('0001766502')
    expect(parsed?.latestFilingDate).toBe('2026-06-05')

    const q1Fy26 = parsed?.quarterly[0]
    expect(q1Fy26).toMatchObject({
      endDate: '2026-05-03',
      freeCashFlow: 165_000_000,
      netCash: 600_000_000,
      revenue: 3_300_000_000,
      revenueYoyPercent: 10,
      shareCountYoyPercent: -5,
    })

    // Standalone Q4 FY25 derived cleanly: 12.4B - (3.0B + 3.05B + 3.1B) = 3.25B.
    const q4Fy25 = parsed?.quarterly.find((q) => q.endDate === '2026-02-01')
    expect(q4Fy25?.fiscalLabel).toBe('Q4 FY25')
    expect(q4Fy25?.revenue).toBe(3_250_000_000)
    expect(q4Fy25?.freeCashFlow).toBe(140_000_000)
  })

  it('derives standalone Q2/Q3 FCF from cumulative YTD 10-Q cash flows and merges migrated revenue tags', () => {
    const ytdFacts = {
      cik: 1045810,
      entityName: 'NVIDIA CORP',
      facts: {
        'us-gaap': {
          CashAndCashEquivalentsAtCarryingValue: {
            units: { USD: [{ end: '2026-10-25', form: '10-Q', val: 29_000_000_000 }] },
          },
          DebtSecuritiesCurrent: {
            units: { USD: [{ end: '2026-10-25', form: '10-Q', val: 24_000_000_000 }] },
          },
          LongTermDebtNoncurrent: {
            units: { USD: [{ end: '2026-10-25', form: '10-Q', val: 32_000_000_000 }] },
          },
          NetCashProvidedByUsedInOperatingActivities: {
            units: {
              USD: [
                { end: '2026-04-26', form: '10-Q', fp: 'Q1', fy: 2027, start: '2026-01-26', val: 20_000_000_000 },
                { end: '2026-07-26', form: '10-Q', fp: 'Q2', fy: 2027, start: '2026-01-26', val: 45_000_000_000 },
                { end: '2026-10-25', form: '10-Q', fp: 'Q3', fy: 2027, start: '2026-01-26', val: 75_000_000_000 },
              ],
            },
          },
          PaymentsToAcquirePropertyPlantAndEquipment: {
            units: {
              USD: [
                { end: '2026-04-26', form: '10-Q', fp: 'Q1', fy: 2027, start: '2026-01-26', val: 1_000_000_000 },
                { end: '2026-07-26', form: '10-Q', fp: 'Q2', fy: 2027, start: '2026-01-26', val: 2_500_000_000 },
                { end: '2026-10-25', form: '10-Q', fp: 'Q3', fy: 2027, start: '2026-01-26', val: 4_500_000_000 },
              ],
            },
          },
          Revenues: {
            units: {
              USD: [{ end: '2026-10-25', form: '10-Q', fp: 'Q3', fy: 2027, start: '2026-07-27', val: 115_000_000_000 }],
            },
          },
        },
      },
    }
    const parsed = parseSecCompanyFacts(ytdFacts, '0001045810', 'NVIDIA CORP')
    expect(parsed?.quarterly[0]).toMatchObject({
      capex: 2_000_000_000,
      endDate: '2026-10-25',
      freeCashFlow: 28_000_000_000,
      netCash: 21_000_000_000,
      operatingCashFlow: 30_000_000_000,
      revenue: 115_000_000_000,
    })
  })

  it('preserves true fiscal years across comparative filings and reconciles non-calendar quarters', () => {
    const comparativeFacts = {
      cik: 1341439,
      entityName: 'ORACLE CORP',
      facts: {
        'us-gaap': {
          Revenues: {
            units: {
              USD: [
                // Annual FY24 & FY25 originally filed in their own 10-Ks, then re-reported
                // comparatively inside the FY26 10-K with `fy: 2026` (and a small FY25 restatement).
                { end: '2024-05-31', filed: '2024-06-20', form: '10-K', fp: 'FY', fy: 2024, start: '2023-06-01', val: 53_000_000_000 },
                { end: '2024-05-31', filed: '2026-06-20', form: '10-K', fp: 'FY', fy: 2026, start: '2023-06-01', val: 53_000_000_000 },
                { end: '2025-05-31', filed: '2025-06-20', form: '10-K', fp: 'FY', fy: 2025, start: '2024-06-01', val: 57_000_000_000 },
                { end: '2025-05-31', filed: '2026-06-20', form: '10-K', fp: 'FY', fy: 2026, start: '2024-06-01', val: 57_400_000_000 },
                { end: '2026-05-31', filed: '2026-06-20', form: '10-K', fp: 'FY', fy: 2026, start: '2025-06-01', val: 65_000_000_000 },
                // Older FY23 reported ONLY as a 2-year comparative column inside FY25 10-K (`fy: 2025`).
                { end: '2023-05-31', filed: '2025-06-20', form: '10-K', fp: 'FY', fy: 2025, start: '2022-06-01', val: 50_000_000_000 },
                // Quarterly Q1 FY26 re-reported comparatively inside Q1 FY27 10-Q.
                { end: '2025-08-31', filed: '2025-09-10', form: '10-Q', fp: 'Q1', fy: 2026, start: '2025-06-01', val: 14_900_000_000 },
                { end: '2025-08-31', filed: '2026-09-10', form: '10-Q', fp: 'Q1', fy: 2027, start: '2025-06-01', val: 14_950_000_000 },
                // Q1 FY27 with mistagged `fy: 2026` in XBRL reconciled against FY26 end (`2026-05-31`).
                { end: '2026-08-31', filed: '2026-09-10', form: '10-Q', fp: 'Q1', fy: 2026, start: '2026-06-01', val: 19_300_000_000 },
                { end: '2026-11-30', filed: '2026-12-15', form: '10-Q', fp: 'Q2', fy: 2027, start: '2026-09-01', val: 22_100_000_000 },
              ],
            },
          },
        },
      },
    }

    const parsed = parseSecCompanyFacts(comparativeFacts, '0001341439', 'ORACLE CORP')
    expect(parsed?.annual.map((row) => [row.endDate, row.fiscalLabel, row.revenue])).toEqual([
      ['2026-05-31', 'FY26', 65_000_000_000],
      ['2025-05-31', 'FY25', 57_400_000_000],
      ['2024-05-31', 'FY24', 53_000_000_000],
      ['2023-05-31', 'FY23', 50_000_000_000],
    ])
    expect(parsed?.quarterly.map((row) => [row.endDate, row.fiscalLabel, row.revenue])).toEqual([
      ['2026-11-30', 'Q2 FY27', 22_100_000_000],
      ['2026-08-31', 'Q1 FY27', 19_300_000_000],
      ['2025-08-31', 'Q1 FY26', 14_950_000_000],
    ])
  })

  it('merges derived Q4 income metrics with 12m-9m Q4 cash flows instead of skipping Q4 derivation', () => {
    const q4MergeFacts = {
      cik: 320193,
      entityName: 'Apple Inc.',
      facts: {
        'us-gaap': {
          GrossProfit: {
            units: {
              USD: [
                { end: '2025-12-27', filed: '2026-01-30', form: '10-Q', fp: 'Q1', fy: 2026, start: '2025-09-28', val: 60_000_000_000 },
                { end: '2026-03-28', filed: '2026-05-01', form: '10-Q', fp: 'Q2', fy: 2026, start: '2025-12-28', val: 45_000_000_000 },
                { end: '2026-06-27', filed: '2026-08-01', form: '10-Q', fp: 'Q3', fy: 2026, start: '2026-03-29', val: 44_000_000_000 },
                { end: '2026-09-26', filed: '2026-10-30', form: '10-K', fp: 'FY', fy: 2026, start: '2025-09-28', val: 199_000_000_000 },
              ],
            },
          },
          NetCashProvidedByUsedInOperatingActivities: {
            units: {
              USD: [
                // Cumulative YTD cash flows produce a partial Q4 cash-flow row (`fp: 'FY'`) at 2026-09-26.
                { end: '2025-12-27', filed: '2026-01-30', form: '10-Q', fp: 'Q1', fy: 2026, start: '2025-09-28', val: 35_000_000_000 },
                { end: '2026-03-28', filed: '2026-05-01', form: '10-Q', fp: 'Q2', fy: 2026, start: '2025-09-28', val: 60_000_000_000 },
                { end: '2026-06-27', filed: '2026-08-01', form: '10-Q', fp: 'Q3', fy: 2026, start: '2025-09-28', val: 85_000_000_000 },
                { end: '2026-09-26', filed: '2026-10-30', form: '10-K', fp: 'FY', fy: 2026, start: '2025-09-28', val: 115_000_000_000 },
              ],
            },
          },
          OperatingIncomeLoss: {
            units: {
              USD: [
                { end: '2025-12-27', filed: '2026-01-30', form: '10-Q', fp: 'Q1', fy: 2026, start: '2025-09-28', val: 42_000_000_000 },
                { end: '2026-03-28', filed: '2026-05-01', form: '10-Q', fp: 'Q2', fy: 2026, start: '2025-12-28', val: 30_000_000_000 },
                { end: '2026-06-27', filed: '2026-08-01', form: '10-Q', fp: 'Q3', fy: 2026, start: '2026-03-29', val: 28_000_000_000 },
                { end: '2026-09-26', filed: '2026-10-30', form: '10-K', fp: 'FY', fy: 2026, start: '2025-09-28', val: 130_000_000_000 },
              ],
            },
          },
          PaymentsToAcquirePropertyPlantAndEquipment: {
            units: {
              USD: [
                { end: '2025-12-27', filed: '2026-01-30', form: '10-Q', fp: 'Q1', fy: 2026, start: '2025-09-28', val: 3_000_000_000 },
                { end: '2026-03-28', filed: '2026-05-01', form: '10-Q', fp: 'Q2', fy: 2026, start: '2025-09-28', val: 6_000_000_000 },
                { end: '2026-06-27', filed: '2026-08-01', form: '10-Q', fp: 'Q3', fy: 2026, start: '2025-09-28', val: 9_000_000_000 },
                { end: '2026-09-26', filed: '2026-10-30', form: '10-K', fp: 'FY', fy: 2026, start: '2025-09-28', val: 13_000_000_000 },
              ],
            },
          },
          RevenueFromContractWithCustomerExcludingAssessedTax: {
            units: {
              USD: [
                { end: '2025-12-27', filed: '2026-01-30', form: '10-Q', fp: 'Q1', fy: 2026, start: '2025-09-28', val: 125_000_000_000 },
                { end: '2026-03-28', filed: '2026-05-01', form: '10-Q', fp: 'Q2', fy: 2026, start: '2025-12-28', val: 95_000_000_000 },
                { end: '2026-06-27', filed: '2026-08-01', form: '10-Q', fp: 'Q3', fy: 2026, start: '2026-03-29', val: 90_000_000_000 },
                { end: '2026-09-26', filed: '2026-10-30', form: '10-K', fp: 'FY', fy: 2026, start: '2025-09-28', val: 410_000_000_000 },
              ],
            },
          },
        },
      },
    }

    const parsed = parseSecCompanyFacts(q4MergeFacts, '0000320193', 'Apple Inc.')
    const q4Rows = parsed?.quarterly.filter((row) => row.endDate === '2026-09-26') ?? []
    expect(q4Rows).toHaveLength(1)
    expect(q4Rows[0]).toMatchObject({
      capex: 4_000_000_000,
      endDate: '2026-09-26',
      fcfMarginPercent: 26,
      fiscalLabel: 'Q4 FY26',
      freeCashFlow: 26_000_000_000,
      grossMarginPercent: 50,
      grossProfit: 50_000_000_000,
      operatingCashFlow: 30_000_000_000,
      operatingIncome: 30_000_000_000,
      operatingMarginPercent: 30,
      revenue: 100_000_000_000,
    })
  })

  it('flags activist 13D/G, S-3/424B5 dilution shelves, and recent Form 4 counts from SEC submissions', () => {
    const parsed = parseSecSubmissions({
      cik: '1766502',
      filings: {
        recent: {
          accessionNumber: ['0001-26-0001', '0001-26-0002', '0001-26-0003', '0001-26-0004'],
          filingDate: ['2026-12-10', '2026-11-15', '2026-10-20', '2026-09-01'],
          form: ['4', 'SC 13D/A', '424B5', '10-Q'],
          primaryDocDescription: ['FORM 4', 'ACTIVIST UPDATE', 'PROSPECTUS SUPPLEMENT', '10-Q'],
          primaryDocument: ['form4.xml', 'sc13d.htm', '424b5.htm', 'chwy-10q.htm'],
          reportDate: ['2026-12-08', '', '', '2026-08-02'],
        },
      },
      name: 'Chewy, Inc.',
    }, '0001766502', 'Chewy, Inc.', '2026-12-19')

    expect(parsed?.flags).toEqual({
      activistFilings90d: 1,
      dilutionFilings180d: 1,
      form4Count30d: 1,
      latest10QDate: '2026-09-01',
    })
    expect(parsed?.filings[2]?.url).toBe('https://www.sec.gov/Archives/edgar/data/1766502/0001260003/424b5.htm')
  })

  it('caches SEC EDGAR fundamentals & filings in D1 and skips upstream fetch on warm hit', async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('company_tickers.json')) {
        return Response.json({ '0': { cik_str: 1766502, ticker: 'CHWY', title: 'Chewy, Inc.' } })
      }
      if (url.includes('companyfacts/CIK0001766502.json')) {
        return Response.json(sampleFacts)
      }
      if (url.includes('submissions/CIK0001766502.json')) {
        return Response.json({
          cik: '1766502',
          filings: {
            recent: {
              accessionNumber: ['0001-26-0009'],
              filingDate: ['2026-12-01'],
              form: ['10-Q'],
              primaryDocument: ['q.htm'],
            },
          },
          name: 'Chewy, Inc.',
        })
      }
      return new Response('Not found', { status: 404 })
    })

    const now = new Date('2026-12-19T12:00:00.000Z')
    const first = await readOrRefreshSecFundamentals(store.database, 'CHWY', now, fetchSpy)
    expect(first.status).toBe('ready')
    expect(first.data?.quarterly[0]?.revenue).toBe(3_300_000_000)

    const filingsFirst = await readOrRefreshSecFilings(store.database, 'CHWY', now, fetchSpy)
    expect(filingsFirst.status).toBe('ready')
    expect(filingsFirst.data?.filings[0]?.form).toBe('10-Q')

    const callsAfterWarm = fetchSpy.mock.calls.length
    const second = await readOrRefreshSecFundamentals(store.database, 'CHWY', new Date('2026-12-19T13:00:00.000Z'), fetchSpy)
    expect(second.status).toBe('ready')
    expect(fetchSpy.mock.calls.length).toBe(callsAfterWarm)

    // Unknown/ETF ticker records unavailable receipt without crashing.
    const etf = await readOrRefreshSecFundamentals(store.database, 'SPY', now, fetchSpy)
    expect(etf.status).toBe('unavailable')
  })
})

describe('Yahoo positioning parser & D1 receipt cache', () => {
  it('normalizes short interest, valuation, forward estimates, insider buys/sales, and ADR fallback', async () => {
    const rawSummary = {
      defaultKeyStatistics: {
        beta: 1.32,
        dateShortInterest: '2026-11-30T00:00:00.000Z',
        enterpriseToEbitda: 19.4,
        enterpriseToRevenue: 0.91,
        enterpriseValue: 11_400_000_000,
        forwardPE: 21.5,
        sharesShort: 17_200_000,
        sharesShortPriorMonth: 15_000_000,
        shortPercentOfFloat: 0.1207,
        shortRatio: 3.86,
      },
      earningsTrend: {
        trend: [{
          earningsEstimate: { avg: 1.45, growth: 0.18, numberOfAnalysts: 24 },
          endDate: '2027-01-31',
          period: '0y',
          revenueEstimate: { avg: 13_200_000_000, growth: 0.085, numberOfAnalysts: 25 },
        }],
      },
      insiderTransactions: {
        transactions: [
          {
            filerName: 'CEO Jane Doe',
            filerRelation: 'Chief Executive Officer',
            shares: 50_000,
            startDate: '2026-12-05T00:00:00.000Z',
            transactionText: 'Open market purchase at price 25.40 per share.',
            value: 1_270_000,
          },
          {
            filerName: 'Sponsor Fund LP',
            filerRelation: '10% Owner',
            shares: 10_000_000,
            startDate: '2026-12-01T00:00:00.000Z',
            transactionText: 'Sale at price 24.00 per share.',
            value: 240_000_000,
          },
        ],
      },
      majorHoldersBreakdown: {
        insidersPercentHeld: 0.032,
        institutionsPercentHeld: 0.941,
      },
    }
    const adrSeries = [{
      capitalExpenditure: -100_000_000,
      cashAndCashEquivalents: 2_000_000_000,
      date: '2026-09-30',
      grossProfit: 1_800_000_000,
      operatingCashFlow: 900_000_000,
      operatingIncome: 1_100_000_000,
      totalDebt: 500_000_000,
      totalRevenue: 4_000_000_000,
    }]

    const parsed = parseYahooPositioning(rawSummary, adrSeries)
    expect(parsed?.shortInterest).toMatchObject({
      dateShortInterest: '2026-11-30',
      shortChangePercent: 14.7,
      shortPercentOfFloat: 12.07,
      shortRatioDays: 3.86,
    })
    expect(parsed?.insiderTransactions.map((tx) => tx.kind)).toEqual(['buy', 'sale'])
    expect(parsed?.adrQuarterly?.[0]).toMatchObject({
      freeCashFlow: 800_000_000,
      grossMarginPercent: 45,
      netCash: 1_500_000_000,
    })

    const mockClient = {
      fundamentalsTimeSeries: vi.fn(async () => adrSeries),
      quoteSummary: vi.fn(async () => rawSummary),
    }
    const now = new Date('2026-12-19T12:00:00.000Z')
    const first = await readOrRefreshYahooPositioning(store.database, 'TSM', {
      client: mockClient,
      includeAdrFinancials: true,
      now,
    })
    expect(first.status).toBe('ready')
    expect(mockClient.quoteSummary).toHaveBeenCalledTimes(1)
    expect(mockClient.fundamentalsTimeSeries).toHaveBeenCalledTimes(1)

    // Warm read does not re-hit Yahoo.
    const second = await readOrRefreshYahooPositioning(store.database, 'TSM', {
      client: mockClient,
      includeAdrFinancials: true,
      now: new Date('2026-12-19T14:00:00.000Z'),
    })
    expect(second.status).toBe('ready')
    expect(mockClient.quoteSummary).toHaveBeenCalledTimes(1)

    // SSR read-only snapshot reads the stored Yahoo payload cleanly.
    const ssr = await readStoredSymbolDdResearch(store.database, 'TSM', { now })
    expect(ssr.positioning.status).toBe('ready')
    expect(ssr.fundamentals.status).toBe('unfetched')
  })

  it('falls back to operatingRevenue labeled as operating revenue when totalRevenue is missing', () => {
    const parsed = parseYahooPositioning({}, [
      {
        capitalExpenditure: -200_000_000,
        date: '2026-09-30',
        grossProfit: 1_500_000_000,
        operatingCashFlow: 1_000_000_000,
        operatingIncome: 1_200_000_000,
        operatingRevenue: 3_000_000_000,
      },
      {
        date: '2026-06-30',
        grossProfit: 1_800_000_000,
        operatingRevenue: 3_900_000_000,
        totalRevenue: 4_000_000_000,
      },
    ])

    expect(parsed?.adrQuarterly).toEqual([
      {
        capex: 200_000_000,
        endDate: '2026-09-30',
        fcfMarginPercent: 26.7,
        fiscalLabel: "Q3 '26",
        freeCashFlow: 800_000_000,
        grossMarginPercent: 50,
        grossProfit: 1_500_000_000,
        operatingCashFlow: 1_000_000_000,
        operatingIncome: 1_200_000_000,
        operatingMarginPercent: 40,
        revenue: 3_000_000_000,
        revenueLabel: 'operating revenue',
      },
      {
        endDate: '2026-06-30',
        fiscalLabel: "Q2 '26",
        grossMarginPercent: 45,
        grossProfit: 1_800_000_000,
        revenue: 4_000_000_000,
      },
    ])
  })

  it('labels the DD workbench financials column Operating revenue when ADR rows use the fallback', () => {
    const renderWithAdr = (adrQuarterly: FinancialPeriod[]) => {
      const initialResearch: SymbolDdResearchResponse = {
        filings: { data: null, fetchedAt: null, status: 'unavailable' },
        fundamentals: { data: null, fetchedAt: null, status: 'unavailable' },
        positioning: {
          data: {
            adrQuarterly,
            delayNote: 'Yahoo Finance',
            estimates: [],
            insiderTransactions: [],
            ownership: {},
            provider: 'yahoo-finance',
            shortInterest: {},
            valuation: {},
          },
          fetchedAt: '2026-12-19T12:00:00.000Z',
          status: 'ready',
        },
        symbol: 'TSM',
      }
      return renderToStaticMarkup(createElement(DdWorkbenchPanels, { initialResearch, symbol: 'TSM' }))
    }

    const allFallback = renderWithAdr([
      { endDate: '2026-09-30', fiscalLabel: "Q3 '26", revenue: 3_000_000_000, revenueLabel: 'operating revenue' },
    ])
    expect(allFallback).toContain('<th scope="col">Operating revenue</th>')
    expect(allFallback).not.toContain('<small>operating revenue</small>')

    const mixed = renderWithAdr([
      { endDate: '2026-09-30', fiscalLabel: "Q3 '26", revenue: 3_000_000_000, revenueLabel: 'operating revenue' },
      { endDate: '2026-06-30', fiscalLabel: "Q2 '26", revenue: 4_000_000_000 },
    ])
    expect(mixed).toContain('<th scope="col">Revenue</th>')
    expect(mixed).toContain('<small>operating revenue</small>')
  })

  it('computes ADR revenueYoyPercent from prior-year quarters and omits non-positive forwardPE', () => {
    const parsed = parseYahooPositioning(
      {
        defaultKeyStatistics: { enterpriseValue: 50_000_000_000, forwardPE: -1_238.4 },
        summaryDetail: { trailingPE: 0 },
      },
      [
        { date: '2026-09-30', totalRevenue: 4_800_000_000 },
        { date: '2026-06-30', totalRevenue: 4_200_000_000 },
        { date: '2025-09-30', totalRevenue: 4_000_000_000 },
      ],
    )

    expect(parsed?.valuation.forwardPE).toBeUndefined()
    expect(parsed?.valuation.trailingPE).toBeUndefined()
    expect(parsed?.adrQuarterly?.find((row) => row.endDate === '2026-09-30')?.revenueYoyPercent).toBe(20)
    expect(parsed?.adrQuarterly?.find((row) => row.endDate === '2026-06-30')?.revenueYoyPercent).toBeUndefined()
  })
})
