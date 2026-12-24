# spicytrade

An options app your AI agent can drive. Orders go through your tastytrade account and are restricted to defined-risk trades. Your long-lived broker credential stays in your OS keyring, never on spicytrade's servers.

Live at [spicy.trade](https://spicy.trade/watch).

![The spicytrade Watch page](docs/watch.png)

## What it does

- [Watch](https://spicy.trade/watch) is a public market table for tracked US equities and ETFs with quotes, implied-volatility metrics (IV rank, percentile, and term structure), liquidity, a catalyst calendar, and per-symbol detail. No account required.
- Signed-in members can pin and sync their own favorite symbols.
- [Daily brief](https://spicy.trade/brief) (with an [archive](https://spicy.trade/briefs)) publishes an options brief written automatically by an AI model in a separate private workflow. Most days it opens nothing and explains which names it reviewed and passed on. It is not personal advice.
- MCP tools at `https://spicy.trade/mcp` work without credentials on the public tier (snapshot quotes, price history, catalysts, research reads, and the brief). Signing in adds live broker quotes, option chains, Greeks, and research writes; presenting a tastytrade credential adds account reads and guarded order placement.
- The local `spicytrade` CLI (`spicytrade tools`, `spicytrade call`, `spicytrade guide`) runs in your agent's shell. It keeps your broker credential in the OS keyring, mints a short-lived access token (cached in the keyring until near expiry), and attaches it per request. Nothing is registered with the agent; a workspace skill file tells Claude Code, Codex, or Antigravity the command is available.

## How orders stay safe

Every check runs on the server and outranks whatever the model suggests:

- Option contracts are resolved from the live option chain, never taken from model text.
- Orders are restricted to defined risk: a debit opening trade or a close of a verified position in your account. Naked short exposure is refused.
- The limit price is checked against the live bid and ask and against the broker's required tick size.
- A tastytrade dry-run must succeed without warnings before submission, which also checks buying power.
- Ambiguous submissions and replacements are never retried automatically; the account is quarantined from further orders until reconciled against order history.
- The Worker keeps its own tastytrade credential for market data only. Account paths require the caller's credential and never fall back to the Worker's grant.

spicytrade has no confirmation step of its own; any prompt before an order comes from the agent you run. These checks limit mistakes; they do not make a trade sound. See [risk disclosures](https://spicy.trade/disclosures).

## Quickstart for agent users

Use live quotes, option chains, Greeks, and research directly in remote MCP connectors with OAuth 2.1 (no local install):

- **Gemini (web & mobile)**: open [Connectors](https://gemini.google.com/customize/connectors) → **Create custom app** and enter `https://spicy.trade/mcp/member`.
- **Claude (web, desktop & mobile)**: open [Your plugins](https://claude.ai/plugins/yours) → **Add → Add custom connector** and enter `https://spicy.trade/mcp/member`.
- **Direct tastytrade on Claude / Gemini mobile**: use `https://spicy.trade/mcp/tastytrade` with your own personal tastytrade OAuth app (`read` and `trade` scopes on `my.tastytrade.com`, redirect URI `https://claude.ai/api/mcp/auth_callback` for Claude or **Additional settings → Copy redirect URI** in Gemini). Your connector authenticates directly with tastytrade; spicytrade never touches your tastytrade OAuth flow or refresh token.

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

spicytrade is software run by an individual. It is not a broker-dealer or registered investment adviser, and nothing it shows, including the daily brief, is investment advice. Options are risky and can expire worthless. Data and AI output can be wrong. Read the [risk disclosures](https://spicy.trade/disclosures). Not affiliated with or endorsed by tastytrade.

## License

[MIT](LICENSE)
