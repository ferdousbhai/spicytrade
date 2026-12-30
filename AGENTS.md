# spicytrade

Options application on Cloudflare with a public market surface, member favorites, and an MCP
tool surface each member drives from their own agent. Agent loops and brokerage credentials
live on the member's machine, never here.

This file states cross-cutting rules that no single file can enforce. Leave file indexes,
counts, dates, and history to the code and its adjacent comments, where they do not drift.
Read the relevant code before changing behavior.

## Layout

`src/domain/` pure schemas and logic · `src/server/` Cloudflare and provider code ·
`src/routes/api.*` thin HTTP adapters · `src/data/` reactive browser persistence ·
`src/components/` product surfaces · `migrations/` D1 schema · `ops/` the local `spicytrade`
CLI (`ops/spicytrade/`, bundled by `tools/build-agent.mjs` and installed by `public/install.sh`),
temporary bootstrap Workers reaching production bindings, and edge rulesets · `tools/` build
scripts and custom lint rules.

## Boundaries

- Public, authenticated member, and owner are three separate audiences, not three rungs. Account
  identity, account-derived data, provider watchlist provenance, brokerage state, tokens, and
  mutations are never public. No public surface carries a tastytrade quote, volatility figure, or
  a price level derived from one: tastytrade licenses its data to the customer who asks for it.
  A member's quotes are read on that member's login, relayed only to that member, and stay in
  memory, never stored.
- Access uses two independent gates. Public research reads need no account. Signing in
  adds that member's favorites, agent tokens, and research writes. A broker credential *presented
  on the request* (never a membership level) unlocks live quotes, volatility, chains, Greeks,
  account reads, and placement, and only for the customer that credential resolves to: tastytrade
  licenses its data to that customer alone, so no tool serves it from the Worker's login. Owner
  access adds watchlist provenance and watchlist removal, and owner-only tools are absent from a
  member's `tools/list` rather than present and refused.
- No member's long-lived broker credential is ever stored here, for any broker; an adapter that
  cannot work without one does not get added. It stays in the member's OS keyring, and the local
  `spicytrade` CLI exchanges it for a short-lived access token (cached in the keyring until near
  expiry) and attaches only that token per request, so no credential sits in agent configs or
  environment variables the agent's shell could read. The one other place a login may live is the
  member's own browser: Connect tastytrade on the site requests the `read` scope alone and keeps
  the refresh token AEAD-encrypted in an HttpOnly cookie bound to the user id
  (`src/server/tastytrade-web-connection.ts`); it serves quotes to that browser and must never
  reach an account or order path. The Worker keeps its own broker credential for instrument
  names and the trading session, behind an exact GET allowlist; a quote, metrics, chain,
  quote-token, or account path either carries a caller credential or throws, and must never fall
  back.
- Every account read and cancellation goes through a `BrokerAdapter`, selected from the presented
  credential against a registry that fails closed on an unknown id. Provider JSON, REST paths, and
  field names never cross that boundary; readers above it speak only the domain broker types.
  Adding a brokerage for reads is an adapter file plus its id.
- Trading is one guarded server-side step that outranks any model's advice: exact contract
  resolution from the live chain, the portfolio guard (defined risk only: a debit open or a close
  of a verified position, never naked short exposure), the market guard, and a clean broker
  dry-run. Every tool declares MCP annotations, and an undeclared tool throws rather than
  reaching the wire; annotations are hints the spec tells clients to distrust, so the guards, not
  any prompt, bound the damage. Never automatically retry an ambiguous broker mutation. An
  ambiguous submission or replacement quarantines the account until it is reconciled against order
  history; an ambiguous cancel only reduces exposure, so it is reported as ambiguous and every
  later placement still runs every guard.
- Provider, model, and social content are untrusted. Deterministic schemas bind symbols, dates,
  provenance, URLs, and actions; model output never authorizes a trade or establishes a trusted
  citation. A research catalyst is always estimated, comes only from a page this Worker read in
  that run, and is refused unless its date appears in the retained text. Private discovery sources
  may never appear in public sources or reader links. Only a producer's own rows reach a reader
  under its citation; never merge fields across producers.
- Reader attention buys catalyst searches: coverage follows attention rather than a sweep, every
  run writes a receipt so a repeat costs nothing, and an unsearched symbol stays distinguishable
  from one whose search found nothing.
- The internal watchlist is authoritative and grows on its own as readers search. Weaker
  provenance is overwritten by stronger, never the reverse, and is the first thing a prune drops.
  Its size is independent of provider request size: downstream reads page it into whatever their
  provider or feed admits. Only the source-neutral, alphabetized union is stored for public reads;
  no public field or ordering may reveal priority or provenance.
- D1 source tables preserve provider and contract boundaries: market-data tables hold one provider
  and one data contract each, and multi-producer tables (`catalysts`) isolate producers by
  `source_provider` and provider-prefixed row ids. Views may compose them for display while
  keeping provider labels and per-source observation times. Derived recommendations and
  projections are never authoritative source storage.
- Agent loops do not run on Cloudflare; the Worker serves a stateless MCP surface. A caller
  presenting nothing gets only the public tier; every signed-in member caller is a member row,
  reached by a minted token whose digest alone is stored or an OAuth access token whose verified
  subject names the member. A remote connector on `/mcp/tastytrade` instead authenticates via
  spicytrade's stateless 1-click OAuth 2.1 + DCR + PKCE S256 bridge (`/oauth/tastytrade/*`, backed
  by spicytrade's trusted tastytrade app, with zero D1 storage and the tastytrade refresh token
  AEAD-encrypted inside the connector's refresh token) and presents only a 15-minute tastytrade
  `at+jwt` verified against tastytrade's JWKS (no member row, no shared research writes, and order
  tools gated by the token's `trade` scope). There is no shared secret
  and no other way in, so a missing store means no access rather than a bypass. The doctrine
  published as MCP `instructions` and prompts is injected into someone else's agent, so it is
  assembled only from this repository's constants (never from D1 rows, provider payloads, model
  output, or a fetched page) and advises rather than commands. Member research writes
  (`record_catalysts`, `record_evidence`) bind model output to pages this Worker re-reads itself.
- A watched position (`src/server/watched-positions.ts`) is the one account-like thing a member may
  store: the contract, entry price, optional EOD close/move thresholds, and their own words, never a
  quantity, account, or balance. The monitor (`src/server/position-monitor.ts`) reads public facts
  and Yahoo Finance EOD closes only, never a tastytrade quote, and states them beside the member's
  reason without advising. Watching is Pro; reading and deleting on the site is open to every
  member, so a lapsed plan never traps what they saved.
- The daily brief has one writer: the private spicy-workflow Workflow, over a service binding into
  `BriefPublisher`, never over HTTP and never through a tool. What arrives is untrusted model
  output; this Worker parses it against its own schema and bounds, assigns the id and instant, and
  stores nothing partial.
- Secrets and account numbers stay server-side, missing bindings fail closed, and provider bodies
  or credentials must not enter logs. A log line carries an event name and an error name, never a
  token, digest, account number, or user id. A refusal names the check that refused it in this
  repository's own vocabulary, never a value from the frame or payload.

## Working rules

- An interactive agent reaches spicytrade by running `spicytrade call` in its own shell, which
  attaches the tokens from the keyring, so no agent configuration holds a credential. An
  unattended research run instead connects directly with its own token and *no* broker header,
  so every account tool and live quote refuses structurally rather than by allowlist. Keep that asymmetry: it is
  what makes an unattended run unable to trade.
- An agent that arrives at the site rather than at `/mcp` reads `/llms.txt` and `/llms-full.txt`,
  server routes assembled from `src/domain/site.ts` and the MCP guide in `src/server/doctrine.ts`
  under the same trust rule as that doctrine; change those sources, not a copy. An agent driving
  the browser gets WebMCP tools (`src/components/webmcp-tools.ts`), registered by the app shell
  over the screens' own state and handlers and acting as the reader. They expose no account or
  order action: placement stays on the MCP server, behind its guards.
- Do not introduce magic numbers or duplicate limits. Every bound must come from an explicit
  product or risk policy, a documented platform or provider constraint, or a named resource
  budget; define it at the authoritative boundary, derive downstream values from it, and record
  why it exists. Remove a cap when no such reason exists.
- Do not silently coerce, synthesize, truncate, repair, fall back, or substitute data in a way
  that turns missing, malformed, stale, incomplete, or ambiguous state into apparent success.
  Defaults apply only to omitted optional input, never to invalid provided input. Fail visibly
  at the trust boundary unless the product contract defines best-effort degradation; then make
  the degraded state observable and test the failure path.
- Record a non-obvious privacy, trust, persistence, concurrency, or execution decision in an
  adjacent comment when it changes; do not write parallel prose documentation.
- Preserve unrelated dirty-worktree changes. Use `rg` for discovery.
- Production auto-deploys from `main` through Cloudflare Workers Builds; do not add a deploy
  workflow. Migrations are applied by the last step of `npm run build`, guarded so only a
  production CI build touches the live database (a fallback because the deploy command is not ours
  to define). A migration that drops or renames a table the live deployment still reads goes in
  its own later push, after the code that stopped reading it is deployed.

## Audit, UI & Ship Rules

- **Scales & comparisons**: never mix incomparable units or time windows on one chart, table, or ranking; anchor P/L and signed visuals on true zero (diverging +/- curves or bars, never arbitrary bar floors), round before attaching signs/tones so zero never prints as `+0%` or `−0%`, and place minus signs before currency symbols (`−$5`, never `$-5`).
- **Subtractive UI & clean copy**: cut redundant sections, step strips, controls, and restating subtitles; never repeat a CTA, link, or logo already visible on the same screen; merge overlapping views; keep `npm run lint:prose` at zero warnings.
- **Security & SEO**: never trust raw `X-Forwarded-Host`/`Proto` on cached or canonical responses; ship `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, `HSTS`, and nonce `CSP` (`frame-ancestors 'none'`); keep `no-store` on authenticated/private APIs, protect static/OG `Cache-Control`, mark transient auth/approval pages `noindex`, and maintain explicit per-page `canonical`/OG/Twitter tags plus a complete `/sitemap.xml`.
- **Verify locally**: pass `git diff --check`, `npm run lint`, `npm run lint:prose`, `npm test`, `npm run build` (includes `tsc --noEmit`), and headless desktop (`1440x900`) + mobile (`390x844`) visual checks with an isolated `agent-browser --session spicytrade` and `trap` cleanup.
- **Ship means live**: push `main`, verify Cloudflare Workers Builds (or run `npm run deploy` via `cf` CLI if no auto-build triggers), and verify `https://spicy.trade` live (HTTP 200, security headers, redirects, spoofed `X-Forwarded-Host` ignored, `/sitemap.xml`, `/og-card.png`, and public/auth APIs).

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

Use the `cf` CLI alone for Cloudflare work in this repository: deploys, builds and
their logs, secrets, D1, R2, Tunnels and network routes. No Wrangler, as a command,
a config file or a dependency. Find commands with
`cf cli search "<what you want to do>"`, then check `<command> --help`.
