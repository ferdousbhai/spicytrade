import { z } from 'zod'

import { CitedSourceUrlSchema } from './https-url'
import { EquitySymbolSchema } from './instrument'
import { IsoDateSchema } from './iso-date'

/*
 * Fundamental, filing, and positioning contracts for the Ticker DD Workbench
 * (`/options/$symbol`) and MCP research tools (`read_fundamentals`, `read_sec_filings`,
 * `read_positioning`).
 *
 * Each external source keeps its own schema and provider label (`sec-edgar`, `yahoo-finance`)
 * so readers and agents always know where a number came from and how fresh it is.
 */

export const MAX_QUARTERLY_PERIODS = 8
export const MAX_ANNUAL_PERIODS = 4
export const MAX_SEC_FILINGS = 24
export const MAX_INSIDER_TRANSACTIONS = 15

export const ResearchPanelStatusSchema = z.enum(['ready', 'unavailable', 'unfetched', 'running', 'failed'])
export type ResearchPanelStatus = z.infer<typeof ResearchPanelStatusSchema>

export const FinancialPeriodSchema = z.strictObject({
  capex: z.number().finite().optional(),
  cashAndEquivalents: z.number().finite().optional(),
  dilutedShares: z.number().finite().positive().optional(),
  endDate: IsoDateSchema,
  fcfMarginPercent: z.number().finite().optional(),
  filedDate: IsoDateSchema.optional(),
  fiscalLabel: z.string().min(1).max(24),
  form: z.string().min(1).max(16).optional(),
  freeCashFlow: z.number().finite().optional(),
  grossMarginPercent: z.number().finite().optional(),
  grossProfit: z.number().finite().optional(),
  netCash: z.number().finite().optional(),
  netIncome: z.number().finite().optional(),
  operatingCashFlow: z.number().finite().optional(),
  operatingIncome: z.number().finite().optional(),
  operatingMarginPercent: z.number().finite().optional(),
  revenue: z.number().finite().optional(),
  revenueLabel: z.literal('operating revenue').optional(),
  revenueYoyPercent: z.number().finite().optional(),
  shareCountYoyPercent: z.number().finite().optional(),
  totalDebt: z.number().finite().optional(),
})
export type FinancialPeriod = z.infer<typeof FinancialPeriodSchema>

export const SecFundamentalsPayloadSchema = z.strictObject({
  annual: z.array(FinancialPeriodSchema).max(MAX_ANNUAL_PERIODS),
  cik: z.string().regex(/^\d{10}$/),
  entityName: z.string().min(1).max(200),
  latestFilingDate: IsoDateSchema.optional(),
  provider: z.literal('sec-edgar'),
  quarterly: z.array(FinancialPeriodSchema).max(MAX_QUARTERLY_PERIODS),
})
export type SecFundamentalsPayload = z.infer<typeof SecFundamentalsPayloadSchema>

export const SecFilingCategorySchema = z.enum(['periodic', 'event', 'activist', 'dilution', 'insider'])
export type SecFilingCategory = z.infer<typeof SecFilingCategorySchema>

export const SecFilingItemSchema = z.strictObject({
  accessionNumber: z.string().min(1).max(32),
  category: SecFilingCategorySchema,
  description: z.string().min(1).max(200).optional(),
  filingDate: IsoDateSchema,
  form: z.string().min(1).max(20),
  reportDate: IsoDateSchema.optional(),
  url: CitedSourceUrlSchema,
})
export type SecFilingItem = z.infer<typeof SecFilingItemSchema>

export const SecFilingsPayloadSchema = z.strictObject({
  cik: z.string().regex(/^\d{10}$/),
  entityName: z.string().min(1).max(200),
  filings: z.array(SecFilingItemSchema).max(MAX_SEC_FILINGS),
  flags: z.strictObject({
    activistFilings90d: z.number().int().nonnegative(),
    dilutionFilings180d: z.number().int().nonnegative(),
    form4Count30d: z.number().int().nonnegative(),
    latest10KDate: IsoDateSchema.optional(),
    latest10QDate: IsoDateSchema.optional(),
  }),
  provider: z.literal('sec-edgar'),
})
export type SecFilingsPayload = z.infer<typeof SecFilingsPayloadSchema>

export const InsiderTransactionKindSchema = z.enum(['buy', 'sale', 'other'])

export const InsiderTransactionSchema = z.strictObject({
  filerName: z.string().min(1).max(120),
  filerRelation: z.string().min(1).max(80).optional(),
  kind: InsiderTransactionKindSchema,
  shares: z.number().finite().optional(),
  startDate: IsoDateSchema.optional(),
  transactionText: z.string().min(1).max(160),
  value: z.number().finite().optional(),
})
export type InsiderTransaction = z.infer<typeof InsiderTransactionSchema>

export const ForwardEstimateSchema = z.strictObject({
  analystCount: z.number().int().nonnegative().optional(),
  endDate: IsoDateSchema.optional(),
  epsEstimate: z.number().finite().optional(),
  epsGrowthPercent: z.number().finite().optional(),
  period: z.string().min(1).max(16),
  revenueEstimate: z.number().finite().optional(),
  revenueGrowthPercent: z.number().finite().optional(),
})
export type ForwardEstimate = z.infer<typeof ForwardEstimateSchema>

export const YahooPositioningPayloadSchema = z.strictObject({
  adrQuarterly: z.array(FinancialPeriodSchema).max(MAX_QUARTERLY_PERIODS).optional(),
  delayNote: z.string().min(1).max(160),
  estimates: z.array(ForwardEstimateSchema).max(6),
  insiderTransactions: z.array(InsiderTransactionSchema).max(MAX_INSIDER_TRANSACTIONS),
  ownership: z.strictObject({
    heldPercentInsiders: z.number().finite().optional(),
    heldPercentInstitutions: z.number().finite().optional(),
  }),
  provider: z.literal('yahoo-finance'),
  shortInterest: z.strictObject({
    dateShortInterest: IsoDateSchema.optional(),
    sharesShort: z.number().finite().nonnegative().optional(),
    sharesShortPriorMonth: z.number().finite().nonnegative().optional(),
    shortChangePercent: z.number().finite().optional(),
    shortPercentOfFloat: z.number().finite().nonnegative().optional(),
    shortRatioDays: z.number().finite().nonnegative().optional(),
  }),
  valuation: z.strictObject({
    beta: z.number().finite().optional(),
    enterpriseToEbitda: z.number().finite().optional(),
    enterpriseToRevenue: z.number().finite().optional(),
    enterpriseValue: z.number().finite().optional(),
    forwardPE: z.number().finite().optional(),
    priceToBook: z.number().finite().optional(),
    trailingPE: z.number().finite().optional(),
  }),
})
export type YahooPositioningPayload = z.infer<typeof YahooPositioningPayloadSchema>

export const SymbolDdResearchResponseSchema = z.strictObject({
  filings: z.strictObject({
    data: SecFilingsPayloadSchema.nullable(),
    fetchedAt: z.string().nullable(),
    status: ResearchPanelStatusSchema,
  }),
  fundamentals: z.strictObject({
    data: SecFundamentalsPayloadSchema.nullable(),
    fetchedAt: z.string().nullable(),
    status: ResearchPanelStatusSchema,
  }),
  positioning: z.strictObject({
    data: YahooPositioningPayloadSchema.nullable(),
    fetchedAt: z.string().nullable(),
    status: ResearchPanelStatusSchema,
  }),
  symbol: EquitySymbolSchema,
})
export type SymbolDdResearchResponse = z.infer<typeof SymbolDdResearchResponseSchema>
