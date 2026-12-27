import {
  CONNECT_GUIDE_URL,
  MCP_ENDPOINT,
  MCP_MEMBER_ENDPOINT,
  MCP_MEMBER_PATH,
  MCP_PATH,
  MCP_TASTYTRADE_ENDPOINT,
  MCP_TASTYTRADE_PATH,
  SITE_DESCRIPTION,
  SITE_NAME,
  SITE_ORIGIN,
} from '../domain/site'

/** Well-known discovery document for remote MCP directories and clients. */
export const MCP_SERVER_CARD_PATH = '/.well-known/mcp/server-card.json'
/** OpenAI Apps / Plugins domain-ownership verification challenge path. */
export const OPENAI_APPS_CHALLENGE_PATH = '/.well-known/openai-apps-challenge'

export function openaiAppsChallengeResponse(request: Request, rawToken?: string): Response {
  const token = (rawToken ?? '').trim()
  if (!token) return new Response('Not Found', { headers: { 'Cache-Control': 'no-store' }, status: 404 })
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' },
      status: 405,
    })
  }
  return new Response(request.method === 'HEAD' ? null : token, {
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'text/plain; charset=utf-8',
    },
    status: 200,
  })
}

const CARD_MAX_AGE_SECONDS = 60 * 60

export function mcpServerCard() {
  return {
    authentication: {
      memberEndpoint: MCP_MEMBER_ENDPOINT,
      memberOauth: `${SITE_ORIGIN}/.well-known/oauth-protected-resource${MCP_MEMBER_PATH}`,
      oauth: `${SITE_ORIGIN}/.well-known/oauth-protected-resource${MCP_PATH}`,
      publicTierAvailable: true,
      tastytradeEndpoint: MCP_TASTYTRADE_ENDPOINT,
      tastytradeOauth: `${SITE_ORIGIN}/.well-known/oauth-protected-resource${MCP_TASTYTRADE_PATH}`,
    },
    description: SITE_DESCRIPTION,
    documentation: `${SITE_ORIGIN}/llms.txt`,
    homepage: SITE_ORIGIN,
    name: 'trade.spicy/mcp',
    onboarding: CONNECT_GUIDE_URL,
    repository: 'https://github.com/ferdousbhai/spicytrade',
    serverInfo: {
      name: SITE_NAME,
      title: SITE_NAME,
    },
    transport: {
      endpoint: MCP_ENDPOINT,
      type: 'streamable-http',
    },
  } as const
}

export function mcpServerCardResponse(request: Request): Response {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': `public, max-age=${CARD_MAX_AGE_SECONDS}`,
    'Content-Type': 'application/json; charset=utf-8',
  }
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      headers: { ...headers, 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS' },
      status: 204,
    })
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      headers: { Allow: 'GET, HEAD, OPTIONS', 'Cache-Control': 'no-store' },
      status: 405,
    })
  }
  return new Response(
    request.method === 'HEAD' ? null : `${JSON.stringify(mcpServerCard(), null, 2)}\n`,
    { headers, status: 200 },
  )
}
