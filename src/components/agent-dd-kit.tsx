import { useState } from 'react'

import { CopyBlock } from './copy-block'

type PromptId = 'full_dd' | 'kill_switch' | 'leaps_check'

const PROMPT_TABS = [
  { id: 'full_dd', label: 'Full DD' },
  { id: 'kill_switch', label: 'Kill-switch audit' },
  { id: 'leaps_check', label: 'LEAPS check' },
] as const satisfies ReadonlyArray<{ id: PromptId; label: string }>

function buildPrompt(
  kind: PromptId,
  symbol: string,
  killSwitch?: string | null,
  thesisSlug?: string,
): string {
  switch (kind) {
    case 'full_dd':
      return `Run a fundamental + options DD on ${symbol} via spicytrade MCP: call read_fundamentals, read_sec_filings, read_positioning, read_catalysts, read_market_metrics, and read_theses for ${symbol}. Check revenue/margin/FCF inflection, net cash vs debt, share dilution or S-3 shelves, short interest and Form 4 insiders, then state the variant view, the single falsifiable kill switch, and whether a 6-18m LEAPS call or debit spread is warranted.`
    case 'kill_switch':
      return killSwitch
        ? `Audit the ${symbol} DD${thesisSlug ? ` (${thesisSlug})` : ''} kill switch ("${killSwitch}") via spicytrade MCP: call read_theses, read_fundamentals, read_sec_filings, and read_positioning for ${symbol}. Check the newest 10-Q/10-K/8-K/S-3/Form 4 filings for any evidence that breaks the thesis. If you find a primary-source passage supporting or falsifying it, save it with record_evidence (stance: "supporting" or "risk"${thesisSlug ? `, thesisId: "${thesisSlug}"` : ''}).`
        : `Audit the bear case and blowup risks on ${symbol} via spicytrade MCP: call read_fundamentals, read_sec_filings, and read_positioning for ${symbol}. Inspect cash runway vs debt, YoY share dilution, any S-3/424B5 shelf or 13D filings, short interest trend, and insider sales. Record the sharpest primary-source counter-evidence with record_evidence (stance: "risk").`
    case 'leaps_check':
      return `Evaluate defined-risk 6-18m LEAPS structures on ${symbol} via spicytrade MCP: call read_market_metrics, read_catalysts, and find_option_contracts for ${symbol} (then read_option_greeks on the most liquid expirations). Compare IV rank vs HV30, bid-ask spread %, open interest, and breakeven vs upcoming catalysts; propose either a debit call/put spread, LEAPS call, shares, or pass.`
  }
}

/**
 * One-click contextual Agent DD Kit wired to the spicytrade MCP surface, rendered on
 * `/options/$symbol` and `/dd/$slug` right beneath the payoff explorer.
 */
export function AgentDdKit({
  killSwitch,
  symbol,
  thesisSlug,
}: {
  killSwitch?: string | null
  symbol: string
  thesisSlug?: string
}) {
  const [selected, setSelected] = useState<PromptId>(killSwitch ? 'kill_switch' : 'full_dd')
  const prompt = buildPrompt(selected, symbol, killSwitch, thesisSlug)

  return (
    <section aria-labelledby="agent-dd-kit-title" className="structure-explorer agent-dd-kit">
      <h2 id="agent-dd-kit-title">Agent DD kit</h2>
      <p className="public-page-meta">Paste into any agent connected to spicy.trade/mcp.</p>
      <div aria-label="DD prompt presets" className="watch-filters" role="group">
        {PROMPT_TABS.map((tab) => (
          <button
            aria-pressed={selected === tab.id}
            className="watch-filter-chip"
            key={tab.id}
            onClick={() => setSelected(tab.id)}
            type="button"
          >
            {tab.label}
          </button>
        ))}
      </div>
      <CopyBlock label={`${symbol} prompt`} value={prompt} />
    </section>
  )
}
