# spicytrade

Options application on Cloudflare with a public market surface, member favorites, Pro position
alerts, and a stateless MCP surface members drive from their own agents. Agent loops and
long-lived broker credentials live on the member's machine, never here.

This file states cross-cutting rules no single file can enforce. Leave file indexes, counts,
dates, and history to code and adjacent comments. Read relevant code before changing behavior.

## Layout

`src/domain/` pure schemas and logic · `src/server/` Cloudflare and provider code ·
`src/routes/api.*` thin HTTP adapters · `src/data/` reactive browser persistence ·
`src/components/` product surfaces · `migrations/` D1 schema · `ops/` local `spicytrade` CLI
(`ops/spicytrade/`, bundled by `tools/build-agent.mjs`, installed by `public/install.sh`),
bootstrap Workers, and edge rulesets · `tools/` build scripts and custom lint rules.

## Boundaries

- **Three separate audiences:** public, authenticated member, and owner are distinct, not rungs.
  Account identity, account-derived data, watchlist provenance, brokerage state, tokens, and
  mutations are never public. Owner-only tools are absent from a member's `tools/list`, never
  present and refused.
- **Licensed market data & caller credentials:** no public surface carries a tastytrade quote,
  volatility figure, or price level derived from one. Public closes, 1Y sparklines, and EOD
  watchdog checks come from Yahoo Finance (`yahoo_daily_candles`). Live quotes, IV metrics,
  chains, Greeks, account reads, and order placement require a broker credential *presented on the
  request* and serve only that customer; the Worker's own tastytrade credential is behind an exact
  GET allowlist (instrument names and trading session only) and must never be used as a fallback.
  A member's web quotes stay in memory, never stored.
- **Zero broker credential custody:** no member's long-lived broker credential is stored in D1.
  The local `spicytrade` CLI keeps it in the OS keyring and attaches short-lived access tokens per
  request. On the site, `Connect tastytrade` requests `read` scope only and seals the refresh
  token in an AEAD HttpOnly cookie bound to the user id (`src/server/tastytrade-web-connection.ts`),
  serving quotes to that browser alone and never reaching account or order paths.
- **Broker adapters:** every account read and mutation routes through a `BrokerAdapter` selected
  from a fail-closed registry (`src/server/brokers/index.ts`). Provider JSON, REST paths, and
  field names never cross that boundary.
- **Guarded execution:** trading runs one server-side guard chain that outranks model output:
  live chain contract resolution, portfolio guard (defined-risk debit opens or verified closes
  only, never naked shorts), market guard (live bid/ask + tick grid), and a clean broker dry-run.
  Every tool must declare MCP annotations (undeclared tools throw). Never auto-retry an ambiguous
  broker mutation: ambiguous submit/replace quarantines the account until reconciled against order
  history; ambiguous cancel reports ambiguity without lifting future placement guards.
- **Untrusted content & provenance:** provider, model, and social content are untrusted.
  Deterministic schemas bind symbols, dates, provenance, URLs, and actions; model output never
  authorizes a trade or trusted citation. Research catalysts are estimated, require a date in the
  retained page text fetched in that run, and never cite private discovery sources. Never merge
  fields across producers.
- **Watchlist & attention:** catalyst searches follow reader attention and write receipts so
  repeats cost nothing while distinguishing unsearched from empty. The internal watchlist grows on
  search; stronger provenance overwrites weaker, never the reverse, and prunes drop weaker first.
  Public reads see only the source-neutral, alphabetized union.
- **Provider-isolated D1 storage:** market-data tables hold one provider and contract each;
  `catalysts` isolates producers by `source_provider` and provider-prefixed ids. Derived
  recommendations/projections are never authoritative source storage.
- **Stateless MCP auth & doctrine:** no credential gets public tier only; signed-in members
  authenticate via hashed minted tokens or OAuth access tokens. `/mcp/tastytrade` uses the
  stateless OAuth 2.1 + DCR + PKCE S256 bridge (`/oauth/tastytrade/*`, zero D1 storage, tastytrade
  refresh token AEAD-encrypted inside the connector's refresh token) and verifies 15-minute
  `at+jwt` tokens against tastytrade's JWKS (order tools gated on `trade` scope). No shared secret
  or fallback bypass exists. MCP `instructions` and prompts come strictly from repo constants
  (never D1, provider, model, or fetched content) and advise rather than command.
- **Watched positions (Pro):** stores only contract, entry price, optional EOD close/move
  thresholds, and the member's words; never quantity, account, or balance. Monitoring reads
  public facts and Yahoo EOD closes only, never tastytrade quotes. Reading and deleting on the
  site stays open to all members so a lapsed plan never traps saved positions.
- **Daily brief ingress:** written solely through the owner-only `/api/owner/workflow` endpoint
  authenticated by a revocable minted owner agent token (never cookies or browser origins), parsed
  against this Worker's schema and stored atomically.
- **Logging & errors:** secrets and account numbers stay server-side, missing bindings fail
  closed, and logs carry event/error names only (never tokens, digests, account numbers, user ids,
  or provider bodies). Refusals use this repo's vocabulary, never raw frame/payload values.

## Working rules

- Keep the interactive vs unattended asymmetry: `spicytrade call` attaches keyring tokens per
  request; unattended jobs authenticate with no broker header so account/quote tools fail
  structurally.
- `/llms.txt` and `/llms-full.txt` derive from `src/domain/site.ts` and `src/server/doctrine.ts`;
  edit those sources, not copies. Browser WebMCP tools (`src/components/webmcp-tools.ts`) act as
  the reader and never expose account or order actions.
- No magic numbers or duplicate limits: define each bound at its authoritative boundary with a
  named policy, platform/provider limit, or resource budget, and derive downstream values.
- Never silently coerce, synthesize, truncate, repair, fall back, or substitute missing, stale, or
  invalid state into apparent success. Defaults apply only to omitted optional inputs. Fail
  visibly unless degraded behavior is part of the contract, observable, and tested.
- Record non-obvious privacy, trust, persistence, concurrency, or execution decisions in adjacent
  comments; do not write parallel prose docs. Preserve unrelated dirty-worktree changes. Use `rg`
  for discovery.
- Production auto-deploys from `main` via Cloudflare Workers Builds (do not add a deploy workflow).
  `npm run build` applies D1 migrations only in production CI builds. Drop/rename migrations go in
  a follow-up push after live code stops reading the old table/column.

## UI, Security & Ship Rules

- **Scales & comparisons**: never mix incomparable units/windows on one chart or table; anchor P/L
  on true zero; round before attaching signs/tones (never `+0%` or `−0%`); put minus before
  currency (`−$5`, never `$-5`).
- **Subtractive UI & clean copy**: cut redundant sections, step strips, controls, and restating
  subtitles; never repeat a visible CTA, link, or logo; keep `npm run lint:prose` at zero warnings.
- **Security & SEO**: ignore raw `X-Forwarded-Host`/`Proto` on cached or canonical responses; ship
  `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, `HSTS`, and nonce `CSP`
  (`frame-ancestors 'none'`); keep `no-store` on private APIs, protect static/OG `Cache-Control`,
  mark auth/approval pages `noindex`, and maintain per-page `canonical`/OG/Twitter tags plus
  `/sitemap.xml`.
- **Verify locally**: run the command block below, plus headless desktop (`1440x900`) and mobile
  (`390x844`) visual checks with an isolated `agent-browser --session spicytrade` and `trap`
  cleanup.
- **Ship means live**: push `main`, watch Cloudflare Workers Builds (or run `npm run deploy` via
  `cf` if no auto-build triggers), and verify `https://spicy.trade` live (HTTP 200, security
  headers, redirects, spoofed `X-Forwarded-Host` ignored, `/sitemap.xml`, `/og-card.png`, and
  public/auth APIs).

## Commands

```sh
git diff --check
npm run lint
npm run lint:prose
npm test
npm run build
```

Tests must never call live order endpoints.

## Cloudflare CLI

Use the `cf` CLI alone for Cloudflare work in this repository (deploys, builds/logs, secrets, D1,
R2, Tunnels, routes); never Wrangler. Discover commands via `cf cli search "<query>"` and
`<command> --help`.
