import { describe, expect, it, vi } from 'vitest'

import { CATALYST_HORIZON_DAYS } from '../src/domain/catalyst'
import {
  GEMINI_CATALYST_MODEL,
  MAX_GEMINI_PAGES,
  runGeminiCatalystSearch,
} from '../src/server/catalyst-research-gemini'
import { MAX_PAGE_MARKDOWN_CHARS } from '../src/server/research-page-retention'
import { pagesBrowser } from './fake-browser'

const NOW = new Date('2026-09-01T13:00:00.000Z')
const geminiKey: SecretsStoreSecret = { get: async () => 'gemini-key' }
const IR_PAGE = 'https://ir.bloomenergy.com/events'

function envWith(pages: Readonly<Record<string, string>> = { [IR_PAGE]: page('2026-10-14') }) {
  const browser = pagesBrowser(pages)
  return { browser, env: { BROWSER: browser, GEMINI_API_KEY: geminiKey } }
}
const { env } = envWith()

type GeminiEventFixture = {
  date: string
  description?: string
  kind: string
  sourceUrl: string
  timing?: string
  title: string
}

function page(date: string): string {
  return `Bloom Energy said the investor day is scheduled for ${date} at its headquarters.`
}

function geminiResponse(events: readonly GeminiEventFixture[], grounded = true) {
  const content = {
    parts: [
      { text: 'checking bloom energy investor calendar', thought: true },
      { text: JSON.stringify({ events }) },
    ],
  }
  const candidate = grounded
    ? { content, groundingMetadata: { webSearchQueries: ['Bloom Energy BE upcoming catalysts'] } }
    : { content }
  return Response.json({ candidates: [candidate] })
}

function stubGemini(response: Response) {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => response)
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const investorDay = {
  date: '2026-10-14',
  description: 'Bloom hosts analysts and issues multi-year targets.',
  kind: 'investor-event',
  sourceUrl: IR_PAGE,
  timing: 'intraday',
  title: 'Bloom Energy investor day',
}

describe('gemini catalyst search', () => {
  it('records a dated event its cited page states, and asks Gemini for one grounded structured search', async () => {
    const fetchMock = stubGemini(geminiResponse([investorDay]))

    const run = await runGeminiCatalystSearch(env, 'BE', 'Bloom Energy Corporation', NOW)

    expect(run.catalysts).toEqual([{
      confidence: 'estimated',
      date: '2026-10-14',
      description: 'Bloom hosts analysts and issues multi-year targets.',
      id: 'gemini:BE:investor-event:2026-10-14',
      kind: 'investor-event',
      source: 'Gemini search · ir.bloomenergy.com',
      sourceUrl: IR_PAGE,
      symbol: 'BE',
      timing: 'intraday',
      title: 'Bloom Energy investor day',
      updatedAt: NOW.toISOString(),
    }])
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_CATALYST_MODEL}:generateContent`)
    expect(init.headers).toMatchObject({ 'x-goog-api-key': 'gemini-key' })
    const body = JSON.parse(String(init.body))
    expect(body.tools).toEqual([{ googleSearch: {} }])
    expect(body.toolConfig).toEqual({ includeServerSideToolInvocations: true })
    expect(body.generationConfig).toMatchObject({
      responseMimeType: 'application/json',
      thinkingConfig: { thinkingLevel: 'low' },
    })
    expect(Object.keys(body.generationConfig.responseJsonSchema.properties.events.items.properties)).not.toContain('confidence')
    expect(body.contents[0].parts[0].text).toContain('Bloom Energy Corporation (BE)')
    expect(body.contents[0].parts[0].text).toContain(`over the next ${CATALYST_HORIZON_DAYS} days`)
  })

  it('accepts server-side GOOGLE_SEARCH_WEB tool invocations as grounding proof', async () => {
    stubGemini(Response.json({
      candidates: [{
        content: {
          parts: [
            { toolCall: { args: { queries: ['Bloom Energy upcoming catalysts'] }, id: 's1', toolType: 'GOOGLE_SEARCH_WEB' } },
            { toolResponse: { id: 's1', response: {}, toolType: 'GOOGLE_SEARCH_WEB' } },
            { text: JSON.stringify({ events: [investorDay] }) },
          ],
        },
      }],
    }))

    const run = await runGeminiCatalystSearch(env, 'BE', 'Bloom Energy Corporation', NOW)

    expect(run.catalysts).toHaveLength(1)
    expect(run.catalysts[0]?.date).toBe('2026-10-14')
  })

  it('keeps a date its source page words without the year, inside the horizon', async () => {
    stubGemini(geminiResponse([{ ...investorDay, date: '2026-09-01' }]))

    await expect(runGeminiCatalystSearch(envWith({ [IR_PAGE]: 'Bloom will hold its call on Sept. 1.' }).env, 'BE', 'Bloom Energy', NOW))
      .resolves.toMatchObject({ catalysts: [{ date: '2026-09-01' }] })
  })

  it('drops an event its source page does not state', async () => {
    stubGemini(geminiResponse([{ ...investorDay, date: '2026-11-20' }]))

    const run = await runGeminiCatalystSearch(env, 'BE', 'Bloom Energy', NOW)

    expect(run.catalysts).toEqual([])
    expect(run.rejected).toEqual(['catalyst 1: 2026-11-20 does not appear on its source page'])
  })

  it('refuses ephemeral Google grounding redirect URLs and non-citable URLs', async () => {
    stubGemini(geminiResponse([
      { ...investorDay, sourceUrl: 'https://ir.bloomenergy.com/events?utm_source=google#calendar' },
      { ...investorDay, date: '2026-10-15', sourceUrl: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc' },
      { ...investorDay, date: '2026-10-16', sourceUrl: 'http://ir.bloomenergy.com/events' },
    ]))
    const { browser, env } = envWith()

    const run = await runGeminiCatalystSearch(env, 'BE', 'Bloom Energy', NOW)

    expect(run.catalysts.map((catalyst) => catalyst.sourceUrl)).toEqual([IR_PAGE])
    expect(browser.reads).toEqual([IR_PAGE])
    expect(run.rejected).toEqual([
      'catalyst 2: source is not a citable https page address',
      'catalyst 3: source is not a citable https page address',
    ])
  })

  it('bounds browser reads to MAX_GEMINI_PAGES and reports pages past the cap as unread', async () => {
    const pages: Record<string, string> = {}
    const events: GeminiEventFixture[] = []
    for (let i = 0; i < MAX_GEMINI_PAGES + 1; i += 1) {
      const url = `https://ir.bloomenergy.com/event-${i}`
      const date = `2026-10-${String(10 + i).padStart(2, '0')}`
      pages[url] = page(date)
      events.push({ ...investorDay, date, sourceUrl: url })
    }
    stubGemini(geminiResponse(events))
    const { browser, env } = envWith(pages)

    const run = await runGeminiCatalystSearch(env, 'BE', 'Bloom Energy', NOW)

    expect(browser.reads).toHaveLength(MAX_GEMINI_PAGES)
    expect(run.catalysts).toHaveLength(MAX_GEMINI_PAGES)
    expect(run.rejected).toEqual([`catalyst ${MAX_GEMINI_PAGES + 1}: source was not read this run`])
  })

  it('says a date may sit past what its own browser read cut off', async () => {
    const cut = 'Bloom Energy investor relations calendar. '.padEnd(MAX_PAGE_MARKDOWN_CHARS + 1, 'x')
    stubGemini(geminiResponse([investorDay]))

    const run = await runGeminiCatalystSearch(envWith({ [IR_PAGE]: cut }).env, 'BE', 'Bloom Energy', NOW)

    expect(run.catalysts).toEqual([])
    expect(run.rejected).toEqual([`catalyst 1: 2026-10-14 not found in a read cut at ${MAX_PAGE_MARKDOWN_CHARS} characters of its source page`])
  })

  it('refuses the events of a page that will not open, and binds the rest', async () => {
    const other = 'https://www.bloomenergy.com/news'
    stubGemini(geminiResponse([
      { ...investorDay, sourceUrl: other },
      investorDay,
      { ...investorDay, date: '2026-10-15', sourceUrl: other },
    ]))
    const { browser, env } = envWith()

    const run = await runGeminiCatalystSearch(env, 'BE', 'Bloom Energy', NOW)

    expect(run.catalysts.map((catalyst) => catalyst.id)).toEqual(['gemini:BE:investor-event:2026-10-14'])
    expect(run.rejected).toEqual([
      `catalyst 1: page did not open: ${other}`,
      `catalyst 3: page did not open: ${other}`,
    ])
    expect([...browser.reads].sort()).toEqual([IR_PAGE, other].sort())
  })

  it('buys no search when it has no browser to bind the answer with', async () => {
    const fetchMock = stubGemini(geminiResponse([investorDay]))

    await expect(runGeminiCatalystSearch({ GEMINI_API_KEY: geminiKey }, 'BE', 'Bloom Energy', NOW))
      .rejects.toThrow('CatalystSearch:page-reading-unavailable')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fails an ungrounded answer rather than holding the symbol as searched and empty', async () => {
    stubGemini(geminiResponse([], false))

    await expect(runGeminiCatalystSearch(env, 'BE', 'Bloom Energy', NOW)).rejects.toThrow('GeminiSearchUngrounded')
  })

  it('fails a search that synthesized nothing rather than reading it as an empty one', async () => {
    stubGemini(Response.json({ candidates: [{}] }))

    await expect(runGeminiCatalystSearch(env, 'BE', 'Bloom Energy', NOW)).rejects.toThrow('GeminiOutputMissing')
  })

  it('reads a grounded empty synthesis as a search that found nothing', async () => {
    stubGemini(geminiResponse([]))

    await expect(runGeminiCatalystSearch(env, 'BE', 'Bloom Energy', NOW)).resolves.toEqual({ catalysts: [], rejected: [] })
  })

  it('fails loudly when Gemini refuses the request', async () => {
    stubGemini(new Response('', { status: 429 }))

    await expect(runGeminiCatalystSearch(env, 'BE', 'Bloom Energy', NOW)).rejects.toThrow('GeminiSearchFailed:429')
  })
})
