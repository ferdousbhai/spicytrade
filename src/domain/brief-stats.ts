import type { BriefArchiveEntry } from './public-page'

export type BriefArchiveStats = {
  briefCount: number
  cashDays: number
  cashRatePercent: number
  reviewedCount: number
  sinceDate: string
  tradeCount: number
}

/** Deterministic summary of the stored brief archive (newest first). */
export function briefArchiveStats(briefs: readonly BriefArchiveEntry[]): BriefArchiveStats | undefined {
  if (!briefs.length) return undefined
  let tradeCount = 0
  let reviewedCount = 0
  let cashDays = 0
  for (const brief of briefs) {
    tradeCount += brief.symbols.length
    reviewedCount += brief.reviewed.length
    if (brief.symbols.length === 0) cashDays += 1
  }
  const sinceDate = briefs.at(-1)!.marketDate
  return {
    briefCount: briefs.length,
    cashDays,
    cashRatePercent: Math.round((cashDays / briefs.length) * 100),
    reviewedCount,
    sinceDate,
    tradeCount,
  }
}
