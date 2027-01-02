import {
  BRIEF_ARCHIVE_PATH,
  BRIEF_FEED_PATH,
  briefPagePath,
  CONNECT_GUIDE_URL,
  INSTALL_SCRIPT_URL,
  MCP_ENDPOINT,
  MCP_MEMBER_ENDPOINT,
  MCP_MEMBER_PATH,
  MCP_PATH,
  MCP_TASTYTRADE_ENDPOINT,
  MCP_TASTYTRADE_PATH,
  PRICING_URL,
  SITE_NAME,
  symbolPagePath,
  thesisPagePath,
} from '../domain/site'
import { SPICE_GUIDE } from './doctrine'
import { MCP_SERVER_CARD_PATH } from './mcp-server-card'

/**
 * `/llms.txt` and `/llms-full.txt` (https://llmstxt.org): what the site is and how an agent
 * should use it, for an agent that arrived at the address rather than at `/mcp`.
 *
 * Assembled from the same constants the connect screen and the MCP guide use, so a moved endpoint
 * or a renamed tool changes this with them instead of leaving a second copy to drift. Same trust
 * rule as the MCP doctrine: nothing here comes from D1, a provider, or a model.
 */

const ORIGIN = new URL(MCP_ENDPOINT).origin
const at = (path: string) => `${ORIGIN}${path}`

export function llmsTxt(): string {
  return `
# ${SITE_NAME}

> Options research for US equities and ETFs -- a catalyst calendar, SEC filings, a daily
> options brief, and broker-agnostic position alerts -- plus live quotes, volatility, and
> guarded order placement through a member's own brokerage login. Agents should use the MCP
> server at ${MCP_ENDPOINT} rather than scraping the web app.

The web app is client-rendered; its views need JavaScript. Each published brief and each
symbol on the public watchlist also has a server-rendered page that reads without it. Every
account read and every order goes through the MCP server, never through the web app, and the
server's own guards decide what is admissible.

## MCP server

- [Public Read-Only MCP endpoint (Free, 4 tools)](${MCP_ENDPOINT}): Connect directly with no credential for price history, SEC filings, fundamentals, short interest, catalysts, and the daily brief (\`read_market\`, \`research_symbol\`, \`read_brief\`, \`search_symbols\`). Zero order tools; not financial advice.
- [Member MCP endpoint (OAuth 2.1 required)](${MCP_MEMBER_ENDPOINT}): Launches OAuth 2.1 sign-in for research writes and Pro position alerts (works for positions held at any broker). Live quotes, option chains, and Greeks require a member's own broker login (tastytrade or Alpaca) on the request.
- [Direct tastytrade MCP endpoint (Pro, 1-click broker OAuth 2.1)](${MCP_TASTYTRADE_ENDPOINT}): Stateless OAuth 2.1 + DCR + PKCE S256 bridge with zero D1 token storage, adding brokerage reads and guarded order execution (9 tools) for SpicyTrade Pro ($10/mo or $99/yr, 30-day free trial).
- [Connect in the current agent](${CONNECT_GUIDE_URL}): Follow this guide to install the local \`spicytrade\` command and approve browser authorization without launching a new agent. The agent then calls tools from its own shell. The command keeps credentials in the OS keyring; no agent configuration holds a credential.
- [Local command installer](${INSTALL_SCRIPT_URL}): Use \`--connector-only\` for agent-driven onboarding. Manual terminal setup remains available.
- [OAuth protected resource metadata](${at(`/.well-known/oauth-protected-resource${MCP_PATH}`)}): How an HTTP MCP client discovers sign-in for \`${MCP_PATH}\`.
- [Member OAuth protected resource metadata](${at(`/.well-known/oauth-protected-resource${MCP_MEMBER_PATH}`)}): How an OAuth-first connector discovers sign-in for \`${MCP_MEMBER_PATH}\`.
- [Direct tastytrade OAuth protected resource metadata](${at(`/.well-known/oauth-protected-resource${MCP_TASTYTRADE_PATH}`)}): How a remote connector discovers direct tastytrade OAuth for \`${MCP_TASTYTRADE_PATH}\`.
- [MCP server card](${at(MCP_SERVER_CARD_PATH)}): Machine-readable remote MCP discovery document.
- [Full agent guide](${at('/llms-full.txt')}): This file plus the guide the MCP server publishes as its \`spicytrade://guide\` resource.

## Public JSON

- [Market snapshot](${at('/api/public-snapshot')}): The tracked watchlist's names, Yahoo Finance end-of-day closes, 52-week ranges, catalysts, market state, and the latest brief. Never carries tastytrade quotes or IV metrics.
- [Year candles](${at('/api/public-year-candles')}): 1-year Yahoo Finance daily close series for tracked watchlist sparklines.
- [Symbol search](${at('/api/public-symbol-search')}): \`?q=\` one ticker or company name; a resolved name may be added to the tracked watchlist.
- [Catalysts](${at('/api/public-catalysts')}): \`?symbol=\` dated events for one symbol, with sources.
- [Brief archive](${at('/api/public-daily-briefs')}): \`?before=YYYY-MM-DD\` the latest daily brief published before that market date.
- [Living DD theses](${at('/api/public-theses')}): Active theses with monitoring timelines, trigger-radar setups on watch, and closed track record.

## Pages

- [Watch](${at('/watch')}): The watchlist and one symbol's detail, with Yahoo end-of-day closes and 1Y charts (plus optional live quotes and IV for members who connect tastytrade).
- [DD](${at('/dd')}): The living DD hub: active options theses tracked over time, setups on watch with entry triggers, closed track record, and latest daily digest.
- [Thesis dossiers](${at('/sitemap.xml')}): One permanent server-rendered page per DD thesis at \`${thesisPagePath('symbol-YYYY-MM-DD')}\` -- variant view, kill switch, move vs SPY as of the last review, monitoring timeline, and evidence.
- [DD & brief archive](${at(BRIEF_ARCHIVE_PATH)}): Every published daily issue by market date, server-rendered, linking to one page per issue at \`${briefPagePath('YYYY-MM-DD')}\`.
- [Brief Atom feed](${at(BRIEF_FEED_PATH)}): Atom 1.0 feed of published daily options briefs.
- [Symbol pages](${at('/sitemap.xml')}): One server-rendered Ticker DD Workbench per symbol on the public watchlist at \`${symbolPagePath('SYMBOL')}\` -- living DD status, 8-quarter SEC EDGAR financials, short interest & insider positioning, SEC primary filings, catalysts, and verified evidence; the sitemap lists them all.
- [Connect](${at('/connect')}): Setup commands for connecting an agent.
- [Pricing](${PRICING_URL}): Free ($0: public Watch/DD + 4-tool research MCP + 1 local read-only brokerage account via CLI) and Pro ($10/mo or $99/yr, 30-day free trial: hosted remote tastytrade MCP, guarded order execution, email and agent alerts on positions held at any broker for new SEC filings, catalysts, custom dates, expiry, and Yahoo EOD price/move thresholds, plus multi-broker & multi-account MCP across tastytrade and Alpaca).

## Optional

- [Terms](${at('/terms')})
- [Privacy](${at('/privacy')})
- [Disclosures](${at('/disclosures')})
`.trim() + '\n'
}

export function llmsFullTxt(): string {
  return `${llmsTxt()}
## Agent guide

The guide below is the \`spicytrade://guide\` resource an MCP client reads on demand.

${SPICE_GUIDE.replace(/^# .*\n+/, '')}
`
}
