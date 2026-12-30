import { createFileRoute } from '@tanstack/react-router'

import { jsonNoStore } from '../server/http'
import {
  finalizeOAuthDiscoveryResponse,
  isOAuthCorsProtocolPath,
  isOAuthDiscoveryPath,
  oauthPreflightResponse,
  OAuthRegistrationTooLargeError,
  prepareOAuthAuthorize,
  prepareOAuthRegistration,
  withOAuthCors,
} from '../server/oauth-registration'
import { appEnv } from '../server/worker-env'
import { errorName, toError } from '../domain/failure'

function handleAuthOptions(request: Request) {
  const { pathname } = new URL(request.url)
  if (isOAuthCorsProtocolPath(pathname)) {
    return oauthPreflightResponse('GET, HEAD, POST, OPTIONS', true)
  }
  return new Response('Method Not Allowed', {
    headers: { Allow: 'GET, POST', 'Cache-Control': 'no-store' },
    status: 405,
  })
}

async function handleAuth(request: Request) {
  const { pathname } = new URL(request.url)
  const corsProtocol = isOAuthCorsProtocolPath(pathname)
  const discovery = isOAuthDiscoveryPath(pathname)
  try {
    let prepared: Request
    try {
      prepared = await prepareOAuthRegistration(request)
    } catch (error) {
      if (error instanceof OAuthRegistrationTooLargeError) {
        const response = jsonNoStore({ error: 'Registration payload is too large' }, { status: 413 })
        return corsProtocol ? withOAuthCors(response) : response
      }
      throw error
    }
    const { getAuthRuntime } = await import('../server/auth')
    const { auth, mcpResource } = await getAuthRuntime(appEnv)
    prepared = await prepareOAuthAuthorize(prepared, mcpResource)
    // Awaited, not returned bare: a returned promise is adopted after the try/catch frame is
    // left, so a rejection from the handler would miss this catch and its 503 entirely.
    const providerRequest = discovery && request.method === 'HEAD'
      ? new Request(prepared.url, { headers: prepared.headers, method: 'GET' })
      : prepared
    const response = await auth.handler(providerRequest)
    if (pathname === '/api/auth/sign-out') {
      const { clearedConnectionCookies, withCookies } = await import('../server/tastytrade-web-connection')
      return withCookies(new Response(response.body, response), clearedConnectionCookies())
    }
    if (discovery) return await finalizeOAuthDiscoveryResponse(response, request.method)
    return corsProtocol ? withOAuthCors(response) : response
  } catch (error) {
    console.error('AuthUnavailable', errorName(toError(error)))
    const response = jsonNoStore({ error: 'Authentication is temporarily unavailable' }, { status: 503 })
    return corsProtocol ? withOAuthCors(response) : response
  }
}

function handleAuthHead(request: Request) {
  const { pathname } = new URL(request.url)
  if (!isOAuthDiscoveryPath(pathname)) {
    return new Response('Method Not Allowed', {
      headers: { Allow: 'GET, POST', 'Cache-Control': 'no-store' },
      status: 405,
    })
  }
  return handleAuth(request)
}

export const Route = createFileRoute('/api/auth/$')({
  server: {
    handlers: {
      GET: ({ request }) => handleAuth(request),
      HEAD: ({ request }) => handleAuthHead(request),
      OPTIONS: ({ request }) => handleAuthOptions(request),
      POST: ({ request }) => handleAuth(request),
    },
  },
})
