import { z } from 'zod'

import {
  CATALYST_HORIZON_DAYS,
  CatalystKindSchema,
  CatalystTimingSchema,
  marketDate,
  MAX_CATALYST_DESCRIPTION_LENGTH,
  MAX_CATALYST_TITLE_LENGTH,
} from '../domain/catalyst'
import { EquitySymbolSchema } from '../domain/instrument'
import { IsoDateSchema } from '../domain/iso-date'
import { readBoundedJson } from './bounded-response'
import { type AppEnv } from './env'
import {
  bindCatalystCandidates,
  type CatalystCandidateBinding,
  type ResearchCatalystCandidate,
} from './research-catalyst-output'
import { type ReadPage, retainCitedPages } from './research-page-retention'
import { citedPageKey } from './research-url'
import { readStoredSecret } from './secrets'

/**
 * Gemini with Google Search grounding finds scheduled upcoming catalysts and returns one
 * structured JSON answer naming each event's direct public HTTPS page.
 *
 * Model output and provider grounding metadata are both untrusted: Google Search runs inside the
 * provider where this Worker cannot inspect what it saw. So an event is kept only when its date is
 * bound to a page this Worker read itself, in this run, through Cloudflare Browser Rendering
 * (`retainCitedPages`), by the same `bindCatalystCandidates` rules every member write faces.
 *
 * Ephemeral Google grounding redirect URLs (`vertexaisearch.cloud.google.com`) are refused at the
 * citation boundary: readers need durable publisher URLs, never temporary proxy links.
 */
export const GEMINI_CATALYST_MODEL = 'gemini-4-neon'
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models'
const MAX_GEMINI_RESPONSE_BYTES = 2 * 1024 * 1024
/**
 * How many distinct cited pages one search may open through Browser Rendering. A named cost
 * budget matching the prior Exa search bound: enough pages to surface real dated catalysts while
 * capping concurrent browser reads. Any distinct URL past this cap is left unread and reported as
 * refused rather than silently dropped.
 */
export const MAX_GEMINI_PAGES = 10
/**
 * A named budget on the untrusted events array (the response is already byte-bounded above). A
 * real answer lists a handful of dated events for one symbol; this leaves ample headroom while
 * refusing a runaway array before processing it.
 */
const MAX_GEMINI_EVENTS = 50
/**
 * Bounds the whole Gemini call, body included. Named budget shared with `CATALYST_RUN_BUDGET_MS`
 * so a hung search frees its symbol promptly rather than holding it for the daily refresh window.
 */
export const GEMINI_REQUEST_TIMEOUT_MS = 30_000

const GROUNDING_PROXY_HOST = 'vertexaisearch.cloud.google.com'

const GEMINI_OUTPUT_SCHEMA = {
  additionalProperties: false,
  properties: {
    events: {
      items: {
        additionalProperties: false,
        properties: {
          date: { description: 'Scheduled date, YYYY-MM-DD', type: 'string' },
          description: { type: 'string' },
          kind: { enum: CatalystKindSchema.options, type: 'string' },
          sourceUrl: {
            description: 'Direct public HTTPS URL of the publisher or investor-relations page stating the date (never a Google redirect URL)',
            type: 'string',
          },
          timing: { enum: CatalystTimingSchema.options, type: 'string' },
          title: { type: 'string' },
        },
        required: ['date', 'kind', 'title', 'sourceUrl'],
        type: 'object',
      },
      type: 'array',
    },
  },
  required: ['events'],
  type: 'object',
} as const

const GeminiResponseSchema = z.object({
  candidates: z.array(z.object({
    content: z.object({
      parts: z.array(z.object({
        text: z.string().optional(),
        thought: z.boolean().optional(),
        toolCall: z.object({ toolType: z.string().optional() }).optional(),
        toolResponse: z.object({ toolType: z.string().optional() }).optional(),
      })).optional(),
    }).optional(),
    groundingMetadata: z.object({
      groundingChunks: z.array(z.unknown()).optional(),
      webSearchQueries: z.array(z.string()).optional(),
    }).optional(),
  })).optional(),
})

const GeminiOutputSchema = z.object({
  events: z.array(z.unknown()).max(MAX_GEMINI_EVENTS),
})

const GeminiEventSchema = z.object({
  date: IsoDateSchema,
  description: z.string().min(1).max(MAX_CATALYST_DESCRIPTION_LENGTH).optional(),
  kind: CatalystKindSchema,
  sourceUrl: z.string().url(),
  timing: CatalystTimingSchema.optional(),
  title: z.string().min(1).max(MAX_CATALYST_TITLE_LENGTH),
})

function catalystPrompt(symbol: string, name: string, now: Date): string {
  return `Today is ${marketDate(now)}. Use Google Search to find scheduled upcoming catalysts for ${name} (${symbol}) `
    + `stock over the next ${CATALYST_HORIZON_DAYS} days: next earnings report date, investor day, product launch or event, `
    + 'regulatory or FDA decision date, clinical trial readout, conference presentation, or shareholder meeting. '
    + 'Report only events with a specific announced date, and give the direct public HTTPS publisher or investor-relations URL '
    + 'where that date appears (never a Google redirect URL). Return an empty events array if none are scheduled.'
}

type GeminiResponse = z.infer<typeof GeminiResponseSchema>

async function requestGeminiSearch(env: AppEnv, symbol: string, name: string, now: Date): Promise<GeminiResponse> {
  const apiKey = await readStoredSecret(env.GEMINI_API_KEY, 'GEMINI_API_KEY')
  const response = await fetch(`${GEMINI_API_BASE}/${GEMINI_CATALYST_MODEL}:generateContent`, {
    body: JSON.stringify({
      contents: [{ parts: [{ text: catalystPrompt(symbol, name, now) }], role: 'user' }],
      generationConfig: {
        responseJsonSchema: GEMINI_OUTPUT_SCHEMA,
        responseMimeType: 'application/json',
        // Low thinking keeps latency and cost tight on single-symbol extraction while leaving
        // verification to the Worker's own browser read.
        thinkingConfig: { thinkingLevel: 'low' },
      },
      // Gemini 4 records built-in Google Search calls as server-side tool invocations in `parts`
      // rather than always populating `groundingMetadata`, so expose them for our grounding check.
      toolConfig: { includeServerSideToolInvocations: true },
      tools: [{ googleSearch: {} }],
    }),
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    method: 'POST',
    signal: AbortSignal.timeout(GEMINI_REQUEST_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`GeminiSearchFailed:${response.status}`)
  return GeminiResponseSchema.parse(await readBoundedJson(response, MAX_GEMINI_RESPONSE_BYTES, 'GeminiSearch'))
}

function answerText(response: GeminiResponse): string | undefined {
  const parts = response.candidates?.[0]?.content?.parts
  if (!parts?.length) return undefined
  const text = parts
    .filter((part) => !part.thought && part.text !== undefined)
    .map((part) => part.text ?? '')
    .join('')
    .trim()
  return text.length ? text : undefined
}

function hasGoogleSearchGrounding(candidate: NonNullable<GeminiResponse['candidates']>[number] | undefined): boolean {
  const grounding = candidate?.groundingMetadata
  if (grounding?.webSearchQueries?.length || grounding?.groundingChunks?.length) return true
  const parts = candidate?.content?.parts ?? []
  return parts.some((part) => {
    const toolType = part.toolCall?.toolType ?? part.toolResponse?.toolType
    return toolType !== undefined && toolType.startsWith('GOOGLE_SEARCH')
  })
}

function isGroundingProxyUrl(url: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase() === GROUNDING_PROXY_HOST
  } catch {
    return false
  }
}

/**
 * One catalyst search for one symbol, bound by the same rules as every other producer of
 * model-authored dates: every event that survives names a direct public HTTPS page this Worker
 * read on this run, carries a date that page states, and falls inside the product's horizon.
 * Everything else is reported as rejected rather than stored.
 */
export async function runGeminiCatalystSearch(
  env: AppEnv,
  untrustedSymbol: string,
  name: string,
  now = new Date(),
): Promise<CatalystCandidateBinding> {
  const symbol = EquitySymbolSchema.parse(untrustedSymbol)
  // Without page reading nothing can be bound, so the search is not bought. Throwing records the
  // run as failed; returning an empty binding would record a complete search that found nothing
  // and hold the symbol for the whole refresh window.
  const browser = env.BROWSER
  if (!browser) throw new Error('CatalystSearch:page-reading-unavailable')
  const payload = await requestGeminiSearch(env, symbol, name, now)
  const rawText = answerText(payload)
  if (!rawText) throw new Error('GeminiOutputMissing')

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawText)
  } catch {
    throw new Error('GeminiOutputInvalidJson')
  }
  const { events } = GeminiOutputSchema.parse(parsedJson)

  // Verify Google Search actually grounded the answer rather than returning an ungrounded guess
  // from training weights. An empty event list still needs a real search query behind it before
  // holding the symbol for the daily refresh window as "searched, empty".
  if (!hasGoogleSearchGrounding(payload.candidates?.[0])) throw new Error('GeminiSearchUngrounded')

  const refused: string[] = []
  const cited: { candidate: ResearchCatalystCandidate; number: number; sourceUrl: string }[] = []
  for (const [index, untrusted] of events.entries()) {
    const parsed = GeminiEventSchema.safeParse(untrusted)
    if (!parsed.success) {
      refused.push(`catalyst ${index + 1}: ${parsed.error.issues[0]?.message ?? 'malformed'}`)
      continue
    }
    const event = parsed.data
    const sourceUrl = citedPageKey(event.sourceUrl)
    if (sourceUrl === undefined || isGroundingProxyUrl(sourceUrl)) {
      refused.push(`catalyst ${index + 1}: source is not a citable https page address`)
      continue
    }
    cited.push({
      candidate: {
        date: event.date,
        description: event.description ?? null,
        kind: event.kind,
        sourceIndex: 0,
        symbol,
        timing: event.timing ?? 'unknown',
        title: event.title,
      },
      number: index + 1,
      sourceUrl,
    })
  }

  // Read at most `MAX_GEMINI_PAGES` distinct cited pages concurrently through Browser Rendering.
  // Any distinct URL beyond the cap stays unread so `bindCatalystCandidates` refuses those events
  // visibly as unread rather than silently dropping them.
  const toRead = [...new Set(cited.map(({ sourceUrl }) => sourceUrl))].slice(0, MAX_GEMINI_PAGES)
  const pages = new Map<string, ReadPage>()
  const unopened = new Set<string>()
  const reads = await Promise.all(toRead.map(async (key) => ({
    key,
    read: await retainCitedPages(browser, [{ sourceUrl: key }], [0]),
  })))
  for (const { key, read } of reads) {
    const page = read.retained.get(key)
    if (page === undefined) unopened.add(key)
    else pages.set(key, page)
  }

  const candidates: ResearchCatalystCandidate[] = []
  const sources: { sourceUrl: string }[] = []
  const candidateNumbers: number[] = []
  for (const { candidate, number, sourceUrl } of cited) {
    if (unopened.has(sourceUrl)) {
      refused.push(`catalyst ${number}: page did not open: ${sourceUrl}`)
      continue
    }
    candidates.push({ ...candidate, sourceIndex: sources.length })
    sources.push({ sourceUrl })
    candidateNumbers.push(number)
  }
  const binding = bindCatalystCandidates(candidates, sources, pages, now, 'gemini', candidateNumbers)
  return { catalysts: binding.catalysts, rejected: [...refused, ...binding.rejected] }
}
