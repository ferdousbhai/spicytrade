import { afterEach, describe, expect, it, vi } from 'vitest'

import { type JsonObject } from '../src/domain/json-payload'
import { type AppEnv } from '../src/server/env'
import { readLatestDailyBrief } from '../src/server/daily-brief-store'
import { handleOwnerWorkflowRequest } from '../src/server/owner-workflow'
import { harness, ownerHarness } from './mcp-harness'

const NOW = new Date('2027-01-04T11:30:00.000Z')

function workflowRequest(body: JsonObject, token?: string, origin?: string): Request {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (token !== undefined) headers.set('Authorization', `Bearer ${token}`)
  if (origin !== undefined) headers.set('Origin', origin)
  return new Request('https://spicy.trade/api/owner/workflow', {
    body: JSON.stringify(body),
    headers,
    method: 'POST',
  })
}

function fakeBrowser(pages: Record<string, string>): NonNullable<AppEnv['BROWSER']> {
  // SAFETY: `retainCitedPages` only invokes `quickAction('markdown', { url })` on the Browser binding.
  return {
    quickAction: vi.fn(async (_action: string, options: { url: string }) => {
      const markdown = pages[options.url]
      if (markdown === undefined) return new Response('not found', { status: 404 })
      return Response.json({ result: markdown, success: true })
    }),
  } as never
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('owner workflow endpoint', () => {
  it('refuses browser-origin, anonymous, and non-owner member callers with no-store', async () => {
    const owner = await ownerHarness()
    const member = await harness('member@example.com')
    try {
      const originDenied = await handleOwnerWorkflowRequest(
        workflowRequest({ action: 'selectStaleWatchlist' }, owner.token, 'https://spicy.trade'),
        owner.env,
        NOW,
      )
      expect(originDenied.status).toBe(403)
      expect(originDenied.headers.get('Cache-Control')).toBe('no-store')

      const anonymous = await handleOwnerWorkflowRequest(
        workflowRequest({ action: 'selectStaleWatchlist' }),
        owner.env,
        NOW,
      )
      expect(anonymous.status).toBe(401)
      expect(anonymous.headers.get('Cache-Control')).toBe('no-store')

      const nonOwner = await handleOwnerWorkflowRequest(
        workflowRequest({ action: 'selectStaleWatchlist' }, member.token),
        member.env,
        NOW,
      )
      expect(nonOwner.status).toBe(403)
      expect(nonOwner.headers.get('Cache-Control')).toBe('no-store')
    } finally {
      owner.store.close()
      member.store.close()
    }
  })

  it('validates payloads and publishes briefs and verified catalysts for the owner', async () => {
    const owner = await ownerHarness()
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    try {
      const badAction = await handleOwnerWorkflowRequest(
        workflowRequest({ action: 'unknown' }, owner.token),
        owner.env,
        NOW,
      )
      expect(badAction.status).toBe(400)
      expect(badAction.headers.get('Cache-Control')).toBe('no-store')

      const publishRes = await handleOwnerWorkflowRequest(
        workflowRequest({
          action: 'publish',
          submission: {
            links: [{ title: 'Example Filing', url: 'https://www.sec.gov/ixviewer/example' }],
            marketDate: '2027-01-04',
            model: 'gemini-4-neon-xhigh',
            recommendations: [],
            reviewed: [{ decision: 'pass', reason: 'Spread too wide.', symbol: 'AAPL' }],
          },
        }, owner.token),
        owner.env,
        NOW,
      )
      expect(publishRes.status).toBe(200)
      expect(publishRes.headers.get('Cache-Control')).toBe('no-store')
      expect(await publishRes.json()).toMatchObject({ id: 'brief-2027-01-04' })

      const stored = await readLatestDailyBrief(owner.store.database)
      expect(stored?.id).toBe('brief-2027-01-04')
      expect(stored?.model).toBe('gemini-4-neon-xhigh')

      const envWithBrowser: AppEnv = {
        ...owner.env,
        BROWSER: fakeBrowser({
          'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm':
            'Federal Open Market Committee decision scheduled for January 27, 2027.',
        }),
      }
      const curateRes = await handleOwnerWorkflowRequest(
        workflowRequest({
          action: 'curateCatalysts',
          submission: {
            additions: [{
              date: '2027-01-27',
              kind: 'regulatory',
              sourceUrl: 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm',
              symbol: 'SPY',
              timing: 'intraday',
              title: 'FOMC Rate Decision',
            }],
            auditedSymbols: ['SPY'],
            retirements: [],
          },
        }, owner.token),
        envWithBrowser,
        NOW,
      )
      expect(curateRes.status).toBe(200)
      expect(await curateRes.json()).toMatchObject({ addedCount: 1, auditedCount: 1 })

      const catalystsRes = await handleOwnerWorkflowRequest(
        workflowRequest({ action: 'readCatalysts', symbols: ['SPY'] }, owner.token),
        owner.env,
        NOW,
      )
      expect(catalystsRes.status).toBe(200)
      expect(await catalystsRes.json()).toMatchObject({
        catalysts: [{ date: '2027-01-27', symbol: 'SPY', title: 'FOMC Rate Decision' }],
      })

      const evidenceRes = await handleOwnerWorkflowRequest(
        workflowRequest({ action: 'readEvidence', symbols: ['SPY'] }, owner.token),
        owner.env,
        NOW,
      )
      expect(evidenceRes.status).toBe(200)
      expect(await evidenceRes.json()).toEqual({ evidence: [] })
    } finally {
      owner.store.close()
    }
  })
})
