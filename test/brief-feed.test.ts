import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { publishDailyBrief } from '../src/server/daily-brief-store'
import { briefFeedResponse, renderBriefFeed } from '../src/server/brief-feed'
import {
  MCP_SERVER_CARD_PATH,
  OPENAI_APPS_CHALLENGE_PATH,
  mcpServerCardResponse,
  openaiAppsChallengeResponse,
} from '../src/server/mcp-server-card'
import { migrationStore } from './sqlite-d1'

describe('brief Atom feed and MCP discovery metadata', () => {
  it('renders a valid Atom 1.0 feed with XML-escaped trades and reviewed symbols', async () => {
    const store = await migrationStore()
    try {
      await publishDailyBrief(store.database, {
        links: [],
        marketDate: '2026-12-10',
        model: 'gemini-4-neon',
        recommendations: [{
          direction: 'bullish',
          symbol: 'NVDA',
          thesis: 'Catalyst ahead.',
          trade: 'Buy NVDA 130/140c < $4 & hold',
        }],
        reviewed: [{ decision: 'pass', reason: 'Elevated IV.', symbol: 'TSLA' }],
      }, new Date('2026-12-10T11:32:00.000Z'))

      const response = await briefFeedResponse({ DB: store.database })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('application/atom+xml; charset=utf-8')
      const xml = await response.text()
      expect(xml).toContain('<feed xmlns="http://www.w3.org/2005/Atom">')
      expect(xml).toContain('<title>Options brief 2026-12-10: NVDA</title>')
      expect(xml).toContain('Buy NVDA 130/140c &lt; $4 &amp; hold')
      expect(xml).toContain('Reviewed TSLA.')
      expect(xml).toContain('https://spicy.trade/briefs/2026-12-10')
    } finally {
      store.close()
    }
  })

  it('renders an empty feed cleanly and fails closed when DB is absent', async () => {
    expect(renderBriefFeed([])).toContain('<feed xmlns="http://www.w3.org/2005/Atom">')
    const unavailable = await briefFeedResponse({})
    expect(unavailable.status).toBe(503)
  })

  it('serves the well-known MCP server card with CORS and matches server.json', async () => {
    const response = mcpServerCardResponse(new Request(`https://spicy.trade${MCP_SERVER_CARD_PATH}`))
    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    const card = z.object({
      name: z.string(),
      transport: z.object({ endpoint: z.string(), type: z.string() }),
    }).parse(await response.json())
    expect(card.name).toBe('trade.spicy/mcp')
    expect(card.transport).toEqual({ endpoint: 'https://spicy.trade/mcp', type: 'streamable-http' })

    const manifest = z.object({
      description: z.string(),
      name: z.string(),
      remotes: z.array(z.object({ type: z.string(), url: z.string() })),
    }).parse(JSON.parse(readFileSync('server.json', 'utf8')))
    expect(manifest.name).toBe(card.name)
    expect(manifest.description.length).toBeLessThanOrEqual(100)
    expect(manifest.remotes).toEqual([
      { type: 'streamable-http', url: 'https://spicy.trade/mcp' },
      { type: 'streamable-http', url: 'https://spicy.trade/mcp/tastytrade' },
    ])

    const challengeUrl = `https://spicy.trade${OPENAI_APPS_CHALLENGE_PATH}`
    expect(openaiAppsChallengeResponse(new Request(challengeUrl)).status).toBe(404)
    const verified = openaiAppsChallengeResponse(new Request(challengeUrl), 'tok-123')
    expect(verified.status).toBe(200)
    expect(verified.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(await verified.text()).toBe('tok-123')
  })
})
