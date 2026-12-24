import { mcp } from '@better-auth/mcp'
import { betterAuth } from 'better-auth'
import { jwt } from 'better-auth/plugins/jwt'

import {
  AUTH_BASE_PATH,
  AUTHORIZATION_REQUEST_LIFETIME_SECONDS,
  authIssuerFor,
  hasSessionCookie,
  isOwnerEmail,
  MCP_CONSENT_PAGE,
  MCP_LOGIN_PAGE,
  mcpMemberResourceIdentifier,
  mcpResourceIdentifier,
  mcpTastytradeResourceIdentifier,
  OWNER_EMAIL,
  parseTrustedProfileImage,
  requireProductionOrigin,
  TASTYTRADE_OAUTH_ISSUER_PATH,
  tastytradeOAuthDiscoveryIssuer,
  type AuthenticatedIdentity,
} from './auth-constants'
import { type AppEnv } from './env'
import { finalizeOAuthDiscoveryResponse, oauthPreflightResponse } from './oauth-registration'
import { ConfigurationError, readBoundSecret, readStoredSecret } from './secrets'
import {
  tastytradeAuthorizationServerMetadata,
  tastytradeProtectedResourceMetadata,
} from './tastytrade-oauth-verify'
import { MCP_MEMBER_PATH, MCP_PATH, MCP_TASTYTRADE_PATH, SITE_NAME } from '../domain/site'
import { errorName, toError } from '../domain/failure'

export {
  AUTHORIZATION_REQUEST_LIFETIME_SECONDS,
  authIssuerFor,
  isOwnerEmail,
  MCP_CONSENT_PAGE,
  MCP_LOGIN_PAGE,
  mcpMemberResourceIdentifier,
  mcpResourceIdentifier,
  mcpTastytradeResourceIdentifier,
  OWNER_EMAIL,
  parseTrustedProfileImage,
  requireProductionOrigin,
  TASTYTRADE_OAUTH_ISSUER_PATH,
  tastytradeOAuthDiscoveryIssuer,
  type AuthenticatedIdentity,
}

export function configureAuth(
  database: D1Database,
  baseURL: string,
  secret: string,
  googleClientId: string,
  googleClientSecret: string,
) {
  const mcpResource = mcpResourceIdentifier(baseURL)
  const mcpMemberResource = mcpMemberResourceIdentifier(baseURL)
  return betterAuth({
    appName: SITE_NAME,
    baseURL,
    database,
    secret,
    trustedOrigins: [baseURL],
    socialProviders: {
      google: {
        clientId: googleClientId,
        clientSecret: googleClientSecret,
        prompt: 'select_account',
      },
    },
    account: {
      encryptOAuthTokens: true,
    },
    plugins: [
      // Access tokens are signed JWTs, so the provider needs somewhere to keep signing keys and a
      // JWKS to publish. Private keys live in `jwks` and no read path may return one.
      jwt(),
      /*
       * The authorization server that lets an MCP client connect without anyone copying a token.
       *
       * spicytrade issues its own tokens rather than pointing clients at Google, because Google offers
       * neither dynamic client registration nor the loopback redirect URIs an MCP client registers
       * for itself. Google stays the identity; this only decides who mints the token in front of it.
       *
       * Registration is open by necessity -- that is how a client bootstraps -- so consent is what
       * stands between a registered client and an account. Every newly registered client is
       * consented to explicitly; nothing here is trusted by default.
       */
      mcp({
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultResources: [mcpResource, mcpMemberResource],
        codeExpiresIn: AUTHORIZATION_REQUEST_LIFETIME_SECONDS,
        consentPage: MCP_CONSENT_PAGE,
        loginPage: MCP_LOGIN_PAGE,
        // Audience-binds every issued token to this endpoint or its OAuth-required `/mcp/member`
        // alias (RFC 8707), so a token minted for spicytrade cannot be replayed elsewhere.
        resource: mcpResource,
        resources: [mcpResource, mcpMemberResource],
      }),
    ],
  })
}

/**
 * better-auth's own floor for BETTER_AUTH_SECRET: below 32 characters it warns that the secret is
 * too short "for adequate security" (`context/create-context.mjs`) and then carries on. A warning
 * nobody reads is not a floor, so this refuses to build the runtime instead.
 */
const MIN_AUTH_SECRET_LENGTH = 32

type AuthRuntime = {
  auth: ReturnType<typeof configureAuth>
  authIssuer: string
  /** The store the auth server reads, and so the one its tokens' subjects are users in. */
  database: D1Database
  mcpMemberResource: string
  mcpResource: string
}

let cachedRuntime: Promise<AuthRuntime> | undefined

async function createAuthRuntime(env: AppEnv): Promise<AuthRuntime> {
  if (!env.DB) throw new ConfigurationError('AuthDatabaseMissing')
  const secret = readBoundSecret(env.BETTER_AUTH_SECRET, 'BETTER_AUTH_SECRET')
  const googleClientId = readBoundSecret(env.GOOGLE_CLIENT_ID, 'GOOGLE_CLIENT_ID')
  const googleClientSecret = await readStoredSecret(env.GOOGLE_CLIENT_SECRET, 'GOOGLE_CLIENT_SECRET')
  if (secret.length < MIN_AUTH_SECRET_LENGTH) throw new ConfigurationError('AuthSecretTooShort')
  const baseURL = requireProductionOrigin(env.AUTH_BASE_URL)

  const auth = configureAuth(env.DB, baseURL, secret, googleClientId, googleClientSecret)

  return {
    auth,
    authIssuer: authIssuerFor(baseURL),
    database: env.DB,
    mcpMemberResource: mcpMemberResourceIdentifier(baseURL),
    mcpResource: mcpResourceIdentifier(baseURL),
  }
}

/** A failed build must not stay cached, so the next request retries from scratch. */
async function buildAuthRuntime(env: AppEnv): Promise<AuthRuntime> {
  try {
    return await createAuthRuntime(env)
  } catch (error) {
    cachedRuntime = undefined
    throw error
  }
}

export function getAuthRuntime(env: AppEnv): Promise<AuthRuntime> {
  cachedRuntime ??= buildAuthRuntime(env)
  return cachedRuntime
}

export async function getAuthenticatedIdentity(
  request: Request,
  env: AppEnv,
): Promise<AuthenticatedIdentity | null> {
  if (!hasSessionCookie(request)) return null
  const runtime = await getAuthRuntime(env)
  const session = await runtime.auth.api.getSession({ headers: request.headers })
  if (!session) return null
  return {
    email: session.user.email,
    id: session.user.id,
    image: parseTrustedProfileImage(session.user.image),
    name: session.user.name,
  }
}

/**
 * The OAuth discovery documents an MCP client fetches before it can authenticate.
 *
 * RFC 9728 defines protected-resource metadata at the origin (with or without the resource path
 * suffix). RFC 8414 §3 defines authorization-server metadata for an issuer with a path component
 * (`https://spicy.trade/api/auth`) by inserting `/.well-known/oauth-authorization-server` between
 * the origin and the issuer path (`/.well-known/oauth-authorization-server/api/auth`), and some
 * clients also try the root path or the `openid-configuration` equivalents. Every exact path is
 * mapped here rather than guessed so none of them return 404 or expose an unintended auth mount.
 */
const ROOT_DISCOVERY_PATHS = new Set([
  '/.well-known/oauth-protected-resource',
  `/.well-known/oauth-protected-resource${MCP_PATH}`,
])
const MEMBER_PROTECTED_RESOURCE_PATH = `/.well-known/oauth-protected-resource${MCP_MEMBER_PATH}`
const TASTYTRADE_PROTECTED_RESOURCE_PATH = `/.well-known/oauth-protected-resource${MCP_TASTYTRADE_PATH}`
const TASTYTRADE_ISSUER_DISCOVERY_PATHS = new Set([
  `/.well-known/oauth-authorization-server${TASTYTRADE_OAUTH_ISSUER_PATH}`,
  `/.well-known/openid-configuration${TASTYTRADE_OAUTH_ISSUER_PATH}`,
  `${TASTYTRADE_OAUTH_ISSUER_PATH}/.well-known/oauth-authorization-server`,
  `${TASTYTRADE_OAUTH_ISSUER_PATH}/.well-known/openid-configuration`,
])

const ISSUER_DISCOVERY_TARGETS = new Map<string, string>([
  ['/.well-known/oauth-authorization-server', `${AUTH_BASE_PATH}/.well-known/oauth-authorization-server`],
  [`/.well-known/oauth-authorization-server${AUTH_BASE_PATH}`, `${AUTH_BASE_PATH}/.well-known/oauth-authorization-server`],
  ['/.well-known/openid-configuration', `${AUTH_BASE_PATH}/.well-known/openid-configuration`],
  [`/.well-known/openid-configuration${AUTH_BASE_PATH}`, `${AUTH_BASE_PATH}/.well-known/openid-configuration`],
])

export async function handleWellKnownDiscovery(
  request: Request,
  env: AppEnv,
): Promise<Response | undefined> {
  const url = new URL(request.url)
  const rootServed = ROOT_DISCOVERY_PATHS.has(url.pathname)
  const memberResourceServed = url.pathname === MEMBER_PROTECTED_RESOURCE_PATH
  const tastytradeResourceServed = url.pathname === TASTYTRADE_PROTECTED_RESOURCE_PATH
  const tastytradeIssuerServed = TASTYTRADE_ISSUER_DISCOVERY_PATHS.has(url.pathname)
  const issuerTarget = ISSUER_DISCOVERY_TARGETS.get(url.pathname)
  if (!rootServed && !memberResourceServed && !tastytradeResourceServed && !tastytradeIssuerServed && !issuerTarget) return undefined
  if (request.method === 'OPTIONS') return oauthPreflightResponse('GET, HEAD, OPTIONS')
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      headers: { Allow: 'GET, HEAD, OPTIONS', 'Cache-Control': 'no-store' },
      status: 405,
    })
  }
  try {
    if (tastytradeResourceServed || tastytradeIssuerServed) {
      const baseURL = requireProductionOrigin(env.AUTH_BASE_URL)
      const discoveryIssuer = tastytradeOAuthDiscoveryIssuer(baseURL)
      const metadata = tastytradeResourceServed
        ? tastytradeProtectedResourceMetadata(mcpTastytradeResourceIdentifier(baseURL), discoveryIssuer)
        : tastytradeAuthorizationServerMetadata(discoveryIssuer)
      return new Response(request.method === 'HEAD' ? null : JSON.stringify(metadata), {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store',
          'Content-Type': 'application/json; charset=utf-8',
        },
        status: 200,
      })
    }
    const { auth, mcpMemberResource } = await getAuthRuntime(env)
    const forwarded = rootServed
      ? url
      : memberResourceServed
        ? new URL(`/.well-known/oauth-protected-resource${MCP_PATH}${url.search}`, url.origin)
        : new URL(`${issuerTarget}${url.search}`, url.origin)
    const response = await auth.handler(new Request(forwarded, { headers: request.headers, method: 'GET' }))
    return await finalizeOAuthDiscoveryResponse(
      response,
      request.method,
      memberResourceServed ? mcpMemberResource : undefined,
    )
  } catch (error) {
    console.error('AuthDiscoveryUnavailable', errorName(toError(error)))
    return Response.json({ error: 'Discovery is temporarily unavailable' }, {
      headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' },
      status: 503,
    })
  }
}
