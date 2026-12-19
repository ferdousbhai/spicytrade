import { WorkerEntrypoint } from 'cloudflare:workers'

import { type DailyBrief, type DailyBriefSubmission } from '../domain/brief'
import { type SymbolDdResearchResponse } from '../domain/fundamentals'
import { publishBrief } from './brief-publish'
import {
  applyDailyCatalystCuration,
  readCatalystsForCuration,
  selectStaleWatchlistForCuration,
  type CatalystCurationItem,
  type DailyCatalystCurationResult,
  type DailyCatalystCurationSubmission,
  type StaleWatchlistCandidate,
} from './daily-catalyst-curation'
import { type AppEnv } from './env'
import { readSymbolResearchForWorkflow } from './symbol-dd-research'

/**
 * The private service-binding entrypoint reached only by the spicy-workflow Worker in this
 * account, never over HTTP. Every payload arriving here is treated as untrusted model output and
 * re-parsed against this Worker's own contracts and citation boundaries before anything is written.
 *
 * The class name, like the Worker name it is reached through, is fixed across rebrands: the
 * Workflow's service binding names this entrypoint, so renaming it breaks that repo's binding.
 */
export class BriefPublisher extends WorkerEntrypoint<AppEnv> {
  async publish(submission: DailyBriefSubmission): Promise<Pick<DailyBrief, 'id' | 'publishedAt'>> {
    return publishBrief(this.env, submission)
  }

  async readCatalysts(symbols: readonly string[]): Promise<CatalystCurationItem[]> {
    return readCatalystsForCuration(this.env, symbols)
  }

  async selectStaleWatchlist(
    options?: { excludeSymbols?: readonly string[]; limit?: number },
  ): Promise<StaleWatchlistCandidate[]> {
    return selectStaleWatchlistForCuration(this.env, options)
  }

  async curateCatalysts(
    submission: DailyCatalystCurationSubmission,
  ): Promise<DailyCatalystCurationResult> {
    return applyDailyCatalystCuration(this.env, submission)
  }

  async readSymbolResearch(symbol: string): Promise<SymbolDdResearchResponse> {
    return readSymbolResearchForWorkflow(this.env, symbol)
  }
}
