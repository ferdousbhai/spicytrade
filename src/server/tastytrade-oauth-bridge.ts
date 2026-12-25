import { z } from 'zod'

import { BROKER_CONSENT_TTL_MS } from '../domain/broker-consent'
import { readConsentDestination, type ConsentDestination } from '../domain/consent-destination'
import { errorName, toError } from '../domain/failure'
import { PRICING_URL, SITE_NAME } from '../domain/site'
import { getAuthenticatedIdentity } from './auth'
import {
  mcpTastytradeResourceIdentifier,
  requireProductionOrigin,
  TASTYTRADE_OAUTH_AUTHORIZE_PATH,
  TASTYTRADE_OAUTH_REGISTER_PATH,
  TASTYTRADE_OAUTH_REVOKE_PATH,
  TASTYTRADE_OAUTH_TOKEN_PATH,
} from './auth-constants'
import { readBoundedText } from './bounded-response'
import { extractJwtSubjectUnverified, linkBrokerSubject } from './broker-subject-links'
import { randomBase64Url, sha256Base64Url } from './digest'
import { type AppEnv } from './env'
import { MAX_OAUTH_REGISTRATION_BYTES, oauthPreflightResponse } from './oauth-registration'
import { readBoundSecret, readStoredSecret } from './secrets'
import { createNonce, secureDocument } from './security-headers'
import { readMemberEntitlement } from './stripe-billing'
import {
  exchangeTastytradeAuthorizationCodeGrant,
  refreshTastytradeMemberAccess,
  revokeTastytradeRefreshToken,
  TastytradeMemberGrantError,
} from './tastytrade-member-grant'
import { TASTYTRADE_AUTHORIZATION_ENDPOINT } from './tastytrade-oauth-verify'

/*
 * Stateless 1-click OAuth 2.1 + DCR + PKCE S256 bridge for `/mcp/tastytrade`, backed by
 * spicytrade's trusted tastytrade OAuth app (`Spice by SummonGhost`).
 *
 *   register   RFC 7591 DCR mints a compact AEAD-encrypted `client_id` carrying 128-bit digests of
 *              the client's registered redirect URIs — zero D1 rows and zero sweep crons.
 *   authorize  Displays the verified redirect destination (`claude.ai`, `oauth-redirect.googleusercontent.com`,
 *              etc.) with a same-browser HttpOnly CSRF cookie before redirecting to tastytrade,
 *              preventing open-DCR confused-deputy phishing where tastytrade's own consent screen
 *              only names `Spice by SummonGhost`.
 *   callback   Reuses `Spice by SummonGhost`'s already-registered `/api/brokers/tastytrade/callback`
 *              via `mcp.`-prefixed AEAD state, checks the CSRF cookie, and returns a 2-minute
 *              AEAD-encrypted code carrying tastytrade's one-time auth code.
 *   token      Verifies PKCE S256, redeems tastytrade's code for its 15-minute `at+jwt` + refresh
 *              token, returns the raw 15-minute `at+jwt` as `access_token` (verified directly by
 *              `/mcp/tastytrade` against tastytrade's JWKS), and returns tastytrade's refresh token
 *              AEAD-encrypted inside `st_rt.*` (bound to `client_id`). Zero broker credentials ever
 *              touch D1, KV, or R2.
 *   revoke     RFC 7009 revocation forwarding the decrypted refresh token to tastytrade.
 */

/** Distinguishes MCP bridge callbacks from CLI consents on `/api/brokers/tastytrade/callback`. */
export const TASTYTRADE_MCP_STATE_PREFIX = 'mcp.'

const TASTYTRADE_CALLBACK_PATH = '/api/brokers/tastytrade/callback'

/**
 * Maximum redirect URIs accepted per DCR client. Google Gemini sends up to 6 `googleusercontent.com`
 * redirect URIs in a single registration; 10 covers that with margin while bounding the AEAD
 * `client_id` length under ~300 characters.
 */
const MAX_DCR_REDIRECT_URIS = 10

/** Maximum form body size accepted by `/authorize`, `/token`, and `/revoke`. */
const MAX_OAUTH_FORM_BYTES = 16 * 1024

/** Short lifetime for the authorization code returned to the MCP client before token exchange. */
const AUTH_CODE_TTL_MS = 2 * 60_000

/** Reuse the broker consent window (10 min) so 2FA login on tastytrade has the same budget as CLI. */
const CONSENT_TTL_MS = BROKER_CONSENT_TTL_MS

/** Same-browser CSRF & state binding cookie (`__Host-` enforces Secure, Path=/, no Domain). */
const CSRF_COOKIE_NAME = '__Host-st_tt_oauth'
const CSRF_NONCE_BYTES = 32

/**
 * Maximum client OAuth `state` length carried in the AEAD-sealed `__Host-st_tt_oauth` cookie.
 * Google Account Linking (Gemini) sends ~1,106-character encrypted state tokens; sealing `state`
 * in the browser cookie instead of forwarding it in tastytrade's URL keeps tastytrade's `state`
 * compact (~300 chars) while staying well under RFC 6265's 4,096-byte cookie limit
 * (2,048 chars → ~2,850 bytes after AES-256-GCM + base64url).
 */
const MAX_CLIENT_STATE_LENGTH = 2048

/** Minimum master secret length (matches `MIN_AUTH_SECRET_LENGTH` in `auth.ts`). */
const MIN_MASTER_SECRET_LENGTH = 32

const HKDF_SALT = 'spicytrade:tastytrade-oauth:v1'
const AES_GCM_IV_BYTES = 12
const SHORT_DIGEST_BYTES = 16

const CLIENT_PREFIX = 'st_cid.'
const CLIENT_SECRET_PREFIX = 'st_cs.'
const COOKIE_PREFIX = 'st_ck.'
const TX_PREFIX = 'st_tx.'
const CODE_PREFIX = 'st_code.'
const REFRESH_PREFIX = 'st_rt.'

type ArtifactPurpose = 'client' | 'cookie' | 'tx' | 'state' | 'code' | 'refresh'

const TokenAuthMethodSchema = z.enum(['none', 'client_secret_basic', 'client_secret_post'])
type TokenAuthMethod = z.infer<typeof TokenAuthMethodSchema>

const ClientPayloadSchema = z.strictObject({
  am: TokenAuthMethodSchema,
  h: z.array(z.string().min(1)).min(1).max(MAX_DCR_REDIRECT_URIS),
  iat: z.number().int().positive(),
})

const CookiePayloadSchema = z.strictObject({
  cs: z.string().max(MAX_CLIENT_STATE_LENGTH).optional(),
  exp: z.number().int().positive(),
  n: z.string().min(1),
})

const PendingAuthPayloadSchema = z.strictObject({
  cc: z.string().min(43).max(128),
  cid: z.string().min(1),
  cr: z.string().min(1),
  exp: z.number().int().positive(),
  nd: z.string().min(1),
  sc: z.enum(['read', 'read trade']),
  uid: z.string().min(1).optional(),
})

const AuthCodePayloadSchema = z.strictObject({
  cc: z.string().min(43).max(128),
  cid: z.string().min(1),
  cr: z.string().min(1),
  exp: z.number().int().positive(),
  sc: z.enum(['read', 'read trade']),
  tc: z.string().min(1),
  uid: z.string().min(1).optional(),
})

const RefreshPayloadSchema = z.strictObject({
  cid: z.string().min(1),
  iat: z.number().int().positive(),
  rt: z.string().min(1),
})

const DcrRequestSchema = z.looseObject({
  client_name: z.string().trim().min(1).max(120).optional(),
  grant_types: z.array(z.string()).optional(),
  redirect_uris: z.array(z.string().min(1).max(2048)).min(1).max(MAX_DCR_REDIRECT_URIS),
  response_types: z.array(z.string()).optional(),
  token_endpoint_auth_method: z.string().optional(),
})

const PKCE_CHALLENGE_REGEX = /^[A-Za-z0-9_-]{43,128}$/
const DISALLOWED_REDIRECT_SCHEMES = new Set(['blob:', 'data:', 'file:', 'javascript:', 'vbscript:'])
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

function isValidRedirectUri(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.hash) return false
  if (DISALLOWED_REDIRECT_SCHEMES.has(url.protocol)) return false
  if (url.protocol === 'https:') return Boolean(url.hostname)
  if (url.protocol === 'http:') return LOOPBACK_HOSTS.has(url.hostname)
  // RFC 8252 §7.1 private-use custom URI scheme (must contain a dot or valid scheme syntax).
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol)
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return undefined
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4)
  try {
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch {
    return undefined
  }
}

async function shortDigest(value: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return encodeBase64Url(new Uint8Array(hash, 0, SHORT_DIGEST_BYTES))
}

async function deriveAesKey(masterSecret: string, purpose: ArtifactPurpose): Promise<CryptoKey> {
  const encoder = new TextEncoder()
  const baseKey = await crypto.subtle.importKey('raw', encoder.encode(masterSecret), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    {
      hash: 'SHA-256',
      info: encoder.encode(purpose),
      name: 'HKDF',
      salt: encoder.encode(HKDF_SALT),
    },
    baseKey,
    { length: 256, name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  )
}

async function deriveClientSecretKey(masterSecret: string): Promise<CryptoKey> {
  const encoder = new TextEncoder()
  const baseKey = await crypto.subtle.importKey('raw', encoder.encode(masterSecret), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    {
      hash: 'SHA-256',
      info: encoder.encode('client-secret'),
      name: 'HKDF',
      salt: encoder.encode(HKDF_SALT),
    },
    baseKey,
    { hash: 'SHA-256', length: 256, name: 'HMAC' },
    false,
    ['sign', 'verify'],
  )
}

/**
 * Derives a stateless 256-bit `client_secret` bound to a DCR `client_id` so confidential OAuth
 * clients (such as Claude's `client_secret_post` or Gemini's `client_secret_basic`) work with
 * zero D1 rows. Every `client_id` carries a fresh random AES-GCM IV, so each secret is unique.
 */
async function deriveClientSecret(masterSecret: string, clientId: string): Promise<string> {
  const key = await deriveClientSecretKey(masterSecret)
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(clientId))
  return `${CLIENT_SECRET_PREFIX}${encodeBase64Url(new Uint8Array(mac))}`
}

async function verifyClientSecret(masterSecret: string, clientId: string, presented: string): Promise<boolean> {
  if (!presented.startsWith(CLIENT_SECRET_PREFIX)) return false
  const mac = decodeBase64Url(presented.slice(CLIENT_SECRET_PREFIX.length))
  if (!mac || mac.length !== 32) return false
  const key = await deriveClientSecretKey(masterSecret)
  return crypto.subtle.verify('HMAC', key, mac, new TextEncoder().encode(clientId))
}

async function sealArtifact(
  masterSecret: string,
  purpose: ArtifactPurpose,
  prefix: string,
  payload: Record<string, string | number | string[] | undefined>,
): Promise<string> {
  const encoder = new TextEncoder()
  const key = await deriveAesKey(masterSecret, purpose)
  const iv = crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES))
  const encrypted = await crypto.subtle.encrypt(
    { additionalData: encoder.encode(purpose), iv, name: 'AES-GCM' },
    key,
    encoder.encode(JSON.stringify(payload)),
  )
  const packed = new Uint8Array(iv.length + encrypted.byteLength)
  packed.set(iv, 0)
  packed.set(new Uint8Array(encrypted), iv.length)
  return `${prefix}${encodeBase64Url(packed)}`
}

async function openArtifact<T>(
  masterSecret: string,
  purpose: ArtifactPurpose,
  prefix: string,
  token: string,
  schema: z.ZodType<T>,
): Promise<T | undefined> {
  if (!token.startsWith(prefix)) return undefined
  const packed = decodeBase64Url(token.slice(prefix.length))
  if (!packed || packed.length <= AES_GCM_IV_BYTES + 16) return undefined
  const iv = packed.subarray(0, AES_GCM_IV_BYTES)
  const ciphertext = packed.subarray(AES_GCM_IV_BYTES)
  const encoder = new TextEncoder()
  try {
    const key = await deriveAesKey(masterSecret, purpose)
    const decrypted = await crypto.subtle.decrypt(
      { additionalData: encoder.encode(purpose), iv, name: 'AES-GCM' },
      key,
      ciphertext,
    )
    const parsedJson: unknown = JSON.parse(new TextDecoder().decode(decrypted))
    return schema.safeParse(parsedJson).data
  } catch {
    return undefined
  }
}

type BridgeConfig = {
  masterSecret: string
  origin: string
  resource: string
  tastytradeClientId: string
  tastytradeClientSecret: SecretsStoreSecret
  tastytradeRedirectUri: string
}

function readBridgeConfig(env: AppEnv): BridgeConfig | undefined {
  if (!env.TASTYTRADE_OAUTH_CLIENT_SECRET) {
    console.error('TastytradeOAuthBridgeUnconfigured', 'TASTYTRADE_OAUTH_CLIENT_SECRET')
    return undefined
  }
  try {
    const masterSecret = readBoundSecret(env.BETTER_AUTH_SECRET, 'BETTER_AUTH_SECRET')
    if (masterSecret.length < MIN_MASTER_SECRET_LENGTH) {
      console.error('TastytradeOAuthBridgeUnconfigured', 'AuthSecretTooShort')
      return undefined
    }
    const tastytradeClientId = readBoundSecret(env.TASTYTRADE_OAUTH_CLIENT_ID, 'TASTYTRADE_OAUTH_CLIENT_ID')
    const origin = requireProductionOrigin(env.AUTH_BASE_URL)
    return {
      masterSecret,
      origin,
      resource: mcpTastytradeResourceIdentifier(origin),
      tastytradeClientId,
      tastytradeClientSecret: env.TASTYTRADE_OAUTH_CLIENT_SECRET,
      tastytradeRedirectUri: `${origin}${TASTYTRADE_CALLBACK_PATH}`,
    }
  } catch (error) {
    console.error('TastytradeOAuthBridgeUnconfigured', errorName(toError(error)))
    return undefined
  }
}

function oauthJson(body: Record<string, string | number | string[] | undefined>, status = 200): Response {
  return Response.json(body, {
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
    },
    status,
  })
}

function oauthError(error: string, description: string, status = 400): Response {
  return oauthJson({ error, error_description: description }, status)
}

function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get('cookie')
  if (!header) return undefined
  for (const part of header.split(';')) {
    const trimmed = part.trim()
    const eq = trimmed.indexOf('=')
    if (eq < 0) continue
    if (trimmed.slice(0, eq) === name) return trimmed.slice(eq + 1)
  }
  return undefined
}

function setCsrfCookieHeader(nonce: string): string {
  const maxAgeSeconds = Math.floor(CONSENT_TTL_MS / 1_000)
  return `${CSRF_COOKIE_NAME}=${nonce}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`
}

function clearCsrfCookieHeader(): string {
  return `${CSRF_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`
}

function redirectWithParams(baseUri: string, params: Record<string, string | undefined>, clearCookie = false): Response {
  const target = new URL(baseUri)
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) target.searchParams.set(key, value)
  }
  const headers = new Headers({
    'Cache-Control': 'no-store',
    Location: target.toString(),
    'Referrer-Policy': 'no-referrer',
  })
  if (clearCookie) headers.set('Set-Cookie', clearCsrfCookieHeader())
  return new Response(null, { headers, status: 302 })
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function htmlPage(
  title: string,
  bodyHtml: string,
  status = 200,
  extraHeaders?: HeadersInit,
): Response {
  const nonce = createNonce()
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)} | ${SITE_NAME}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0a0a0c; color: #f4f4f5; min-height: 100vh; display: grid; place-items: center; padding: 24px; }
  main { width: 100%; max-width: 440px; background: #141418; border: 1px solid #27272a; border-radius: 14px; padding: 28px; box-sizing: border-box; }
  h1 { margin: 0 0 12px; font-size: 20px; line-height: 1.3; }
  p { margin: 0 0 14px; font-size: 14px; line-height: 1.55; color: #d4d4d8; }
  a { color: #f87171; }
  strong { color: #fafafa; }
  .warn { background: #1f1712; border: 1px solid #52301a; border-radius: 8px; padding: 12px; color: #fed7aa; }
  .actions { display: flex; gap: 10px; margin-top: 20px; }
  button { flex: 1; font: inherit; font-size: 14px; font-weight: 600; padding: 10px 16px; border-radius: 8px; cursor: pointer; border: 1px solid transparent; }
  .primary { background: #ef4444; color: #fff; }
  .primary:hover { background: #dc2626; }
  .secondary { background: transparent; color: #e4e4e7; border-color: #3f3f46; }
  .secondary:hover { background: #1f1f24; }
</style>
</head>
<body>
<main>${bodyHtml}</main>
</body>
</html>`
  const headers = new Headers(extraHeaders)
  headers.set('Cache-Control', 'no-store')
  headers.set('Content-Type', 'text/html; charset=utf-8')
  // Zero-script policy (`default-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`)
  // intentionally omitting `form-action`: Chromium enforces `form-action` across every redirect
  // hop after a form POST, which otherwise aborts multi-hop OAuth callbacks such as Google's
  // `oauth-redirect.googleusercontent.com` -> `gemini.google.com` return on Deny. Because no
  // script runs here and the server strictly validates `tx` and `redirect_uri`, the static form
  // can only post to `/oauth/tastytrade/authorize`.
  headers.set('Content-Security-Policy', [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; '))
  return secureDocument(new Response(html, { headers, status }), nonce)
}

function destinationNoticeHtml(destination: ConsentDestination): string {
  switch (destination.kind) {
    case 'this-computer':
      return `<p>Approving sends tastytrade access to an agent running on this computer${destination.port ? ` (port ${escapeHtml(destination.port)})` : ''}.</p>`
    case 'app':
      return `<p class="warn">Approving sends tastytrade access to whichever app opens <strong>${escapeHtml(destination.scheme)}:</strong> links.</p>`
    case 'website':
      return `<p class="warn">Approving sends tastytrade access to <strong>${escapeHtml(destination.host)}</strong>. Deny unless that is your AI app and you started this yourself.</p>`
  }
}

function parseRequestedScope(raw: string | null): 'read' | 'read trade' | undefined {
  if (raw === null || raw.trim() === '') return 'read trade'
  const parts = raw.trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return 'read trade'
  for (const scope of parts) {
    if (scope !== 'read' && scope !== 'trade') return undefined
  }
  const set = new Set(parts)
  if (!set.has('read')) return undefined
  return set.has('trade') ? 'read trade' : 'read'
}

/** Filters tastytrade's raw `scope` string (which embeds account numbers) down to OAuth scopes only. */
function publicGrantedScope(rawScope: string | undefined): 'read' | 'read trade' {
  const parts = new Set((rawScope ?? '').trim().split(/\s+/).filter(Boolean))
  return parts.has('trade') ? 'read trade' : 'read'
}

/** RFC 7591 Dynamic Client Registration — stateless AEAD client_id, zero D1 rows. */
async function handleRegister(request: Request, env: AppEnv, now: Date): Promise<Response> {
  if (request.method === 'OPTIONS') return oauthPreflightResponse('POST, OPTIONS', true)
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', {
      headers: { Allow: 'POST, OPTIONS', 'Cache-Control': 'no-store' },
      status: 405,
    })
  }
  const config = readBridgeConfig(env)
  if (!config) return oauthError('server_error', 'OAuth registration is temporarily unavailable.', 503)
  const { masterSecret } = config

  let rawBody: string
  try {
    rawBody = await readBoundedText(request, MAX_OAUTH_REGISTRATION_BYTES, 'TastytradeOAuthRegistration')
  } catch (error) {
    if (error instanceof Error && error.message === 'TastytradeOAuthRegistration:response-too-large') {
      return oauthError('invalid_client_metadata', 'Registration request body is too large.', 413)
    }
    return oauthError('invalid_client_metadata', 'Registration request body could not be read.', 400)
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawBody)
  } catch {
    return oauthError('invalid_client_metadata', 'Registration body must be valid JSON.', 400)
  }
  const parsed = DcrRequestSchema.safeParse(parsedJson)
  if (!parsed.success) {
    return oauthError('invalid_client_metadata', 'Registration must include 1 to 10 valid redirect_uris.', 400)
  }
  const data = parsed.data
  // RFC 7591 §2 defaults omitted `token_endpoint_auth_method` to `client_secret_basic`.
  const parsedAuthMethod = TokenAuthMethodSchema.safeParse(data.token_endpoint_auth_method ?? 'client_secret_basic')
  if (!parsedAuthMethod.success) {
    return oauthError(
      'invalid_client_metadata',
      'Supported token_endpoint_auth_method values are "none", "client_secret_basic", and "client_secret_post".',
      400,
    )
  }
  const authMethod = parsedAuthMethod.data
  if (data.response_types !== undefined && (!data.response_types.includes('code') || data.response_types.some((t) => t !== 'code'))) {
    return oauthError('invalid_client_metadata', 'Only response_type "code" is supported.', 400)
  }
  if (
    data.grant_types !== undefined
    && (!data.grant_types.includes('authorization_code')
      || data.grant_types.some((g) => g !== 'authorization_code' && g !== 'refresh_token'))
  ) {
    return oauthError('invalid_client_metadata', 'Only authorization_code and refresh_token grants are supported.', 400)
  }
  if (!data.redirect_uris.every(isValidRedirectUri)) {
    return oauthError('invalid_redirect_uri', 'Every redirect_uri must be a valid https, loopback, or native app URI without a fragment.', 400)
  }

  const hashes = [...new Set(await Promise.all(data.redirect_uris.map(shortDigest)))]
  const issuedAt = Math.floor(now.getTime() / 1_000)
  const clientId = await sealArtifact(masterSecret, 'client', CLIENT_PREFIX, {
    am: authMethod,
    h: hashes,
    iat: issuedAt,
  })

  type DcrClientResponse = {
    client_id: string
    client_id_issued_at: number
    client_name?: string
    client_secret?: string
    client_secret_expires_at?: number
    grant_types: string[]
    redirect_uris: string[]
    response_types: string[]
    token_endpoint_auth_method: TokenAuthMethod
  }
  const responseBody: DcrClientResponse = {
    client_id: clientId,
    client_id_issued_at: issuedAt,
    grant_types: ['authorization_code', 'refresh_token'],
    redirect_uris: data.redirect_uris,
    response_types: ['code'],
    token_endpoint_auth_method: authMethod,
  }
  if (authMethod !== 'none') {
    responseBody.client_secret = await deriveClientSecret(masterSecret, clientId)
    responseBody.client_secret_expires_at = 0
  }
  if (data.client_name) responseBody.client_name = data.client_name
  return oauthJson(responseBody, 201)
}

/** GET renders the destination-verified consent page; POST forwards approval to tastytrade. */
async function handleAuthorize(request: Request, env: AppEnv, now: Date): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return new Response('Method Not Allowed', {
      headers: { Allow: 'GET, POST', 'Cache-Control': 'no-store' },
      status: 405,
    })
  }
  const config = readBridgeConfig(env)
  if (!config) {
    return htmlPage('Unavailable', '<h1>Connection unavailable</h1><p>Direct tastytrade sign-in is temporarily unavailable. Try again later.</p>', 503)
  }

  if (request.method === 'GET') {
    const params = new URL(request.url).searchParams
    const clientId = params.get('client_id') ?? ''
    const redirectUri = params.get('redirect_uri') ?? ''
    const client = await openArtifact(config.masterSecret, 'client', CLIENT_PREFIX, clientId, ClientPayloadSchema)
    const redirectHash = redirectUri ? await shortDigest(redirectUri) : ''
    if (!client || !redirectUri || !isValidRedirectUri(redirectUri) || !client.h.includes(redirectHash)) {
      return htmlPage('Invalid request', '<h1>Invalid sign-in request</h1><p>This app is not registered for that redirect address. Start the connection again from your AI app.</p>', 400)
    }

    const clientState = params.get('state') ?? undefined
    if (clientState !== undefined && clientState.length > MAX_CLIENT_STATE_LENGTH) {
      return redirectWithParams(redirectUri, { error: 'invalid_request', error_description: 'state is too long' })
    }
    if (params.get('response_type') !== 'code') {
      return redirectWithParams(redirectUri, { error: 'unsupported_response_type', state: clientState })
    }
    const codeChallenge = params.get('code_challenge') ?? ''
    if (params.get('code_challenge_method') !== 'S256' || !PKCE_CHALLENGE_REGEX.test(codeChallenge)) {
      return redirectWithParams(redirectUri, { error: 'invalid_request', error_description: 'PKCE S256 code_challenge is required', state: clientState })
    }
    const resource = params.get('resource')
    if (resource !== null && resource !== config.resource) {
      return redirectWithParams(redirectUri, { error: 'invalid_target', state: clientState })
    }
    const scope = parseRequestedScope(params.get('scope'))
    if (!scope) {
      return redirectWithParams(redirectUri, { error: 'invalid_scope', state: clientState })
    }
    const destination = readConsentDestination(`?redirect_uri=${encodeURIComponent(redirectUri)}`)
    if (!destination) {
      return htmlPage('Invalid request', '<h1>Invalid destination</h1><p>This request does not name a valid redirect destination.</p>', 400)
    }

    let signedInUserId: string | undefined
    let signedInPro = false
    if (env.DB) {
      try {
        const identity = await getAuthenticatedIdentity(request, env)
        if (identity) {
          signedInUserId = identity.id
          const entitlement = await readMemberEntitlement(env, { email: identity.email, userId: identity.id })
          signedInPro = entitlement.canTrade
        }
      } catch {
        // Optional session lookup: unauthenticated 1-click connect still proceeds on Free tier.
      }
    }

    const exp = now.getTime() + CONSENT_TTL_MS
    const csrfNonce = randomBase64Url(CSRF_NONCE_BYTES)
    const sealedCookie = await sealArtifact(config.masterSecret, 'cookie', COOKIE_PREFIX, {
      cs: clientState,
      exp,
      n: csrfNonce,
    })
    const tx = await sealArtifact(config.masterSecret, 'tx', TX_PREFIX, {
      cc: codeChallenge,
      cid: await shortDigest(clientId),
      cr: redirectUri,
      exp,
      nd: await shortDigest(csrfNonce),
      sc: scope,
      uid: signedInUserId,
    })

    const scopeCopy = scope === 'read trade'
      ? 'This grants live quotes, account balances, positions, history, and defined-risk order placement through spicytrade\'s server-side guards.'
      : 'This grants read-only live quotes, account balances, positions, and history (no order placement).'
    const planNoticeHtml = signedInPro
      ? '<p>Signed in to spicytrade Pro: multi-account reads and guarded order execution will activate automatically.</p>'
      : signedInUserId
        ? `<p>Free plan: 1 account in read-only mode. <a href="${escapeHtml(PRICING_URL)}" target="_blank" rel="noopener">Upgrade to Pro</a> ($10/mo, 14-day free trial) any time for multi-account access and guarded order execution.</p>`
        : `<p>Free includes 1 account in read-only mode. Have SpicyTrade Pro? <a href="${escapeHtml(PRICING_URL)}" target="_blank" rel="noopener">Sign in on spicy.trade</a> first, then continue to unlock multi-account and guarded order execution.</p>`

    return htmlPage(
      'Connect tastytrade',
      `<h1>Connect tastytrade</h1>
       <p>${escapeHtml(scopeCopy)}</p>
       ${planNoticeHtml}
       ${destinationNoticeHtml(destination)}
       <p>spicytrade never stores your tastytrade credentials. You can revoke access any time on my.tastytrade.com.</p>
       <form method="POST" action="${TASTYTRADE_OAUTH_AUTHORIZE_PATH}">
         <input type="hidden" name="tx" value="${escapeHtml(tx)}" />
         <div class="actions">
           <button class="primary" type="submit" name="decision" value="approve">Continue to tastytrade</button>
           <button class="secondary" type="submit" name="decision" value="deny">Deny</button>
         </div>
       </form>`,
      200,
      { 'Set-Cookie': setCsrfCookieHeader(sealedCookie) },
    )
  }

  // POST: verify same-browser CSRF cookie and forward to tastytrade or return access_denied.
  let formText: string
  try {
    formText = await readBoundedText(request, MAX_OAUTH_FORM_BYTES, 'TastytradeOAuthAuthorizeForm')
  } catch {
    return htmlPage('Invalid request', '<h1>Invalid request</h1><p>The approval form could not be read. Start again from your AI app.</p>', 400)
  }
  const form = new URLSearchParams(formText)
  const tx = await openArtifact(config.masterSecret, 'tx', TX_PREFIX, form.get('tx') ?? '', PendingAuthPayloadSchema)
  const cookieState = await openArtifact(
    config.masterSecret,
    'cookie',
    COOKIE_PREFIX,
    readCookie(request, CSRF_COOKIE_NAME) ?? '',
    CookiePayloadSchema,
  )
  if (
    !tx
    || now.getTime() >= tx.exp
    || !cookieState
    || now.getTime() >= cookieState.exp
    || await shortDigest(cookieState.n) !== tx.nd
  ) {
    return htmlPage(
      'Expired',
      '<h1>Approval expired</h1><p>This sign-in request expired or started in another browser. Start the connection again from your AI app.</p>',
      400,
      { 'Set-Cookie': clearCsrfCookieHeader() },
    )
  }

  if (form.get('decision') !== 'approve') {
    return redirectWithParams(tx.cr, { error: 'access_denied', state: cookieState.cs }, true)
  }

  const tastytradeState = await sealArtifact(config.masterSecret, 'state', TASTYTRADE_MCP_STATE_PREFIX, {
    cc: tx.cc,
    cid: tx.cid,
    cr: tx.cr,
    exp: tx.exp,
    nd: tx.nd,
    sc: tx.sc,
    uid: tx.uid,
  })
  const tastytradeUrl = new URL(TASTYTRADE_AUTHORIZATION_ENDPOINT)
  tastytradeUrl.search = new URLSearchParams({
    client_id: config.tastytradeClientId,
    redirect_uri: config.tastytradeRedirectUri,
    response_type: 'code',
    scope: tx.sc,
    state: tastytradeState,
  }).toString()

  return new Response(null, {
    headers: {
      'Cache-Control': 'no-store',
      Location: tastytradeUrl.toString(),
      'Referrer-Policy': 'no-referrer',
    },
    status: 302,
  })
}

/**
 * Callback from tastytrade (`GET /api/brokers/tastytrade/callback`) when `state` begins with
 * `mcp.`. Verifies the same-browser CSRF cookie and redirects to the MCP client with a 2-minute
 * AEAD authorization code carrying tastytrade's one-time code.
 */
export async function handleTastytradeMcpCallback(
  request: Request,
  env: AppEnv,
  now = new Date(),
): Promise<Response> {
  const config = readBridgeConfig(env)
  if (!config) {
    return htmlPage('Unavailable', '<h1>Connection unavailable</h1><p>Direct tastytrade sign-in is temporarily unavailable.</p>', 503)
  }
  const params = new URL(request.url).searchParams
  const state = await openArtifact(config.masterSecret, 'state', TASTYTRADE_MCP_STATE_PREFIX, params.get('state') ?? '', PendingAuthPayloadSchema)
  if (!state || now.getTime() >= state.exp) {
    return htmlPage(
      'Expired',
      '<h1>Connection expired</h1><p>This tastytrade sign-in expired or is invalid. Start the connection again from your AI app.</p>',
      400,
      { 'Set-Cookie': clearCsrfCookieHeader() },
    )
  }
  const cookieState = await openArtifact(
    config.masterSecret,
    'cookie',
    COOKIE_PREFIX,
    readCookie(request, CSRF_COOKIE_NAME) ?? '',
    CookiePayloadSchema,
  )
  if (!cookieState || now.getTime() >= cookieState.exp || await shortDigest(cookieState.n) !== state.nd) {
    return htmlPage(
      'Different browser',
      '<h1>Different browser</h1><p>Approve tastytrade in the same browser where you started the connection. Start again from your AI app.</p>',
      403,
      { 'Set-Cookie': clearCsrfCookieHeader() },
    )
  }

  const error = params.get('error')
  const ttCode = error ? null : params.get('code')?.trim()
  if (error || !ttCode) {
    return redirectWithParams(
      state.cr,
      { error: error === 'access_denied' ? 'access_denied' : 'server_error', state: cookieState.cs },
      true,
    )
  }

  const mcpCode = await sealArtifact(config.masterSecret, 'code', CODE_PREFIX, {
    cc: state.cc,
    cid: state.cid,
    cr: state.cr,
    exp: now.getTime() + AUTH_CODE_TTL_MS,
    sc: state.sc,
    tc: ttCode,
    uid: state.uid,
  })
  return redirectWithParams(state.cr, { code: mcpCode, state: cookieState.cs }, true)
}

type BasicCredentials = { clientId: string; clientSecret: string }

function parseBasicAuth(request: Request): BasicCredentials | undefined {
  const header = request.headers.get('Authorization')
  if (!header) return undefined
  const match = header.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i)
  if (!match) return undefined
  try {
    const decoded = atob(match[1]!)
    const sep = decoded.indexOf(':')
    if (sep < 0) return undefined
    // RFC 6749 §2.3.1: HTTP Basic client credentials are application/x-www-form-urlencoded.
    const decodePart = (part: string) => decodeURIComponent(part.replace(/\+/g, '%20'))
    return {
      clientId: decodePart(decoded.slice(0, sep)),
      clientSecret: decodePart(decoded.slice(sep + 1)),
    }
  } catch {
    return undefined
  }
}

type AuthenticatedClient =
  | { client: z.infer<typeof ClientPayloadSchema>; clientId: string; ok: true }
  | { error: Response; ok: false }

async function authenticateClient(
  request: Request,
  form: URLSearchParams,
  masterSecret: string,
): Promise<AuthenticatedClient> {
  const basic = parseBasicAuth(request)
  const formClientId = form.get('client_id')
  const formClientSecret = form.get('client_secret')
  if (basic && formClientSecret !== null) {
    return { error: oauthError('invalid_request', 'Use only one client authentication method.', 400), ok: false }
  }
  if (basic && formClientId !== null && formClientId !== basic.clientId) {
    return { error: oauthError('invalid_client', 'Client identifier mismatch.', 401), ok: false }
  }
  const clientId = basic?.clientId ?? formClientId ?? ''
  const clientSecret = basic?.clientSecret ?? formClientSecret ?? undefined
  const client = await openArtifact(masterSecret, 'client', CLIENT_PREFIX, clientId, ClientPayloadSchema)
  if (!client) {
    return { error: oauthError('invalid_client', 'Unknown OAuth client.', 401), ok: false }
  }
  if (client.am !== 'none') {
    if (!clientSecret || !(await verifyClientSecret(masterSecret, clientId, clientSecret))) {
      return { error: oauthError('invalid_client', 'Invalid client secret.', 401), ok: false }
    }
  }
  return { client, clientId, ok: true }
}

/** OAuth 2.1 token endpoint (`authorization_code` + PKCE S256, and `refresh_token`). */
async function handleToken(request: Request, env: AppEnv, now: Date): Promise<Response> {
  if (request.method === 'OPTIONS') return oauthPreflightResponse('POST, OPTIONS', true)
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', {
      headers: { Allow: 'POST, OPTIONS', 'Cache-Control': 'no-store' },
      status: 405,
    })
  }
  const config = readBridgeConfig(env)
  if (!config) return oauthError('temporarily_unavailable', 'Direct tastytrade OAuth is temporarily unavailable.', 503)

  let formText: string
  try {
    formText = await readBoundedText(request, MAX_OAUTH_FORM_BYTES, 'TastytradeOAuthTokenForm')
  } catch {
    return oauthError('invalid_request', 'Token request body could not be read.', 400)
  }
  const form = new URLSearchParams(formText)
  const authenticated = await authenticateClient(request, form, config.masterSecret)
  if (!authenticated.ok) return authenticated.error
  const { clientId } = authenticated
  const clientDigest = await shortDigest(clientId)

  const resource = form.get('resource')
  if (resource !== null && resource !== config.resource) {
    return oauthError('invalid_target', 'Token resource does not match this MCP endpoint.', 400)
  }

  const grantType = form.get('grant_type')
  let clientSecret: string
  try {
    clientSecret = await readStoredSecret(config.tastytradeClientSecret, 'TASTYTRADE_OAUTH_CLIENT_SECRET')
  } catch (error) {
    console.error('TastytradeOAuthBridgeSecretFailed', errorName(toError(error)))
    return oauthError('temporarily_unavailable', 'Direct tastytrade OAuth is temporarily unavailable.', 503)
  }

  if (grantType === 'authorization_code') {
    const code = await openArtifact(config.masterSecret, 'code', CODE_PREFIX, form.get('code') ?? '', AuthCodePayloadSchema)
    const redirectUri = form.get('redirect_uri') ?? ''
    const codeVerifier = form.get('code_verifier') ?? ''
    if (
      !code
      || now.getTime() >= code.exp
      || code.cid !== clientDigest
      || code.cr !== redirectUri
      || !PKCE_CHALLENGE_REGEX.test(codeVerifier)
      || await sha256Base64Url(codeVerifier) !== code.cc
    ) {
      return oauthError('invalid_grant', 'Authorization code is invalid, expired, or failed PKCE verification.', 400)
    }

    try {
      const issued = await exchangeTastytradeAuthorizationCodeGrant(env, {
        clientId: config.tastytradeClientId,
        clientSecret,
        code: code.tc,
        redirectUri: config.tastytradeRedirectUri,
      })
      if (code.uid) {
        const subject = extractJwtSubjectUnverified(issued.accessToken)
        if (subject) await linkBrokerSubject(env, 'tastytrade', subject, code.uid, now)
      }
      const encryptedRefresh = await sealArtifact(config.masterSecret, 'refresh', REFRESH_PREFIX, {
        cid: clientDigest,
        iat: Math.floor(now.getTime() / 1_000),
        rt: issued.refreshToken,
      })
      return oauthJson({
        access_token: issued.accessToken,
        expires_in: issued.expiresIn,
        refresh_token: encryptedRefresh,
        scope: issued.scope !== undefined ? publicGrantedScope(issued.scope) : code.sc,
        token_type: 'Bearer',
      })
    } catch (error) {
      console.error('TastytradeOAuthBridgeCodeExchangeFailed', errorName(toError(error)))
      if (error instanceof TastytradeMemberGrantError && error.reason === 'refused' && error.status !== undefined && error.status < 500) {
        return oauthError('invalid_grant', 'tastytrade refused the authorization code.', 400)
      }
      return oauthError('temporarily_unavailable', 'tastytrade could not complete the token exchange.', 503)
    }
  }

  if (grantType === 'refresh_token') {
    const stored = await openArtifact(config.masterSecret, 'refresh', REFRESH_PREFIX, form.get('refresh_token') ?? '', RefreshPayloadSchema)
    if (!stored || stored.cid !== clientDigest) {
      return oauthError('invalid_grant', 'Refresh token is invalid or bound to another client.', 400)
    }

    try {
      const access = await refreshTastytradeMemberAccess(env, {
        clientSecret,
        refreshToken: stored.rt,
      })
      const rewrappedRefresh = await sealArtifact(config.masterSecret, 'refresh', REFRESH_PREFIX, {
        cid: clientDigest,
        iat: Math.floor(now.getTime() / 1_000),
        rt: stored.rt,
      })
      return oauthJson({
        access_token: access.accessToken,
        expires_in: access.expiresIn,
        refresh_token: rewrappedRefresh,
        token_type: 'Bearer',
      })
    } catch (error) {
      console.error('TastytradeOAuthBridgeRefreshFailed', errorName(toError(error)))
      if (error instanceof TastytradeMemberGrantError && error.reason === 'refused' && error.status !== undefined && error.status < 500) {
        return oauthError('invalid_grant', 'tastytrade revoked or refused this connection. Sign in again.', 400)
      }
      return oauthError('temporarily_unavailable', 'tastytrade could not refresh the access token.', 503)
    }
  }

  return oauthError('unsupported_grant_type', 'Only authorization_code and refresh_token grants are supported.', 400)
}

/** RFC 7009 token revocation forwarding decrypted refresh tokens to tastytrade. */
async function handleRevoke(request: Request, env: AppEnv): Promise<Response> {
  if (request.method === 'OPTIONS') return oauthPreflightResponse('POST, OPTIONS', true)
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', {
      headers: { Allow: 'POST, OPTIONS', 'Cache-Control': 'no-store' },
      status: 405,
    })
  }
  const config = readBridgeConfig(env)
  if (config) {
    try {
      const formText = await readBoundedText(request, MAX_OAUTH_FORM_BYTES, 'TastytradeOAuthRevokeForm')
      const form = new URLSearchParams(formText)
      const stored = await openArtifact(config.masterSecret, 'refresh', REFRESH_PREFIX, form.get('token') ?? '', RefreshPayloadSchema)
      if (stored) {
        const authenticated = await authenticateClient(request, form, config.masterSecret)
        const clientMatches = authenticated.ok && await shortDigest(authenticated.clientId) === stored.cid
        const unauthenticatedPublicRevoke = !form.has('client_id') && !request.headers.has('Authorization')
        if (clientMatches || unauthenticatedPublicRevoke) {
          const clientSecret = await readStoredSecret(config.tastytradeClientSecret, 'TASTYTRADE_OAUTH_CLIENT_SECRET')
          await revokeTastytradeRefreshToken(env, {
            clientId: config.tastytradeClientId,
            clientSecret,
            refreshToken: stored.rt,
          })
        }
      }
    } catch (error) {
      console.error('TastytradeOAuthBridgeRevokeFailed', errorName(toError(error)))
    }
  }
  return new Response(null, {
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    },
    status: 200,
  })
}

export async function handleTastytradeOAuthRequest(
  request: Request,
  env: AppEnv,
  now = new Date(),
): Promise<Response | undefined> {
  const { pathname } = new URL(request.url)
  if (pathname === TASTYTRADE_OAUTH_REGISTER_PATH) return handleRegister(request, env, now)
  if (pathname === TASTYTRADE_OAUTH_AUTHORIZE_PATH) return handleAuthorize(request, env, now)
  if (pathname === TASTYTRADE_OAUTH_TOKEN_PATH) return handleToken(request, env, now)
  if (pathname === TASTYTRADE_OAUTH_REVOKE_PATH) return handleRevoke(request, env)
  return undefined
}
