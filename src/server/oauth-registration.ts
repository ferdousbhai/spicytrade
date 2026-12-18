import { z } from 'zod'

import { AUTH_BASE_PATH } from './auth-constants'
import { readBoundedText } from './bounded-response'

/**
 * Normalizes omitted optional OAuth 2.1 fields for remote and local MCP clients, bounds the
 * dynamic registration request body before it reaches D1, and applies CORS/metadata cleanup to
 * public OAuth 2.1 protocol endpoints.
 *
 * Defaults apply strictly to omitted optional fields, never to invalid provided input:
 * - RFC 7591 defaults an omitted `application_type` to `web`, and better-auth enforces that a web
 *   client may not redirect to a loopback address. Local MCP clients omit `application_type` while
 *   registering loopback/private-use redirects, so `application_type: 'native'` is supplied only
 *   when omitted and every redirect is native (RFC 8252).
 * - RFC 7591 defaults an omitted `grant_types` to `['authorization_code']`, leaving minimal DCR
 *   clients unable to refresh tokens. When `grant_types` is omitted for a `code` client, both
 *   `authorization_code` and `refresh_token` are supplied.
 * - RFC 8707 `resource` is optional in OAuth 2.1, but better-auth emits an opaque access token
 *   instead of an audience-bound JWT whenever `resource` is omitted, and `/mcp` verifies only
 *   JWTs bound to its resource identifier. On an initial unsigned `/oauth2/authorize` request that
 *   omits `resource`, the server's canonical MCP resource is supplied; an explicitly provided
 *   `resource` passes through untouched so invalid targets still fail with `invalid_target`.
 */
export const OAUTH_REGISTRATION_PATH = `${AUTH_BASE_PATH}/oauth2/register`
export const OAUTH_AUTHORIZE_PATH = `${AUTH_BASE_PATH}/oauth2/authorize`

/**
 * Unauthenticated RFC 7591 client metadata budget. A stock MCP registration is a few hundred bytes
 * (a few KiB with an inline JWKS), while better-auth enforces no body size limit on this route and
 * persists the metadata straight into D1 (1 MiB row limit). Bounding the read here stops an
 * unauthenticated caller from inflating memory or D1 rows even inside the per-IP rate limit.
 */
export const MAX_OAUTH_REGISTRATION_BYTES = 16 * 1024

/**
 * Public, non-cookie OAuth 2.1 protocol endpoints that remote connectors and browser inspectors
 * may call cross-origin. Cookie-authenticated routes (`/sign-in/*`, `/get-session`, `/callback/*`,
 * `/oauth2/consent`, `/oauth2/authorize`) are deliberately excluded.
 */
const OAUTH_CORS_PROTOCOL_PATHS = new Set([
  OAUTH_REGISTRATION_PATH,
  `${AUTH_BASE_PATH}/oauth2/token`,
  `${AUTH_BASE_PATH}/oauth2/revoke`,
  `${AUTH_BASE_PATH}/oauth2/introspect`,
  `${AUTH_BASE_PATH}/jwks`,
  `${AUTH_BASE_PATH}/.well-known/oauth-authorization-server`,
  `${AUTH_BASE_PATH}/.well-known/openid-configuration`,
])

const OAUTH_DISCOVERY_PATHS = new Set([
  `${AUTH_BASE_PATH}/.well-known/oauth-authorization-server`,
  `${AUTH_BASE_PATH}/.well-known/openid-configuration`,
])

export function isOAuthCorsProtocolPath(pathname: string): boolean {
  return OAUTH_CORS_PROTOCOL_PATHS.has(pathname)
}

export function isOAuthDiscoveryPath(pathname: string): boolean {
  return OAUTH_DISCOVERY_PATHS.has(pathname)
}

export function oauthPreflightResponse(methods: string, allowHeaders = false): Response {
  const headers = new Headers({
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Max-Age': '86400',
  })
  if (allowHeaders) {
    headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept')
    headers.set('Access-Control-Expose-Headers', 'WWW-Authenticate')
  }
  return new Response(null, { headers, status: 204 })
}

export function withOAuthCors(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set('Access-Control-Allow-Origin', '*')
  headers.set('Access-Control-Expose-Headers', 'WWW-Authenticate')
  return new Response(response.body, { headers, status: response.status, statusText: response.statusText })
}

const DiscoveryDocumentSchema = z.looseObject({
  dpop_signing_alg_values_supported: z.unknown().optional(),
})

/**
 * Finalizes an OAuth discovery response: adds wildcard CORS, preserves HEAD semantics, omits
 * `dpop_signing_alg_values_supported`, and optionally rewrites `resource` for the `/mcp/member`
 * protected-resource alias. `verifyMcpAccessToken` refuses DPoP-bound tokens (`cnf`), so
 * advertising DPoP algorithms in discovery would invite OAuth 2.1 clients to send DPoP proofs
 * that `/mcp` then rejects.
 */
export async function finalizeOAuthDiscoveryResponse(
  response: Response,
  method: string,
  resourceOverride?: string,
): Promise<Response> {
  const headers = new Headers(response.headers)
  headers.set('Access-Control-Allow-Origin', '*')
  if (!response.ok || !(headers.get('content-type') ?? '').includes('application/json')) {
    return new Response(method === 'HEAD' ? null : response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    })
  }
  const text = await response.text()
  let body = text
  try {
    const parsed = DiscoveryDocumentSchema.safeParse(JSON.parse(text))
    if (parsed.success && ('dpop_signing_alg_values_supported' in parsed.data || resourceOverride !== undefined)) {
      const { dpop_signing_alg_values_supported: _unsupported, ...rest } = parsed.data
      body = JSON.stringify(resourceOverride === undefined ? rest : { ...rest, resource: resourceOverride })
    }
  } catch {
    // Keep provider body verbatim if it is not JSON.
  }
  headers.delete('content-length')
  return new Response(method === 'HEAD' ? null : body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  })
}

export class OAuthRegistrationTooLargeError extends Error {
  constructor() {
    super('OAuthRegistration:too-large')
    this.name = 'OAuthRegistrationTooLargeError'
  }
}

/** RFC 8252 §7.3: http on exactly these hosts. The provider enforces the same three. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

function isNativeRedirect(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.protocol === 'http:') return LOOPBACK_HOSTS.has(url.hostname)
  // RFC 8252 §7.1 private-use schemes. Whether one is well-formed is the provider's check.
  return url.protocol !== 'https:'
}

/**
 * Only the optional fields this fills when omitted. Every other field passes through as the client
 * sent it, and a body this does not match is forwarded untouched for the provider's own validation
 * to report.
 */
const RegistrationDefaultsSchema = z.looseObject({
  application_type: z.unknown().optional(),
  grant_types: z.unknown().optional(),
  redirect_uris: z.array(z.string()).min(1).optional(),
  response_types: z.array(z.string()).optional(),
})

function withOAuthRegistrationDefaults(text: string): string | null {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return null
  }
  const parsed = RegistrationDefaultsSchema.safeParse(body)
  if (!parsed.success) return null
  const data = parsed.data
  const needsNativeType = data.application_type === undefined
    && data.redirect_uris !== undefined
    && data.redirect_uris.every(isNativeRedirect)
  const needsRefreshGrant = data.grant_types === undefined
    && (data.response_types === undefined || data.response_types.includes('code'))
  if (!needsNativeType && !needsRefreshGrant) return null
  const updated = { ...data }
  if (needsNativeType) updated.application_type = 'native'
  if (needsRefreshGrant) updated.grant_types = ['authorization_code', 'refresh_token']
  return JSON.stringify(updated)
}

/**
 * The registration request to hand the provider. Anything this does not recognise -- another path,
 * a body that is not a JSON object -- goes through unchanged, so the provider's own validation
 * reports it.
 */
export async function prepareOAuthRegistration(request: Request): Promise<Request> {
  if (request.method !== 'POST' || new URL(request.url).pathname !== OAUTH_REGISTRATION_PATH) return request
  let text: string
  try {
    text = await readBoundedText(request, MAX_OAUTH_REGISTRATION_BYTES, 'OAuthRegistration')
  } catch (error) {
    if (error instanceof Error && error.message === 'OAuthRegistration:response-too-large') {
      throw new OAuthRegistrationTooLargeError()
    }
    throw error
  }
  const defaulted = withOAuthRegistrationDefaults(text)
  const headers = new Headers(request.headers)
  // The body is rebuilt, so its length is recomputed rather than carried over.
  headers.delete('content-length')
  return new Request(request.url, { body: defaulted ?? text, headers, method: 'POST' })
}

/**
 * Supplies the canonical MCP `resource` (RFC 8707) on an initial `/oauth2/authorize` request when
 * the client omitted it, so better-auth mints an audience-bound JWT that `/mcp` accepts rather
 * than an opaque token. Never touches requests carrying a provider `sig` (which would invalidate
 * the HMAC over the query) and never alters an explicitly provided `resource`.
 */
export async function prepareOAuthAuthorize(request: Request, mcpResource: string): Promise<Request> {
  const url = new URL(request.url)
  if (url.pathname !== OAUTH_AUTHORIZE_PATH) return request
  if (request.method === 'GET') {
    if (url.searchParams.has('sig') || url.searchParams.has('resource')) return request
    url.searchParams.set('resource', mcpResource)
    return new Request(url, { headers: request.headers, method: 'GET' })
  }
  if (request.method === 'POST' && (request.headers.get('content-type') ?? '').toLowerCase().includes('application/x-www-form-urlencoded')) {
    const text = await request.text()
    const params = new URLSearchParams(text)
    if (params.has('sig') || params.has('resource')) {
      return new Request(request.url, { body: text, headers: request.headers, method: 'POST' })
    }
    params.set('resource', mcpResource)
    const headers = new Headers(request.headers)
    headers.delete('content-length')
    return new Request(request.url, { body: params.toString(), headers, method: 'POST' })
  }
  return request
}
