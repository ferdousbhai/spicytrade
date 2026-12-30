# spicytrade

An options app your AI agent can drive. Orders go through your tastytrade account and are restricted to defined-risk trades. Your agent's long-lived broker credential stays in your OS keyring, never on spicytrade's servers.

Live at [spicy.trade](https://spicy.trade/watch).

![The spicytrade Watch page](docs/watch.png)

## What it does

- [Watch](https://spicy.trade/watch) is a public watchlist of US equities and ETFs with Yahoo Finance end-of-day closes, 1Y sparklines, 52-week ranges, a catalyst calendar, theses, and per-symbol research. No account required. Signed-in members who connect tastytrade also see live quotes and implied-volatility metrics (IV rank, percentile, and term structure), read on their own login.
- Signed-in members can pin and sync their own favorite symbols.
- [Daily brief](https://spicy.trade/brief) (with an [archive](https://spicy.trade/briefs)) publishes an options brief written automatically by an AI model in a separate private workflow. Most days it opens nothing and explains which names it reviewed and passed on. It is not personal advice.
- **Two MCP versions:**
  - **Read-Only Free (`https://spicy.trade/mcp`, 4 tools, no login):** Yahoo price history + technical studies, SEC EDGAR financials & filings, short interest/insiders, catalysts, and the daily brief (`read_market`, `research_symbol`, `read_brief`, `search_symbols`). Zero order tools; built for public AI directories.
  - **Brokerage & Guarded Trading (`https://spicy.trade/mcp/tastytrade` + local CLI):** direct OAuth 2.1 to your brokerage(s) with zero token custody. Free covers 1 broker / 1 account with guarded defined-risk order execution (9 tools: adds `read_options`, `read_account`, `preview_order`, `place_order`, `manage_order`); Pro (`$10/mo` or `$99/yr`, 14-day free trial at [spicy.trade/pricing](https://spicy.trade/pricing)) adds alerts on the positions you hold (`read_alerts`, `manage_alerts`, over the CLI or `/mcp/member`) and multi-broker and multi-account access.
- **Position alerts (Pro):** tell your agent, or the [Connect](https://spicy.trade/connect) tab, why you hold something, what would prove it wrong, and any optional end-of-day price target, floor, or daily move threshold. spicytrade checks three times a day for new SEC filings, catalysts, dates you set, expiry, and Yahoo Finance EOD price/move triggers, and emails you with your own reason beside the news. It stores no quantity, account, or balance, and you can delete a position any time.
- The local `spicytrade` CLI (`spicytrade tools`, `spicytrade call`, `spicytrade guide`) runs in your agent's shell. It keeps your broker credential in the OS keyring, mints a short-lived access token (cached in the keyring until near expiry), and attaches it per request. Nothing is registered with the agent; a workspace skill file tells Claude Code, Codex, or Antigravity the command is available.

## How orders stay safe

Every check runs on the server and outranks whatever the model suggests:

- Option contracts are resolved from the live option chain, never taken from model text.
- Orders are restricted to defined risk: a debit opening trade or a close of a verified position in your account. Naked short exposure is refused.
- The limit price is checked against the live bid and ask and against the broker's required tick size.
- A tastytrade dry-run must succeed without warnings before submission, which also checks buying power.
- Ambiguous submissions and replacements are never retried automatically; the account is quarantined from further orders until reconciled against order history.
- The Worker's own tastytrade credential reads instrument names and the trading session. Quotes, chains, and account paths require the caller's credential and never fall back to the Worker's grant.

spicytrade has no confirmation step of its own; any prompt before an order comes from the agent you run. These checks limit mistakes; they do not make a trade sound. See [risk disclosures](https://spicy.trade/disclosures).

## Quickstart for agent users

Use research and your own tastytrade account's live quotes, option chains, and Greeks in remote MCP connectors with OAuth 2.1 (no local install):

- **Gemini (web & mobile)**: open [Connectors](https://gemini.google.com/customize/connectors) → **Create custom app** and enter `https://spicy.trade/mcp/tastytrade` (1-click tastytrade OAuth for account reads & guarded orders) or `https://spicy.trade/mcp/member` (research and Pro position alerts).
- **Claude (web, desktop & mobile)**: open [Your plugins](https://claude.ai/plugins/yours) → **Add → Add custom connector** and enter `https://spicy.trade/mcp/tastytrade` (1-click tastytrade OAuth) or `https://spicy.trade/mcp/member` (research and Pro position alerts). spicytrade stores zero broker tokens in D1; tastytrade's refresh token is AEAD-encrypted inside the connector's refresh token.

For terminal/editor agents or anonymous public reads, point your MCP client at `https://spicy.trade/mcp`:

```sh
claude mcp add --transport http spicytrade https://spicy.trade/mcp
codex mcp add spicytrade --url https://spicy.trade/mcp
agy mcp add spicytrade https://spicy.trade/mcp
```

To connect your tastytrade account (macOS or Linux, Node.js 22+; Linux also needs `secret-tool` for the keyring; Windows is not supported):

```sh
curl -fsSL https://spicy.trade/install.sh | bash
```

That installs one file into `~/.local/share/spicytrade`, links `~/.local/bin/spicytrade`, and runs `spicytrade setup`, which prints a link and a short code. Open the link and enter the code in any browser on that computer or your phone to sign the computer in and continue to tastytrade's consent page. Run the install again to update. For agent-driven onboarding (where the agent runs `spicytrade connect` itself), pass `bash -s -- --connector-only` and follow the [connect guide](https://spicy.trade/connect/guide). Agents can read [llms.txt](https://spicy.trade/llms.txt) for the full map.

## Architecture

Cloudflare Workers app built with TanStack Start, React, and D1, with market data from tastytrade and the local `spicytrade` CLI in `ops/spicytrade/`. See [AGENTS.md](AGENTS.md) for the directory layout, security boundaries, and working rules.

```sh
npm install
npm run dev        # http://localhost:3000
npm test && npm run lint && npm run build
```

## Disclaimer

spicytrade is independent software and research tooling run by SummonGhost, Inc., and nothing it shows, including the daily brief or MCP tool outputs, is financial advice or a recommendation to buy or sell any security. It is not a broker-dealer or registered investment adviser, and it is not paid by issuers. Options are risky and can expire worthless. Data and AI output can be wrong. Read the [risk disclosures](https://spicy.trade/disclosures). Not affiliated with or endorsed by tastytrade.

## License

[MIT](LICENSE)
