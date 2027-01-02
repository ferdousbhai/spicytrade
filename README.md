# spicytrade

Options research, broker-agnostic position alerts, and defined-risk order execution your AI agent can drive. Broker credentials stay in your OS keyring, never on spicytrade's servers.

Live at [spicy.trade](https://spicy.trade/dd).

![The spicytrade Watch page](docs/watch.png)

## What it does

- **[DD](https://spicy.trade/dd)** ([archive](https://spicy.trade/briefs)): daily AI-written options theses, setups on watch with concrete triggers, and closed track record. Most days it opens nothing and logs why each name passed. Not financial advice.
- **[Watch](https://spicy.trade/watch)**: public US equity & ETF watchlist with Yahoo Finance end-of-day closes, 1Y sparklines, 52-week ranges, catalysts, SEC EDGAR financials/filings, and a payoff calculator. Signed-in members who connect tastytrade optionally overlay live quotes and IV metrics on their own login.
- **Position alerts (Pro: `$10/mo` or `$99/yr`, 30-day free trial at [pricing](https://spicy.trade/pricing))**: works for positions held at *any* broker. Record a contract, entry price, why you hold it, what proves it wrong, dates, and optional Yahoo EOD price/move thresholds. Checked three times daily for SEC filings, catalysts, expiry, and price triggers; emailed with your reason beside the news. No quantity, account, or balance is stored.
- **MCP endpoints:**
  - `https://spicy.trade/mcp`: Free, no login (4 tools: `read_market`, `research_symbol`, `read_brief`, `search_symbols`).
  - `https://spicy.trade/mcp/member`: Google OAuth, any broker; adds research writes and Pro `read_alerts` / `manage_alerts`.
  - `https://spicy.trade/mcp/tastytrade`: Pro (`30-day free trial`) 1-click tastytrade OAuth 2.1 (zero D1 token storage); adds `read_options`, `read_account`, `preview_order`, `place_order`, and `manage_order` across linked accounts (local CLI covers 1 read-only account Free).

## Order guards

Every check runs server-side and outranks model output:

- Live chain resolution: option contracts are resolved from the live chain, never taken from model text.
- Defined risk only: debit opens or closes of verified positions; naked shorts are refused.
- Market guard: limit prices are checked against live bid/ask and required tick sizes.
- Broker dry-run: a clean preflight check (including buying power) is required before submission.
- Ambiguity quarantine: ambiguous submissions or replacements are never retried; the account is quarantined until reconciled against order history.

spicytrade has no confirmation prompt of its own; your agent handles confirmation. See [risk disclosures](https://spicy.trade/disclosures).

## Connect an agent

**Remote (web & mobile, no install):** add `https://spicy.trade/mcp/member` (any broker: research & Pro alerts) or `https://spicy.trade/mcp/tastytrade` (Pro: tastytrade account & guarded orders) in [Gemini Connectors](https://gemini.google.com/customize/connectors) or [Claude Plugins](https://claude.ai/plugins/yours).

**Terminal/editor MCP (research & Pro alerts):**

```sh
claude mcp add --transport http spicytrade https://spicy.trade/mcp
codex mcp add spicytrade --url https://spicy.trade/mcp
agy mcp add spicytrade https://spicy.trade/mcp
```

**Local CLI with keyring-backed brokerage access** (macOS or Linux, Node.js 22+; Linux needs `secret-tool`):

```sh
curl -fsSL https://spicy.trade/install.sh | bash
```

Installs `~/.local/bin/spicytrade`, runs `spicytrade setup`, and writes a workspace skill for Claude Code, Codex, or Antigravity. Pass `bash -s -- --connector-only` for agent-driven setup ([connect guide](https://spicy.trade/connect/guide)). Full machine-readable index: [llms.txt](https://spicy.trade/llms.txt).

## Development

Cloudflare Workers app built with TanStack Start, React, and D1, with the local CLI in `ops/spicytrade/`. See [AGENTS.md](AGENTS.md) for layout, trust boundaries, and ship rules.

```sh
npm install
npm run dev        # http://localhost:3000
npm test && npm run lint && npm run lint:prose && npm run build
```

## Disclaimer

Independent software by SummonGhost, Inc. Nothing shown on the site, daily brief, or MCP tools is financial advice, and SummonGhost is not a broker-dealer or investment adviser. Options carry substantial risk and can expire worthless. Not affiliated with or endorsed by tastytrade, Alpaca, or Yahoo Finance.

## License

[MIT](LICENSE)
