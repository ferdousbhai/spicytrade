import { createFileRoute } from '@tanstack/react-router'

import { SitePage } from '../components/site-page'
import { GLAMA_CONNECTOR_URL, MCP_ENDPOINT, publicPageHead } from '../domain/site'

export const Route = createFileRoute('/disclosures')({
  component: DisclosuresPage,
  head: () => publicPageHead({
    description: 'Options risk, market data, AI-generated content, and order placement disclosures for spicytrade.',
    path: '/disclosures',
    title: 'Risk disclosures',
  }),
})

function DisclosuresPage() {
  return (
    <SitePage title="Risk disclosures">
      <section>
        <h2>Not investment advice</h2>
        <p>spicytrade is software published by SummonGhost, Inc. It is not a broker-dealer or registered investment adviser. All DD, daily briefs, theses, and illustrative option structures are impersonal market commentary published identically for all readers, never paid for by issuers, and never tailored to your account or circumstances. Displayed percentage moves track the uninvested underlying security since publication, not option contract returns or brokerage fills, and past performance does not predict future results.</p>
      </section>
      <section>
        <h2>Options are risky</h2>
        <p>Options are complex and can lose value quickly; a long option can expire worthless and lose everything paid for it. Read <a href="https://www.theocc.com/company-information/documents-and-archives/options-disclosure-document" rel="noreferrer" target="_blank">Characteristics and Risks of Standardized Options</a> before trading them. Do not trade what you do not understand or cannot afford to lose.</p>
      </section>
      <section>
        <h2>Data and AI can be wrong</h2>
        <p>Quotes, Greeks, volatility figures, charts, news, and catalyst dates come from third parties, may be delayed, incomplete, wrong, or unavailable, and catalyst dates are estimates. The daily brief is written automatically by an AI model, and research summaries and agent answers are also model output; any of it can be mistaken. Confirm prices and contract details with your broker before acting.</p>
      </section>
      <section>
        <h2>Order placement</h2>
        <p>spicytrade places an order only through your own linked brokerage account, when your agent asks it to. spicytrade has no confirmation step of its own; any confirmation prompt comes from the agent you run. Before submitting, it resolves the exact contract, admits only defined-risk orders (a debit opening trade or a close of a verified position), checks the limit price against the current bid and ask, and requires a clean broker dry-run or preflight check. These checks limit mistakes; they do not make a trade sound. A submitted order, or an order status or balance spicytrade reports, is not proof the order was accepted, filled, cancelled, or priced as shown; verify with your broker. If a submission's outcome is uncertain, spicytrade does not retry it and blocks further orders on that account until it is reconciled; check your broker before placing it again.</p>
      </section>
      <section>
        <h2>Brokerage integrations and no affiliation</h2>
        <p>spicytrade supports brokerage integrations with tastytrade and Alpaca through their OAuth interfaces. It is not affiliated with or endorsed by any brokerage or data provider, and your broker alone executes, clears, and reports your trades.</p>
      </section>
      <section>
        <h2>MCP connector</h2>
        <p>spicytrade serves its remote MCP endpoint at <code>{MCP_ENDPOINT}</code> and is listed on <a href={GLAMA_CONNECTOR_URL} rel="noreferrer" target="_blank">Glama</a>.</p>
      </section>
    </SitePage>
  )
}
