import { MCP_MEMBER_PATH, MCP_PATH, MCP_TASTYTRADE_PATH } from '../domain/site'
import { ConfigurationError } from './secrets'

/*
 * Zero-dependency auth constants and cookie gate shared by the Worker entry, HTTP guards, and
 * lightweight routes so anonymous requests never evaluate better-auth or its database adapter.
 */

export const OWNER_EMAIL = 'ferdousbd@gmail.com'

/**
 * Where the provider sends a browser mid-authorization. These must be real routes: they were
 * first pointed at `/connect`, which is a tab inside the application rather than a route, so the
 * browser reached a 404 holding a live authorization request and the flow ended there. A test
 * checks each one against the route files, because nothing else connects the two.
 */
export const MCP_LOGIN_PAGE = '/authorize'
export const MCP_CONSENT_PAGE = '/authorize/consent'

/**
 * How long an authorization request stays answerable: the provider signs the consent page's query
 * and the authorization code with this lifetime. It is better-auth's own default, named here
 * because the sweep of abandoned client registrations (`oauth-client-sweep.ts`) must never drop a
 * client whose first authorization could still be in flight.
 */
export const AUTHORIZATION_REQUEST_LIFETIME_SECONDS = 600

/**
 * The name better-auth gives its session cookie, prefix and `__Secure-` aside. Only its
 * presence is read here, never its value.
 */
const SESSION_COOKIE_NAME = 'session_token'

export function hasSessionCookie(request: Request): boolean {
  return Boolean(request.headers.get('cookie')?.includes(SESSION_COOKIE_NAME))
}

export function isOwnerEmail(email: string): boolean {
  return email.toLowerCase() === OWNER_EMAIL
}

export type AuthenticatedIdentity = { email: string; id: string; image?: string; name: string }

/**
 * Google's profile image URL, as better-auth stores it verbatim from the provider. It is
 * untrusted provider data (never coerced or repaired), so anything that does not parse as an
 * https URL is dropped rather than passed through malformed.
 */
export function parseTrustedProfileImage(image: string | null | undefined): string | undefined {
  if (!image) return undefined
  try {
    return new URL(image).protocol === 'https:' ? image : undefined
  } catch {
    return undefined
  }
}

export function requireProductionOrigin(value: string | undefined): string {
  if (!value) throw new ConfigurationError('AuthBaseUrlMissing')
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash) {
    throw new ConfigurationError('AuthBaseUrlInvalid')
  }
  return url.origin
}

/**
 * The MCP endpoint as an OAuth protected-resource identifier (RFC 8707).
 *
 * Every issued token is audience-bound to this exact string, and verification checks it, so the
 * two must be derived from one definition or a token minted for spicytrade would be accepted for
 * something else that trusts the same issuer (or nothing would authenticate).
 */
export function mcpResourceIdentifier(baseURL: string): string {
  return `${baseURL}${MCP_PATH}`
}

/**
 * The OAuth-required MCP alias's protected-resource identifier (RFC 8707 / RFC 9728), published at
 * `/.well-known/oauth-protected-resource/mcp/member` and accepted alongside `mcpResourceIdentifier`
 * on the MCP surface.
 */
export function mcpMemberResourceIdentifier(baseURL: string): string {
  return `${baseURL}${MCP_MEMBER_PATH}`
}

/**
 * The direct-tastytrade MCP endpoint's protected-resource identifier (RFC 9728), published at
 * `/.well-known/oauth-protected-resource/mcp/tastytrade`.
 */
export function mcpTastytradeResourceIdentifier(baseURL: string): string {
  return `${baseURL}${MCP_TASTYTRADE_PATH}`
}

/**
 * Issuer path for `/mcp/tastytrade`'s stateless 1-click OAuth 2.1 + DCR + PKCE S256 bridge,
 * backed by spicytrade's trusted tastytrade OAuth app (`Spice by SummonGhost`). Derived here so
 * discovery, request rate-limiting, and routing share one definition without pulling the bridge
 * module into cold-start public requests.
 */
export const TASTYTRADE_OAUTH_ISSUER_PATH = '/oauth/tastytrade'
export const TASTYTRADE_OAUTH_REGISTER_PATH = `${TASTYTRADE_OAUTH_ISSUER_PATH}/register`
export const TASTYTRADE_OAUTH_AUTHORIZE_PATH = `${TASTYTRADE_OAUTH_ISSUER_PATH}/authorize`
export const TASTYTRADE_OAUTH_TOKEN_PATH = `${TASTYTRADE_OAUTH_ISSUER_PATH}/token`
export const TASTYTRADE_OAUTH_REVOKE_PATH = `${TASTYTRADE_OAUTH_ISSUER_PATH}/revoke`

export function tastytradeOAuthDiscoveryIssuer(baseURL: string): string {
  return `${baseURL}${TASTYTRADE_OAUTH_ISSUER_PATH}`
}

/**
 * better-auth's mount prefix and issuer path component. RFC 8414 §3 path-inserted discovery
 * (`/.well-known/oauth-authorization-server/api/auth`) and token issuer verification both derive
 * from this single constant so they cannot drift apart.
 */
export const AUTH_BASE_PATH = '/api/auth'

/**
 * The issuer every access token carries, which is better-auth's base path rather than the site
 * origin. Verification compares against this exact string, so it is derived here once instead of
 * being rebuilt at the point of use.
 */
export function authIssuerFor(baseURL: string): string {
  return `${baseURL}${AUTH_BASE_PATH}`
}
