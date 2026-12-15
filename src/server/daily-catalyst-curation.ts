import { z } from 'zod'

import {
  CatalystKindSchema,
  CatalystTimingSchema,
  marketDate,
  MAX_CATALYST_DESCRIPTION_LENGTH,
  MAX_CATALYST_TITLE_LENGTH,
  MAX_CATALYSTS_PER_SYMBOL,
} from '../domain/catalyst'
import { MAX_CITED_SOURCE_URL_LENGTH } from '../domain/https-url'
import { EquitySymbolSchema } from '../domain/instrument'
import { CallerVisibleError } from './caller-visible-error'
import { CURRENT_CATALYSTS, persistResearchCatalysts } from './catalysts'
import { type AppEnv } from './env'
import {
  bindCatalystCandidates,
  type ResearchCatalystCandidate,
} from './research-catalyst-output'
import { type ReadPage, retainCitedPages } from './research-page-retention'
import { citedPageKey } from './research-url'

/*
 * Daily catalyst curation over the private `BriefPublisher` service binding from spicy-workflow.
 *
 * Every trust boundary stays intact:
 * - Model-authored additions are untrusted. This Worker re-reads each cited HTTPS page itself via
 *   Browser Rendering (`retainCitedPages`) and refuses any catalyst whose date does not appear in
 *   the retained text, falls outside the horizon, or cites a private/social/grounding-proxy host.
 * - Retirements are soft (`retired_at` + `retired_reason`) so provenance remains in D1, and
 *   broker-owned `tastytrade` rows can never be retired by the model.
 * - Per-symbol audit timestamps advance the stale-watchlist rotation cleanly even when a ticker
 *   needs no additions or retirements.
 */

/** One daily DD run researches up to a few dozen symbols; cap curation reads to that envelope. */
const MAX_CURATION_READ_SYMBOLS = 50
/** Daily post-DD stale-watchlist sweep budget (weekly macro SPY/QQQ + stale watchlist names). */
const MAX_STALE_WATCHLIST_LIMIT = 8
const DEFAULT_STALE_WATCHLIST_LIMIT = 6
/** Macro benchmark (`SPY`) refreshes its FOMC/CPI/jobs calendar once per week. */
const MACRO_REFRESH_INTERVAL_DAYS = 7
const MACRO_BENCHMARK_SYMBOLS = ['SPY'] as const

const MAX_CURATION_ADDITIONS = 30
const MAX_CURATION_RETIREMENTS = 30
const MAX_AUDITED_SYMBOLS = 50
/** Browser Rendering page-read budget and concurrent-session bound for one daily curation batch. */
const MAX_CURATION_PAGES = 20
const MAX_CONCURRENT_CURATION_PAGES = 4
/** Matches the `catalysts.retired_reason` CHECK in migration 0061. */
const MAX_RETIREMENT_REASON_LENGTH = 240

/** Private discovery forums, social networks, and temporary search proxies never enter public citations. */
const DISALLOWED_CITATION_HOSTS = [
  'vertexaisearch.cloud.google.com',
  'reddit.com',
  'redd.it',
  'x.com',
  'twitter.com',
  'discord.gg',
] as const

const SingleLineReasonSchema = z.string()
  .max(MAX_RETIREMENT_REASON_LENGTH)
  .regex(/\S/, 'blank')
  .regex(/^\P{Cc}*$/u, 'control character')

const CatalystCurationItemSchema = z.object({
  confidence: z.enum(['confirmed', 'estimated']),
  date: z.string(),
  description: z.string().nullable(),
  id: z.string(),
  kind: CatalystKindSchema,
  retirable: z.boolean(),
  sourceUrl: z.string(),
  symbol: EquitySymbolSchema,
  timing: CatalystTimingSchema,
  title: z.string(),
  updatedAt: z.string(),
})

export type CatalystCurationItem = z.infer<typeof CatalystCurationItemSchema>

export type StaleWatchlistCandidate = {
  catalysts: CatalystCurationItem[]
  name: string
  symbol: string
}

const DailyCatalystAdditionSchema = z.strictObject({
  date: z.string().min(1).max(32),
  description: z.string().min(1).max(MAX_CATALYST_DESCRIPTION_LENGTH).nullable().optional(),
  kind: CatalystKindSchema,
  sourceUrl: z.string().min(1).max(MAX_CITED_SOURCE_URL_LENGTH),
  symbol: EquitySymbolSchema,
  timing: CatalystTimingSchema.optional(),
  title: z.string().min(1).max(MAX_CATALYST_TITLE_LENGTH),
})

const DailyCatalystRetirementSchema = z.strictObject({
  id: z.string().min(1).max(200),
  reason: SingleLineReasonSchema,
})

export const DailyCatalystCurationSubmissionSchema = z.strictObject({
  additions: z.array(DailyCatalystAdditionSchema).max(MAX_CURATION_ADDITIONS).optional(),
  auditedSymbols: z.array(EquitySymbolSchema).max(MAX_AUDITED_SYMBOLS).optional(),
  retirements: z.array(DailyCatalystRetirementSchema).max(MAX_CURATION_RETIREMENTS).optional(),
})

export type DailyCatalystCurationSubmission = z.infer<typeof DailyCatalystCurationSubmissionSchema>

export type DailyCatalystCurationResult = {
  addedCount: number
  addedIds: string[]
  auditedCount: number
  rejectedAdditions: string[]
  rejectedRetirements: string[]
  retiredCount: number
  retiredIds: string[]
}

const CurationReadRowSchema = z.object({
  confidence: z.enum(['confirmed', 'estimated']),
  date: z.string(),
  description: z.string().nullable(),
  id: z.string(),
  kind: CatalystKindSchema,
  source_provider: z.string(),
  sourceUrl: z.string(),
  symbol: EquitySymbolSchema,
  timing: CatalystTimingSchema,
  title: z.string(),
  updatedAt: z.string(),
})

const CURATION_READ_QUERY =
  `SELECT id, source_provider, symbol, kind, title, description, event_date AS date, timing,
          confidence, source_url AS "sourceUrl", updated_at AS "updatedAt"
     FROM (
       SELECT *, DENSE_RANK() OVER (PARTITION BY symbol ORDER BY event_date ASC, kind ASC) AS nearest
         FROM ${CURRENT_CATALYSTS}
         WHERE event_date >= ? AND symbol IN (SELECT value FROM json_each(?))
     )
     WHERE nearest <= ?
     ORDER BY symbol ASC, date ASC, id ASC`

function database(env: AppEnv): D1Database {
  if (!env.DB) throw new CallerVisibleError('CatalystStoreUnavailable')
  return env.DB
}

function isDisallowedCitationHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return DISALLOWED_CITATION_HOSTS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`))
  } catch {
    return true
  }
}

/** Read current upcoming site catalysts for a batch of symbols, marking which rows are retirable. */
export async function readCatalystsForCuration(
  env: AppEnv,
  untrustedSymbols: readonly string[],
  now = new Date(),
): Promise<CatalystCurationItem[]> {
  const db = database(env)
  const symbols = [...new Set(z.array(EquitySymbolSchema).max(MAX_CURATION_READ_SYMBOLS).parse(untrustedSymbols))]
  if (!symbols.length) return []
  const result = await db.prepare(CURATION_READ_QUERY)
    .bind(marketDate(now), JSON.stringify(symbols), MAX_CATALYSTS_PER_SYMBOL).all()
  return CurationReadRowSchema.array().parse(result.results ?? []).map((row) => CatalystCurationItemSchema.parse({
    confidence: row.confidence,
    date: row.date,
    description: row.description,
    id: row.id,
    kind: row.kind,
    retirable: row.source_provider !== 'tastytrade',
    sourceUrl: row.sourceUrl,
    symbol: row.symbol,
    timing: row.timing,
    title: row.title,
    updatedAt: row.updatedAt,
  }))
}

const StaleOptionsSchema = z.strictObject({
  excludeSymbols: z.array(EquitySymbolSchema).max(MAX_CURATION_READ_SYMBOLS).optional(),
  limit: z.number().int().min(1).max(MAX_STALE_WATCHLIST_LIMIT).optional(),
})

const StaleCandidateRowSchema = z.object({
  name: z.string().nullable(),
  symbol: EquitySymbolSchema,
})

/**
 * Pick stale high-priority watchlist symbols (plus SPY weekly for macro FOMC/CPI/jobs dates)
 * for the post-DD curation pass, returning each symbol alongside its current site catalysts.
 */
export async function selectStaleWatchlistForCuration(
  env: AppEnv,
  untrustedOptions: { excludeSymbols?: readonly string[]; limit?: number } = {},
  now = new Date(),
): Promise<StaleWatchlistCandidate[]> {
  const db = database(env)
  const options = StaleOptionsSchema.parse(untrustedOptions)
  const exclude = [...new Set(options.excludeSymbols ?? [])]
  const limit = options.limit ?? DEFAULT_STALE_WATCHLIST_LIMIT
  const today = marketDate(now)
  const macroStaleCutoff = new Date(now.getTime() - MACRO_REFRESH_INTERVAL_DAYS * 86_400_000).toISOString()

  const result = await db.prepare(
    `SELECT w.symbol, COALESCE(c.description, c.short_description, w.symbol) AS name
       FROM internal_watchlist_items w
       LEFT JOIN instrument_catalog c ON c.symbol = w.symbol
       LEFT JOIN daily_catalyst_audits a ON a.symbol = w.symbol
      WHERE (c.symbol IS NULL OR c.active = 1)
        AND w.symbol NOT IN (SELECT value FROM json_each(?))
      ORDER BY
        CASE
          WHEN w.symbol IN (${MACRO_BENCHMARK_SYMBOLS.map(() => '?').join(', ')})
               AND COALESCE(a.audited_at, '') <= ? THEN 0
          WHEN COALESCE(a.audited_at, '') <= ?
               AND EXISTS (
                 SELECT 1 FROM upcoming_catalysts u
                  WHERE u.symbol = w.symbol AND u.event_date >= ?
                  GROUP BY u.event_date HAVING COUNT(*) > 1
               ) THEN 1
          ELSE 2
        END ASC,
        MAX(
          COALESCE(a.audited_at, ''),
          COALESCE((SELECT MAX(r.ran_at) FROM catalyst_runs r WHERE r.symbol = w.symbol AND r.status = 'complete'), '')
        ) ASC,
        CASE w.origin
          WHEN 'owner' THEN 0
          WHEN 'trade-intent' THEN 1
          WHEN 'position-sync' THEN 1
          WHEN 'scheduled-research' THEN 1
          WHEN 'agent-discussion' THEN 2
          WHEN 'tastytrade-seed' THEN 3
          WHEN 'visitor-search' THEN 4
          ELSE 5
        END ASC,
        w.symbol ASC
      LIMIT ?`,
  ).bind(
    JSON.stringify(exclude),
    ...MACRO_BENCHMARK_SYMBOLS,
    macroStaleCutoff,
    macroStaleCutoff,
    today,
    limit,
  ).all()

  const selected = StaleCandidateRowSchema.array().parse(result.results ?? [])
  if (!selected.length) return []
  const catalysts = await readCatalystsForCuration(env, selected.map((row) => row.symbol), now)
  const bySymbol = new Map<string, CatalystCurationItem[]>()
  for (const item of catalysts) {
    const list = bySymbol.get(item.symbol) ?? []
    list.push(item)
    bySymbol.set(item.symbol, list)
  }
  return selected.map((row) => ({
    catalysts: bySymbol.get(row.symbol) ?? [],
    name: row.name ?? row.symbol,
    symbol: row.symbol,
  }))
}

const RetirementLookupSchema = z.object({
  id: z.string(),
  retired_at: z.string().nullable(),
  source_provider: z.string(),
})

/**
 * Apply daily catalyst additions (each verified against a page this Worker re-reads itself) and
 * soft retirements of stale/duplicate/cancelled research rows, then record audit timestamps.
 */
export async function applyDailyCatalystCuration(
  env: AppEnv,
  untrustedSubmission: DailyCatalystCurationSubmission,
  now = new Date(),
): Promise<DailyCatalystCurationResult> {
  const db = database(env)
  const submission = DailyCatalystCurationSubmissionSchema.parse(untrustedSubmission)
  const additions = submission.additions ?? []
  const retirements = submission.retirements ?? []
  const auditedSymbols = [...new Set(submission.auditedSymbols ?? [])]

  const rejectedAdditions: string[] = []
  let addedIds: string[] = []

  if (additions.length > 0) {
    const browser = env.BROWSER
    if (!browser) throw new CallerVisibleError('CatalystCuration:page-reading-unavailable')

    const cited: Array<{ candidate: ResearchCatalystCandidate; number: number; sourceUrl: string }> = []
    for (const [index, entry] of additions.entries()) {
      const number = index + 1
      const sourceUrl = citedPageKey(entry.sourceUrl)
      if (sourceUrl === undefined || isDisallowedCitationHost(sourceUrl)) {
        rejectedAdditions.push(`catalyst ${number}: source is not a citable public https page address`)
        continue
      }
      cited.push({
        candidate: {
          date: entry.date,
          description: entry.description ?? null,
          kind: entry.kind,
          sourceIndex: 0,
          symbol: entry.symbol,
          timing: entry.timing ?? 'unknown',
          title: entry.title,
        },
        number,
        sourceUrl,
      })
    }

    const toRead = [...new Set(cited.map(({ sourceUrl }) => sourceUrl))].slice(0, MAX_CURATION_PAGES)
    const pages = new Map<string, ReadPage>()
    const unopened = new Set<string>()
    let nextRead = 0
    await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_CURATION_PAGES, toRead.length) }, async () => {
      while (nextRead < toRead.length) {
        const key = toRead[nextRead++]
        if (key === undefined) break
        const read = await retainCitedPages(browser, [{ sourceUrl: key }], [0])
        const page = read.retained.get(key)
        if (page === undefined) unopened.add(key)
        else pages.set(key, page)
      }
    }))

    const candidates: ResearchCatalystCandidate[] = []
    const sources: Array<{ sourceUrl: string }> = []
    const candidateNumbers: number[] = []
    for (const { candidate, number, sourceUrl } of cited) {
      if (unopened.has(sourceUrl)) {
        rejectedAdditions.push(`catalyst ${number}: page did not open: ${sourceUrl}`)
        continue
      }
      candidates.push({ ...candidate, sourceIndex: sources.length })
      sources.push({ sourceUrl })
      candidateNumbers.push(number)
    }

    const binding = bindCatalystCandidates(candidates, sources, pages, now, 'daily-research', candidateNumbers)
    rejectedAdditions.push(...binding.rejected)
    if (binding.catalysts.length > 0) {
      await persistResearchCatalysts(env, 'daily-research', binding.catalysts, now)
      addedIds = binding.catalysts.map((catalyst) => catalyst.id)
    }
  }

  const retiredIds: string[] = []
  const rejectedRetirements: string[] = []
  const seenRetireIds = new Set<string>()
  const retirementStatements: D1PreparedStatement[] = []
  const instant = now.toISOString()

  const uniqueRetireIds = [...new Set(retirements.map((entry) => entry.id))]
  const existingById = new Map<string, z.infer<typeof RetirementLookupSchema>>()
  if (uniqueRetireIds.length > 0) {
    const lookup = await db.prepare(
      `SELECT id, source_provider, retired_at
         FROM catalysts
        WHERE id IN (SELECT value FROM json_each(?))`,
    ).bind(JSON.stringify(uniqueRetireIds)).all()
    for (const row of RetirementLookupSchema.array().parse(lookup.results ?? [])) {
      existingById.set(row.id, row)
    }
  }

  for (const entry of retirements) {
    if (seenRetireIds.has(entry.id)) {
      rejectedRetirements.push(`${entry.id}: duplicate retirement`)
      continue
    }
    seenRetireIds.add(entry.id)
    const row = existingById.get(entry.id)
    if (!row) {
      rejectedRetirements.push(`${entry.id}: not found`)
      continue
    }
    if (row.source_provider === 'tastytrade') {
      rejectedRetirements.push(`${entry.id}: broker-managed rows cannot be retired`)
      continue
    }
    if (row.retired_at !== null) {
      rejectedRetirements.push(`${entry.id}: already retired`)
      continue
    }
    retirementStatements.push(db.prepare(
      `UPDATE catalysts
          SET retired_at = ?, retired_reason = ?
        WHERE id = ? AND source_provider != 'tastytrade' AND retired_at IS NULL`,
    ).bind(instant, entry.reason, entry.id))
    retiredIds.push(entry.id)
  }

  const auditStatements = auditedSymbols.map((symbol) => db.prepare(
    `INSERT INTO daily_catalyst_audits (symbol, audited_at)
     VALUES (?, ?)
     ON CONFLICT(symbol) DO UPDATE SET audited_at = excluded.audited_at`,
  ).bind(symbol, instant))

  const mutations = [...retirementStatements, ...auditStatements]
  if (mutations.length > 0) await db.batch(mutations)

  console.info(JSON.stringify({
    addedCount: addedIds.length,
    auditedCount: auditedSymbols.length,
    event: 'DailyCatalystCurationApplied',
    rejectedAdditionCount: rejectedAdditions.length,
    rejectedRetirementCount: rejectedRetirements.length,
    retiredCount: retiredIds.length,
  }))

  return {
    addedCount: addedIds.length,
    addedIds,
    auditedCount: auditedSymbols.length,
    rejectedAdditions,
    rejectedRetirements,
    retiredCount: retiredIds.length,
    retiredIds,
  }
}
