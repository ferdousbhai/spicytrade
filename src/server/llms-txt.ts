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

> Options market data and research for US equities and ETFs -- quotes, implied-volatility
> metrics, a catalyst calendar, and a daily options brief -- with guarded order placement
> through a member's own tastytrade account. Agents should use the MCP server at
> ${MCP_ENDPOINT} rather than scraping the web app.

The web app is client-rendered; its views need JavaScript. Each published brief and each
symbol on the public watchlist also has a server-rendered page that reads without it. Every
account read and every order goes through the MCP server, never through the web app, and the
server's own guards decide what is admissible.

## MCP server

- [MCP endpoint (Streamable HTTP)](${MCP_ENDPOINT}): Connect directly with no credential for the public tier: the site's cached snapshot quotes, catalysts, research reads and the daily brief. Its \`sign_in\` tool asks the client to start OAuth sign-in for the member tier.
- [Member MCP endpoint (OAuth 2.1 required)](${MCP_MEMBER_ENDPOINT}): Always challenges unauthenticated callers with HTTP 401 so remote MCP connectors (Gemini web/mobile, Claude web/desktop/mobile) launch OAuth 2.1 sign-in immediately for live quotes, chains, Greeks, and research writes.
- [Direct tastytrade MCP endpoint (1-click broker OAuth 2.1)](${MCP_TASTYTRADE_ENDPOINT}): Exposes a stateless OAuth 2.1 + DCR + PKCE S256 bridge backed by spicytrade's trusted tastytrade app so remote connectors (Claude, Gemini web/mobile) connect in one click with zero D1 token storage, presenting a 15-minute tastytrade JWT access token per request for account reads and guarded order placement.
- [Connect in the current agent](${CONNECT_GUIDE_URL}): Follow this guide to install the local \`spicytrade\` command and approve browser authorization without launching a new agent. The agent then calls tools from its own shell. The command keeps credentials in the OS keyring; no agent configuration holds a credential.
- [Local command installer](${INSTALL_SCRIPT_URL}): Use \`--connector-only\` for agent-driven onboarding. Manual terminal setup remains available.
- [OAuth protected resource metadata](${at(`/.well-known/oauth-protected-resource${MCP_PATH}`)}): How an HTTP MCP client discovers sign-in for \`${MCP_PATH}\`.
- [Member OAuth protected resource metadata](${at(`/.well-known/oauth-protected-resource${MCP_MEMBER_PATH}`)}): How an OAuth-first connector discovers sign-in for \`${MCP_MEMBER_PATH}\`.
- [Direct tastytrade OAuth protected resource metadata](${at(`/.well-known/oauth-protected-resource${MCP_TASTYTRADE_PATH}`)}): How a remote connector discovers direct tastytrade OAuth for \`${MCP_TASTYTRADE_PATH}\`.
- [MCP server card](${at(MCP_SERVER_CARD_PATH)}): Machine-readable remote MCP discovery document.
- [Full agent guide](${at('/llms-full.txt')}): This file plus the guide the MCP server publishes as its \`spicytrade://guide\` resource.

## Public JSON

- [Market snapshot](${at('/api/public-snapshot')}): The tracked watchlist's tickers, catalysts, market state, and the latest brief.
- [Symbol search](${at('/api/public-symbol-search')}): \`?q=\` one ticker or company name; a resolved name may be added to the tracked watchlist.
- [Catalysts](${at('/api/public-catalysts')}): \`?symbol=\` dated events for one symbol, with sources.
- [Brief archive](${at('/api/public-daily-briefs')}): \`?before=YYYY-MM-DD\` the latest daily brief published before that market date.
- [Living DD theses](${at('/api/public-theses')}): Active theses with monitoring timelines, trigger-radar setups on watch, and closed track record.

## Pages

- [Watch](${at('/watch')}): The market table and one symbol's detail.
- [DD](${at('/dd')}): The living DD hub: active high-conviction theses tracked over time, setups on watch with entry triggers, closed track record, and latest daily digest.
- [Thesis dossiers](${at('/sitemap.xml')}): One permanent server-rendered page per DD thesis at \`${thesisPagePath('symbol-YYYY-MM-DD')}\` -- variant view, kill switch, live scoreboard, monitoring timeline, payoff calculator, and evidence.
- [DD & brief archive](${at(BRIEF_ARCHIVE_PATH)}): Every published daily issue by market date, server-rendered, linking to one page per issue at \`${briefPagePath('YYYY-MM-DD')}\`.
- [Brief Atom feed](${at(BRIEF_FEED_PATH)}): Atom 1.0 feed of published daily options briefs.
- [Symbol pages](${at('/sitemap.xml')}): One server-rendered Ticker DD Workbench per symbol on the public watchlist at \`${symbolPagePath('SYMBOL')}\` -- living DD status, price regime & returns, 8-quarter SEC EDGAR financials, short interest & insider positioning, SEC primary filings, IV metrics, payoff calculator, catalysts, and verified evidence; the sitemap lists them all.
- [Connect](${at('/connect')}): Setup commands for connecting an agent.
- [Pricing](${PRICING_URL}): Free ($0: public Watch/DD + 1-broker, 1-account read-only MCP) and Pro ($10/mo or $99/yr, 14-day free trial: multi-broker & multi-account MCP across tastytrade and Alpaca + guarded order execution).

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
