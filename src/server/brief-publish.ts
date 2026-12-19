import { errorName, toError } from '../domain/failure'
import { type DailyBrief, type DailyBriefSubmission } from '../domain/brief'
import { publishDailyBrief } from './daily-brief-store'
import { type AppEnv } from './env'
import { internalWatchlistWriter } from './internal-watchlist'
import { syncThesesFromBrief } from './thesis-store'

/** Distinct symbols named anywhere in a published brief: recommendations, expired, watching, then reviewed. */
function briefSymbols(brief: Pick<DailyBrief, 'expired' | 'recommendations' | 'reviewed' | 'watching'>): string[] {
  return [...new Set([
    ...brief.recommendations.map((recommendation) => recommendation.symbol),
    ...(brief.expired ?? []).map((entry) => entry.symbol),
    ...(brief.watching ?? []).map((entry) => entry.symbol),
    ...(brief.reviewed ?? []).map((review) => review.symbol),
  ])]
}

/**
 * Store a daily brief and admit every symbol it names into the shared watchlist as prunable
 * `agent-discussion` provenance so `/dd`, `/watch`, and `/options/$symbol` carry live quotes
 * and IV metrics for every researched ticker without displacing curated or protected rows.
 *
 * Watchlist admission is best-effort after the brief commits: a transient watchlist failure is
 * logged visibly rather than failing the publish and making the workflow miss its ledger write.
 */
export async function publishBrief(
  env: AppEnv,
  submission: DailyBriefSubmission,
  now = new Date(),
): Promise<Pick<DailyBrief, 'id' | 'publishedAt'>> {
  if (!env.DB) throw new Error('BriefPublisher:store-unavailable')
  const brief = await publishDailyBrief(env.DB, submission, now)
  // Materialize durable theses, monitoring logs, and trigger-radar setups from the published brief
  // before returning so `/dd` and `/dd/$slug` immediately reflect the new run.
  await syncThesesFromBrief(env.DB, brief, now)
  const symbols = briefSymbols(brief)
  let watchlistAdmitted = 0
  if (symbols.length > 0) {
    try {
      const kept = await internalWatchlistWriter().ensureSymbols(env, symbols, 'agent-discussion', now)
      watchlistAdmitted = kept.length
    } catch (cause) {
      console.error('DailyBriefWatchlistUpdateFailed', errorName(toError(cause)))
    }
  }
  console.info(JSON.stringify({
    event: 'DailyBriefPublished',
    id: brief.id,
    recommendations: brief.recommendations.length,
    reviewed: brief.reviewed?.length ?? 0,
    watching: brief.watching?.length ?? 0,
    watchlistAdmitted,
  }))
  return { id: brief.id, publishedAt: brief.publishedAt }
}
