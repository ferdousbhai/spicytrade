import { readBoundedText } from './bounded-response'

/*
 * Yahoo's quote-summary endpoint answers only a request carrying its visitor cookies and a matching
 * "crumb" token. Opening a session collects both, accepting the cookie-consent page Yahoo puts in
 * front of European visitors, and so in front of a Worker running in a European data center.
 */

// Yahoo is best-effort secondary context behind MCP tools and the research panels, so a slow or
// unusually large body must not hold a tool call open or buffer an unbounded body into the isolate.
// These are network-boundary budgets, not data policy. The time budget covers one whole read: the
// session, its consent hops, and the answer.
export const MAX_YAHOO_RESPONSE_BYTES = 2_000_000
const YAHOO_READ_TIMEOUT_MS = 12_000
/** The Fetch standard's own redirect limit, which following each hop by hand would otherwise lose. */
const MAX_SESSION_HOPS = 20

const QUOTE_PAGE = 'https://finance.yahoo.com/quote/AAPL'
const CRUMB_URL = 'https://query2.finance.yahoo.com/v1/test/getcrumb'

/** Yahoo answers 429 to a full browser user agent sent by anything but a browser, and accepts this. */
const USER_AGENT = 'Mozilla/5.0 (compatible; market-data/1.0)'

type YahooRequest = {
  accept?: string
  cookies?: CookieJar
  form?: URLSearchParams
}

export type YahooFetch = (url: URL, request?: YahooRequest) => Promise<Response>

export type YahooSession = { cookies: CookieJar; crumb: string }

/**
 * The requests of one read, sharing its time budget. Redirects are returned rather than followed,
 * because each hop can set cookies of its own, and no hop may leave Yahoo.
 */
export function startYahooRead(fetcher: typeof fetch = fetch): YahooFetch {
  const signal = AbortSignal.timeout(YAHOO_READ_TIMEOUT_MS)
  return async (url, { accept, cookies, form } = {}) => {
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.yahoo.com')) {
      throw new Error('YahooFinance:unexpected-host')
    }
    const headers = new Headers({ 'User-Agent': USER_AGENT })
    if (accept) headers.set('Accept', accept)
    const cookie = cookies?.header(url)
    if (cookie) headers.set('Cookie', cookie)
    const response = await fetcher(url, {
      body: form,
      headers,
      method: form ? 'POST' : 'GET',
      redirect: 'manual',
      signal,
    })
    cookies?.store(response, url)
    return response
  }
}

type Cookie = { domain: string; name: string; value: string }

function withinDomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`)
}

/** As much of a cookie jar as one visitor session needs: domain matching and deletion. */
class CookieJar {
  readonly #cookies = new Map<string, Cookie>()

  store(response: Response, url: URL): void {
    for (const line of response.headers.getSetCookie()) {
      const [pair = '', ...rest] = line.split(';')
      const separator = pair.indexOf('=')
      if (separator < 1) continue
      const attributes = new Map(rest.map((attribute): [string, string] => {
        const [name = '', ...value] = attribute.split('=')
        return [name.trim().toLowerCase(), value.join('=').trim()]
      }))
      const domain = (attributes.get('domain') || url.hostname).replace(/^\./, '').toLowerCase()
      if (!withinDomain(url.hostname, domain)) continue

      const name = pair.slice(0, separator).trim()
      const key = `${domain} ${name}`
      const maxAge = attributes.get('max-age')
      const expired = maxAge === undefined
        ? Date.parse(attributes.get('expires') ?? '') <= Date.now()
        : Number(maxAge) <= 0
      if (expired) this.#cookies.delete(key)
      else this.#cookies.set(key, { domain, name, value: pair.slice(separator + 1).trim() })
    }
  }

  header(url: URL): string {
    return [...this.#cookies.values()]
      .filter(({ domain }) => withinDomain(url.hostname, domain))
      .map(({ name, value }) => `${name}=${value}`)
      .join('; ')
  }
}

export async function openYahooSession(request: YahooFetch): Promise<YahooSession> {
  const cookies = await visitQuotePage(request)
  const response = await request(new URL(CRUMB_URL), { cookies })
  const crumb = (await readBoundedText(response, MAX_YAHOO_RESPONSE_BYTES, 'YahooFinance')).trim()
  if (!response.ok) throw new Error(`YahooFinance:crumb-http-${response.status}`)
  if (!crumb) throw new Error('YahooFinance:no-crumb')
  return { cookies, crumb }
}

function isConsentHost({ hostname }: URL): boolean {
  return hostname === 'guce.yahoo.com' || hostname === 'consent.yahoo.com'
}

/** Loads a quote page for its cookies, following redirects only into and out of cookie consent. */
async function visitQuotePage(request: YahooFetch): Promise<CookieJar> {
  const cookies = new CookieJar()
  let url = new URL(QUOTE_PAGE)
  let form: URLSearchParams | undefined
  for (let hop = 0; hop < MAX_SESSION_HOPS; hop++) {
    // Yahoo sets no cookies unless the request looks like a page load.
    const response = await request(url, { accept: 'text/html,application/xhtml+xml', cookies, form })
    const location = response.headers.get('location')
    if (!location && isConsentHost(url) && !form) {
      form = consentForm(await readBoundedText(response, MAX_YAHOO_RESPONSE_BYTES, 'YahooFinance'))
      continue
    }
    // Only the cookies matter from here, so no page body is read.
    await response.body?.cancel()
    if (!location) return cookies
    const next = new URL(location, url)
    if (!isConsentHost(url) && !isConsentHost(next)) return cookies
    url = next
    form = undefined
  }
  throw new Error('YahooFinance:too-many-redirects')
}

/** The consent page's own hidden fields plus agreement, which its two buttons each send. */
function consentForm(html: string): URLSearchParams {
  const form = new URLSearchParams()
  for (const [, name = '', value = ''] of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    form.append(name, decodeHtmlEntities(value))
  }
  form.append('agree', 'agree')
  form.append('agree', 'agree')
  return form
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replaceAll('&amp;', '&')
}
