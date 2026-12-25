import { type AgentTool } from '../domain/agent-tool'
import { z } from 'zod'

import { CATALYST_HORIZON_DAYS, CatalystSchema, distinctCatalysts, marketDate, type Catalyst } from '../domain/catalyst'
import { EquitySymbolSchema, ModelTextEquitySymbolType } from '../domain/instrument'
import { tickerSymbolsArgument } from './ticker-arguments'
import { dailyBriefReadResult, READ_DAILY_BRIEF, type DailyBriefReadResult } from '../domain/daily-brief-tool'
import { addDays, IsoDateType, isValidIsoDate } from '../domain/iso-date'
import { THESIS_STATUSES, ThesisSlugSchema } from '../domain/thesis'
import { type AppEnv } from './env'
import { textResult } from './agent-tool-result'
import { CATALYST_PROVIDER, CATALYST_RUN_BUDGET_MS } from './catalyst-refresh'
import { CALENDAR_EVENT_RANK, CATALYST_COLUMNS, CURRENT_CATALYSTS } from './catalysts'
import { readDailyBriefBefore, readLatestDailyBrief } from './daily-brief-store'
import { CallerVisibleError } from './caller-visible-error'
import { queryTheses } from './thesis-store'

// The row ceiling is a model-context budget and is observable through `truncated`; it counts
// events, each one row once folded. The symbol list rides as one JSON parameter (`json_each`), so
// arbitrary watchlists are queried cleanly without hitting D1's bound-parameter ceiling. The
// horizon is the research producers' own: each refuses an event past `CATALYST_HORIZON_DAYS` at
// its write boundary, so an omitted horizon asks for every row they could have written. The
// broker's earnings feed is the exception -- it is stored as reported, with no horizon check
// (catalysts.ts) -- so a wider read could return an earnings row this one leaves out; a next
// quarterly report falls well inside the window, so that row is rare and far off. The agent can
// narrow the horizon for a follow-up.
/**
 * Measured, not guessed: a stored row with its title, description and source URL serializes to
 * roughly 350 characters, so sixty rows is about 21,000 characters -- some 5,000 tokens of the
 * caller's turn, which is what one read of a shared calendar is worth. A hundred rows was two
 * and a half times that for the same twenty symbols, and the events past the sixtieth are the
 * furthest out and least actionable. `truncated` still says when the horizon held more.
 */
const MAX_CATALYSTS = 60

/** A calendar row with its event's place in the read, which decides the cut and nothing else. */
const RankedCatalystSchema = CatalystSchema.extend({ nearest: z.number().int().positive() })

const CatalystReadParameters = z.strictObject({
  horizonDays: z.number().int().min(1).max(CATALYST_HORIZON_DAYS)
    .describe(`Calendar days ahead; default and maximum ${CATALYST_HORIZON_DAYS}.`)
    .optional(),
  symbols: z.array(ModelTextEquitySymbolType).min(1),
})

/**
 * What the agent is handed is a projection of the stored row, not the row: a catalyst `id` is
 * `<producer>:<symbol>:<kind>:<date>`, every part of which is already a field beside it, and no
 * tool on this surface accepts one as input -- so it is roughly fifty characters per row that
 * buys the reader nothing. The domain `CatalystSchema` keeps `id`, because the website orders,
 * de-duplicates and links by it; only this projection drops it.
 */
type AgentCatalyst = Omit<Catalyst, 'id'>

function agentCatalyst(catalyst: Catalyst): AgentCatalyst {
  const { id: _id, ...row } = catalyst
  return row
}

/**
 * Where the site's own catalyst search stands for one requested symbol, read from its receipt in
 * `catalyst_runs`. An empty calendar means nothing on its own: a name nobody has looked at has no
 * receipt (`unsearched`), and a name whose search came back empty has a `complete` one. `failed`
 * is a search that bound nothing, so its calendar is still unknown; `running` is a claimed search
 * still inside its run budget. A `running` receipt past that budget is a run that died mid-flight,
 * and only a new claim rewrites it, so it reads as `failed` here rather than as a search in flight.
 *
 * Only the state and the instant cross this boundary. The receipt's `detail` is a failure note
 * written for the owner's eyes and never leaves the server, and nothing here is per-caller, so the
 * same answer is safe for every tier that can call the tool.
 */
type CatalystSearchState =
  | { state: 'unsearched'; symbol: string }
  | { ranAt: string; state: 'complete' | 'failed' | 'running'; symbol: string }

const CatalystRunRowSchema = z.object({
  ranAt: z.string().datetime(),
  state: z.enum(['complete', 'failed', 'running']),
  symbol: z.string(),
})

type CatalystReadResult = {
  catalysts: AgentCatalyst[]
  fetchedAt: string
  horizonDays: number
  /** One entry per requested symbol, in the order of `symbols`. */
  searches: CatalystSearchState[]
  source: 'spice-catalyst-store'
  symbols: string[]
  truncated: boolean
}

const BriefReadParameters = z.strictObject({
  before: IsoDateType.describe(READ_DAILY_BRIEF.beforeDescription).optional(),
})

const ThesesReadParameters = z.strictObject({
  slug: ThesisSlugSchema.describe('One thesis slug, e.g. chwy-2026-12-17.').optional(),
  status: z.enum([...THESIS_STATUSES, 'all'])
    .describe('Filter by lifecycle status: active (default), closed, expired, or all.')
    .optional(),
  symbol: ModelTextEquitySymbolType.describe('Filter theses and watching setups to one equity ticker.').optional(),
})

export async function readThesesState(
  env: AppEnv,
  params: z.infer<typeof ThesesReadParameters>,
) {
  if (!env.DB) throw new CallerVisibleError('Theses are unavailable.')
  const symbol = params.symbol ? tickerSymbolsArgument([params.symbol])[0] : undefined
  const status = params.slug ? undefined : (params.status ?? 'active')
  const { theses, watching } = await queryTheses(env.DB, {
    slug: params.slug,
    status,
    symbol,
  })
  return {
    fetchedAt: new Date().toISOString(),
    source: 'spice-thesis-store' as const,
    theses,
    watching,
  }
}

/** The standing brief, or with `before` the archive neighbour the site's previous-brief link opens. */
export async function readDailyBriefState(env: AppEnv, before?: string): Promise<DailyBriefReadResult> {
  if (!env.DB) throw new CallerVisibleError('Daily brief is unavailable.')
  // The pattern admits 2026-02-30; the archive route refuses it, and so does this.
  if (before !== undefined && !isValidIsoDate(before)) throw new CallerVisibleError('Brief date is invalid.')
  const brief = before === undefined ? await readLatestDailyBrief(env.DB) : await readDailyBriefBefore(env.DB, before)
  return dailyBriefReadResult(brief, new Date().toISOString())
}

export async function readCatalysts(
  env: AppEnv,
  requestedSymbols: readonly string[],
  horizonDays = CATALYST_HORIZON_DAYS,
  now = new Date(),
): Promise<CatalystReadResult> {
  if (!env.DB) throw new CallerVisibleError('Catalyst data is unavailable.')
  if (!requestedSymbols.length) {
    throw new CallerVisibleError('Catalyst symbols are invalid.')
  }
  const normalized: string[] = []
  for (const symbol of requestedSymbols) {
    const parsed = EquitySymbolSchema.safeParse(symbol).data
    if (!parsed || parsed !== symbol) throw new CallerVisibleError('Catalyst symbols are invalid.')
    normalized.push(parsed)
  }
  const symbols = [...new Set(normalized)]
  // Refused rather than rounded: a caller that sent 30.5 asked for something this read does not
  // answer, and quietly answering a different question is the failure to avoid.
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > CATALYST_HORIZON_DAYS) {
    throw new CallerVisibleError('Catalyst horizon is invalid.')
  }
  const start = marketDate(now)
  const symbolsJson = JSON.stringify(symbols)
  // The ceiling counts events, not rows, exactly as the snapshot's per-symbol cap does: a row cap
  // could cut inside one event's sightings and keep an estimated one while dropping the confirmed
  // one `distinctCatalysts` would have shown. Every sighting of a kept event is returned for the
  // fold, so the rows are bounded by the events times the few producers that may sight one.
  // One event past the ceiling is read so `truncated` can say more events existed.
  const result = await env.DB.prepare(
    `SELECT id, symbol, kind, title, description, date, timing, confidence, source, "sourceUrl",
        "updatedAt", nearest
     FROM (
       SELECT ${CATALYST_COLUMNS},
           ${CALENDAR_EVENT_RANK} AS nearest
         FROM ${CURRENT_CATALYSTS}
         WHERE symbol IN (SELECT value FROM json_each(?))
           AND event_date BETWEEN ? AND ?
     )
     WHERE nearest <= ?
     ORDER BY date ASC, symbol ASC, id ASC`,
  ).bind(symbolsJson, start, addDays(start, horizonDays), MAX_CATALYSTS + 1).all()
  if (!Array.isArray(result.results)) throw new CallerVisibleError('Catalyst data returned an invalid response.')
  const ranked = RankedCatalystSchema.array().parse(result.results)
  const truncated = ranked.some((row) => row.nearest > MAX_CATALYSTS)
  const catalysts = distinctCatalysts(
    ranked.filter((row) => row.nearest <= MAX_CATALYSTS).map(({ nearest: _nearest, ...catalyst }) => catalyst),
  ).map(agentCatalyst)
  // The receipts of the one producer that answers for a whole symbol. `detail` is not selected.
  const runs = await env.DB.prepare(
    `SELECT symbol, status AS state, ran_at AS "ranAt"
     FROM catalyst_runs
     WHERE source_provider = ? AND symbol IN (SELECT value FROM json_each(?))`,
  ).bind(CATALYST_PROVIDER, symbolsJson).all()
  if (!Array.isArray(runs.results)) throw new CallerVisibleError('Catalyst data returned an invalid response.')
  const receipts = new Map(CatalystRunRowSchema.array().parse(runs.results).map((run) => [run.symbol, run]))
  const abandonedBefore = new Date(now.getTime() - CATALYST_RUN_BUDGET_MS).toISOString()
  const searches = symbols.map((symbol): CatalystSearchState => {
    const run = receipts.get(symbol)
    if (!run) return { state: 'unsearched', symbol }
    const state = run.state === 'running' && run.ranAt <= abandonedBefore ? 'failed' : run.state
    return { ranAt: run.ranAt, state, symbol }
  })
  return {
    catalysts,
    fetchedAt: now.toISOString(),
    horizonDays,
    searches,
    source: 'spice-catalyst-store',
    symbols,
    truncated,
  }
}

export function createThesesReadTool(env: AppEnv): AgentTool<typeof ThesesReadParameters> {
  return {
    description: 'Durable DD theses with chronological monitoring updates (opened, hold, closed, expired) '
      + 'and active trigger-radar setups on watch. Defaults to active theses; filter by status, symbol, or slug.',
    execute: async (params) => textResult(await readThesesState(env, params)),
    name: 'read_theses',
    parameters: ThesesReadParameters,
  }
}

/** Each call reads the clock itself: a tool list is built once and answers for many calls. */
export function createResearchReadTools(env: AppEnv) {
  const catalysts: AgentTool<typeof CatalystReadParameters> = {
    description: 'Stored upcoming catalysts; excludes dividends. `searches` says, per symbol, whether '
      + 'the site\'s own search has run: unsearched, running, complete (an empty calendar is a real '
      + 'answer) or failed (still unknown).',
    execute: async (params) => textResult(
      await readCatalysts(env, tickerSymbolsArgument(params.symbols), params.horizonDays, new Date()),
    ),
    name: 'read_catalysts',
    parameters: CatalystReadParameters,
  }
  const brief: AgentTool<typeof BriefReadParameters> = {
    description: READ_DAILY_BRIEF.description,
    execute: async (params) => textResult(await readDailyBriefState(env, params.before)),
    name: READ_DAILY_BRIEF.name,
    parameters: BriefReadParameters,
  }
  return [catalysts, brief, createThesesReadTool(env)]
}
