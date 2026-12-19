import { z } from 'zod'

import { type AgentTool } from '../domain/agent-tool'
import { ModelTextEquitySymbolType } from '../domain/instrument'
import { textResult } from './agent-tool-result'
import { CallerVisibleError } from './caller-visible-error'
import { type AppEnv } from './env'
import { readOrRefreshSecFilings, readOrRefreshSecFundamentals } from './sec-edgar'
import { tickerSymbolsArgument } from './ticker-arguments'
import { readOrRefreshYahooPositioning } from './yahoo-positioning'

const SymbolParameter = z.strictObject({
  symbol: ModelTextEquitySymbolType.describe('US equity or ADR ticker symbol, e.g. CHWY, NVDA, or BRK/B.'),
})

function requireSymbol(raw: string): string {
  const [symbol] = tickerSymbolsArgument([raw])
  if (!symbol) throw new CallerVisibleError('Symbol is invalid.')
  return symbol
}

function requireDb(env: AppEnv, label: string): D1Database {
  if (!env.DB) throw new CallerVisibleError(`${label} data is unavailable.`)
  return env.DB
}

/**
 * Attention-funded public MCP research tools backed by source-isolated D1 receipt caches:
 * - `read_fundamentals` (SEC EDGAR US-GAAP quarterly + annual XBRL, or Yahoo ADR quarterly fallback)
 * - `read_sec_filings` (SEC EDGAR 10-K/10-Q/8-K/13D/S-3/Form 4 with activist & dilution flags)
 * - `read_positioning` (Yahoo Finance short interest, insider/institutional ownership, valuation,
 *   consensus forward estimates, and recent Form 4 insider transactions)
 */
export function createDdResearchTools(env: AppEnv) {
  const fundamentals: AgentTool<typeof SymbolParameter> = {
    description: 'Read quarterly (up to 8Q) and annual (up to 4Y) fundamental financials for one symbol: '
      + 'revenue and YoY growth, gross/operating margins, operating cash flow, CapEx, free cash flow, '
      + 'cash, total debt, net cash/debt, diluted shares, and YoY dilution/buyback %. Sourced from '
      + 'SEC EDGAR XBRL (or Yahoo Finance quarterly statements for non-US ADRs) and cached in D1.',
    execute: async (params) => {
      const db = requireDb(env, 'Fundamental')
      const symbol = requireSymbol(params.symbol)
      const now = new Date()
      const sec = await readOrRefreshSecFundamentals(db, symbol, now)
      if (sec.status === 'ready' && sec.data) {
        return textResult({
          fetchedAt: sec.fetchedAt,
          fundamentals: sec.data,
          status: sec.status,
          symbol,
        })
      }
      // For foreign 20-F ADRs absent from SEC US-GAAP XBRL, fall back to Yahoo quarterly financials
      // with explicit provider attribution.
      if (sec.status === 'unavailable') {
        const yahoo = await readOrRefreshYahooPositioning(db, symbol, { includeAdrFinancials: true, now })
        if (yahoo.data?.adrQuarterly?.length) {
          return textResult({
            adrQuarterly: yahoo.data.adrQuarterly,
            fetchedAt: yahoo.fetchedAt,
            provider: yahoo.data.provider,
            secStatus: sec.status,
            status: 'ready',
            symbol,
          })
        }
      }
      return textResult({
        fetchedAt: sec.fetchedAt,
        fundamentals: null,
        status: sec.status,
        symbol,
      })
    },
    name: 'read_fundamentals',
    parameters: SymbolParameter,
  }

  const filings: AgentTool<typeof SymbolParameter> = {
    description: 'Read recent SEC EDGAR primary filings (10-K, 10-Q, 8-K, SC 13D/G activist, '
      + 'S-3/424B5 shelf dilution, Form 4) with canonical sec.gov links and activist/dilution/Form-4 '
      + 'risk counters for one symbol. Attention-funded and cached in D1.',
    execute: async (params) => {
      const db = requireDb(env, 'SEC filing')
      const symbol = requireSymbol(params.symbol)
      const result = await readOrRefreshSecFilings(db, symbol, new Date())
      return textResult({
        fetchedAt: result.fetchedAt,
        filings: result.data,
        status: result.status,
        symbol,
      })
    },
    name: 'read_sec_filings',
    parameters: SymbolParameter,
  }

  const positioning: AgentTool<typeof SymbolParameter> = {
    description: 'Read short interest (% float, days to cover, shares short vs prior month), '
      + 'insider and institutional ownership %, valuation multiples (EV/EBITDA, EV/Revenue, forward P/E), '
      + 'consensus forward revenue/EPS estimates, and recent Form 4 insider buys/sales from Yahoo Finance. '
      + 'Attention-funded and cached in D1.',
    execute: async (params) => {
      const db = requireDb(env, 'Positioning')
      const symbol = requireSymbol(params.symbol)
      const result = await readOrRefreshYahooPositioning(db, symbol, { now: new Date() })
      return textResult({
        fetchedAt: result.fetchedAt,
        positioning: result.data,
        status: result.status,
        symbol,
      })
    },
    name: 'read_positioning',
    parameters: SymbolParameter,
  }

  return [fundamentals, filings, positioning]
}
