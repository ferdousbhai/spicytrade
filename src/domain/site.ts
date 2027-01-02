/** The product's one public address. */
export const SITE_ORIGIN = 'https://spicy.trade'
/** The domain alone, for mail addresses. It is not the brand. */
const SITE_HOST = new URL(SITE_ORIGIN).host
/**
 * The brand is spicytrade, not the domain: the name every surface shows -- page titles, the
 * sign-in consent screen, the guide an agent reads -- comes from here rather than being typed
 * again. The wordmark draws the second part in the pepper red. The PWA manifest is static JSON and
 * names it separately.
 */
export const WORDMARK = ['spicy', 'trade'] as const
export const SITE_NAME = WORDMARK.join('')
/** The one-sentence description the document head and link previews carry. */
export const SITE_DESCRIPTION = 'Public options intelligence and market research with guarded order placement through your own brokerage credentials.'
/** Accessible description for the site-wide share card (`public/og-card.png`). */
export const SITE_OG_IMAGE_ALT = 'spicytrade: catalysts, SEC filings, daily briefs, position alerts, and guarded options execution over MCP.'
/** Where the MCP surface is served, on this origin and no other. */
export const MCP_PATH = '/mcp'
export const MCP_ENDPOINT = `${SITE_ORIGIN}${MCP_PATH}`
/**
 * OAuth-required MCP alias: serves the same signed-in tool surface as `/mcp`, except an
 * unauthenticated request always answers with an HTTP 401 bearer challenge naming its RFC 9728
 * metadata so remote connectors (Gemini, Claude) launch OAuth sign-in immediately instead of
 * staying on the anonymous public tier.
 */
export const MCP_MEMBER_PATH = `${MCP_PATH}/member`
export const MCP_MEMBER_ENDPOINT = `${SITE_ORIGIN}${MCP_MEMBER_PATH}`
/**
 * Direct-broker MCP endpoint: exposes a stateless 1-click OAuth 2.1 + DCR bridge backed by
 * spicytrade's trusted tastytrade OAuth app so remote connectors (Claude, Gemini web/mobile)
 * sign directly into tastytrade with zero D1 token storage. spicytrade verifies only the
 * 15-minute tastytrade JWT access token per request; tastytrade's refresh token lives encrypted
 * inside the connector's OAuth refresh token.
 */
export const MCP_TASTYTRADE_PATH = `${MCP_PATH}/tastytrade`
export const MCP_TASTYTRADE_ENDPOINT = `${SITE_ORIGIN}${MCP_TASTYTRADE_PATH}`
/** Where a member sees and deletes what they saved, and manages what is connected. */
export const CONNECT_URL = `${SITE_ORIGIN}/connect`
/** The guide an agent follows to connect itself, served by `src/routes/connect.guide.ts`. */
export const CONNECT_GUIDE_URL = `${SITE_ORIGIN}/connect/guide`
/** Public Glama MCP connector listing for the remote endpoint. */
export const GLAMA_CONNECTOR_URL = 'https://glama.ai/mcp/connectors/trade.spicy/mcp'
/** The local agent's installer, served from `public/install.sh`. */
export const INSTALL_SCRIPT_URL = `${SITE_ORIGIN}/install.sh`

/** Where readers write: support, privacy requests, and legal notices, all on the site's own domain. */
export const SUPPORT_EMAIL = `support@${SITE_HOST}`
/** The sender of position alerts; replies go to support. */
export const ALERTS_EMAIL = `alerts@${SITE_HOST}`
export const PRIVACY_EMAIL = `privacy@${SITE_HOST}`
export const LEGAL_EMAIL = `legal@${SITE_HOST}`

/**
 * Cloudflare Web Analytics for `spicy.trade`. Embedded manually with the document's per-request
 * nonce (`__root.tsx`) instead of Cloudflare's edge auto-injection, so `'strict-dynamic'` stays
 * closed to un-nonced scripts. The token is public (present in every document's HTML), and manual
 * embeds post measurements to `cloudflareinsights.com/cdn-cgi/rum`.
 */
export const CLOUDFLARE_WEB_ANALYTICS_SCRIPT_URL = 'https://static.cloudflareinsights.com/beacon.min.js'
export const CLOUDFLARE_WEB_ANALYTICS_CONNECT_ORIGIN = 'https://cloudflareinsights.com'
export const CLOUDFLARE_WEB_ANALYTICS_BEACON = JSON.stringify({ token: 'a9302b6b0d4e4d1fb99cb7c01762dcfd' })

/** The element the server fills with a plain snapshot reading on `/watch` (`server/watch-summary.ts`). */
export const WATCH_SUMMARY_ID = 'watch-summary'

/** The living DD hub: active theses, trigger radar, and track record. */
export const DD_PATH = '/dd'
/** Free vs Pro plans and Stripe Checkout / Billing Portal entry point. */
export const PRICING_PATH = '/pricing'
export const PRICING_URL = `${SITE_ORIGIN}${PRICING_PATH}`
/** The archive of published daily briefs, one server-rendered page per market date under it. */
export const BRIEF_ARCHIVE_PATH = '/briefs'
/** Atom 1.0 feed for published daily briefs. */
export const BRIEF_FEED_PATH = `${BRIEF_ARCHIVE_PATH}/feed.xml`

/** One durable thesis's permanent server-rendered dossier address (`/dd/<slug>`). */
export function thesisPagePath(slug: string): string {
  return `${DD_PATH}/${encodeURIComponent(slug)}`
}

/** One published brief's own address, keyed by its market date (`YYYY-MM-DD`). */
export function briefPagePath(marketDate: string): string {
  return `${BRIEF_ARCHIVE_PATH}/${marketDate}`
}

/**
 * One symbol's server-rendered page. A share class is written after a slash (`BRK/B`), which a
 * single path segment cannot carry bare, so it travels percent-encoded.
 */
export function symbolPagePath(symbol: string): string {
  return `/options/${encodeURIComponent(symbol)}`
}

/** A page's document title: what the page is, then whose it is. */
export function pageTitle(page: string): string {
  return `${page} | ${SITE_NAME}`
}

const MAX_META_DESCRIPTION_LENGTH = 200

function normalizeDescription(value: string): string {
  const collapsed = value.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= MAX_META_DESCRIPTION_LENGTH) return collapsed
  const sliced = collapsed.slice(0, MAX_META_DESCRIPTION_LENGTH - 1)
  const boundary = sliced.lastIndexOf(' ')
  return `${(boundary > 120 ? sliced.slice(0, boundary) : sliced).replace(/[,:;.\s]+$/, '')}…`
}

/**
 * Shared head metadata for a public page: title, normalized description, Open Graph and
 * explicit Twitter preview tags (overriding root defaults), and its canonical address.
 */
export function publicPageHead(page: { description: string; path: string; title: string }) {
  const title = pageTitle(page.title)
  const description = normalizeDescription(page.description)
  const address = `${SITE_ORIGIN}${page.path}`
  return {
    links: [{ href: address, rel: 'canonical' as const }],
    meta: [
      { title },
      { content: description, name: 'description' },
      { content: title, property: 'og:title' },
      { content: description, property: 'og:description' },
      { content: address, property: 'og:url' },
      { content: title, name: 'twitter:title' },
      { content: description, name: 'twitter:description' },
    ],
  }
}

/**
 * The application shell's views, named once: each view's own `head` titles it in the browser,
 * and the shell's `head` emits the same canonical, Open Graph, and Twitter metadata on the
 * server (`routes/_app.tsx` says why the view's own cannot).
 */
const APP_VIEWS = {
  '/connect': {
    description: 'Connect your AI agent to spicytrade over MCP for research, Pro position alerts for any broker, and guarded order execution.',
    title: 'Connect',
  },
  '/dd': {
    description: 'Fundamental options DD and live thesis monitoring: active options plays tracked over time, trigger-radar setups on watch, and closed track record.',
    title: 'DD',
  },
  '/pricing': {
    description: 'Free: public Watch/DD, 4-tool research MCP, and 1 local read-only brokerage account. Pro ($10/mo or $99/yr, 30-day free trial): hosted tastytrade MCP, guarded orders, position alerts, and multi-broker access.',
    title: 'Pricing',
  },
  '/watch': {
    description: SITE_DESCRIPTION,
    title: 'Watch',
  },
} as const
export type AppViewPath = keyof typeof APP_VIEWS

export function isAppViewPath(path: string): path is AppViewPath {
  return Object.hasOwn(APP_VIEWS, path)
}

export function appViewHead(path: AppViewPath) {
  const view = APP_VIEWS[path]
  return publicPageHead({ description: view.description, path, title: view.title })
}
