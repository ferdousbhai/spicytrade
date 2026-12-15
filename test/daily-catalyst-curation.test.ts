import { afterEach, describe, expect, it, vi } from 'vitest'

import { MAX_CATALYSTS_PER_SYMBOL } from '../src/domain/catalyst'
import { addDays } from '../src/domain/iso-date'
import {
  applyDailyCatalystCuration,
  readCatalystsForCuration,
  selectStaleWatchlistForCuration,
} from '../src/server/daily-catalyst-curation'
import {
  persistAndLoadCatalysts,
  persistResearchCatalysts,
  readUpcomingCatalystsForSymbol,
} from '../src/server/catalysts'
import { type AppEnv } from '../src/server/env'
import { ensureInternalWatchlistSymbols } from '../src/server/internal-watchlist'
import { migrationStore } from './sqlite-d1'

const NOW = new Date('2026-12-15T12:00:00.000Z')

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

describe('daily catalyst curation', () => {
  it('binds primary-verified additions under daily-research and rejects unverified, proxy, or social sources', async () => {
    const store = await migrationStore()
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    try {
      const env: AppEnv = {
        BROWSER: fakeBrowser({
          'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm':
            'Federal Open Market Committee statement release scheduled for January 27, 2027.',
          'https://investor.grindr.com/events':
            'Grindr Investor Day takes place on June 10, 2027 in New York.',
          'https://example.com/no-date':
            'Company press release with no scheduled catalyst date mentioned.',
        }),
        DB: store.database,
      }

      const result = await applyDailyCatalystCuration(env, {
        additions: [
          {
            date: '2027-01-27',
            description: 'FOMC policy rate decision and press conference.',
            kind: 'regulatory',
            sourceUrl: 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm',
            symbol: 'SPY',
            timing: 'intraday',
            title: 'FOMC Rate Decision',
          },
          {
            date: '2027-06-10',
            description: 'First Investor Day in three years.',
            kind: 'investor-event',
            sourceUrl: 'https://investor.grindr.com/events',
            symbol: 'GRND',
            timing: 'unknown',
            title: 'Grindr Investor Day 2027',
          },
          {
            date: '2027-02-15',
            kind: 'product-event',
            sourceUrl: 'https://example.com/no-date',
            symbol: 'NVDA',
            title: 'Date missing from page',
          },
          {
            date: '2027-02-15',
            kind: 'conference',
            sourceUrl: 'https://www.reddit.com/r/wallstreetbets/comments/abc/dd',
            symbol: 'NVDA',
            title: 'Private discovery source',
          },
          {
            date: '2027-02-15',
            kind: 'conference',
            sourceUrl: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/xyz',
            symbol: 'NVDA',
            title: 'Grounding proxy URL',
          },
        ],
        auditedSymbols: ['SPY', 'GRND', 'NVDA'],
      }, NOW)

      expect(result.addedCount).toBe(2)
      expect(result.addedIds).toEqual([
        'daily-research:SPY:regulatory:2027-01-27',
        'daily-research:GRND:investor-event:2027-06-10',
      ])
      expect(result.auditedCount).toBe(3)
      expect(result.rejectedAdditions).toHaveLength(3)
      expect(result.rejectedAdditions[0]).toContain('not a citable public https page address')
      expect(result.rejectedAdditions[1]).toContain('not a citable public https page address')
      expect(result.rejectedAdditions[2]).toContain('does not appear on its source page')

      const spyRows = await readUpcomingCatalystsForSymbol(env, 'SPY', NOW)
      expect(spyRows).toMatchObject([{
        confidence: 'estimated',
        date: '2027-01-27',
        id: 'daily-research:SPY:regulatory:2027-01-27',
        source: 'Daily research · federalreserve.gov',
        title: 'FOMC Rate Decision',
      }])
    } finally {
      store.close()
    }
  })

  it('soft-retires research rows while preserving D1 provenance and protecting broker-managed rows', async () => {
    const store = await migrationStore()
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    try {
      const env: AppEnv = { DB: store.database }
      await persistAndLoadCatalysts(env, [{
        confidence: 'confirmed',
        date: '2027-02-24',
        id: 'tastytrade:NVDA:earnings',
        kind: 'earnings',
        source: 'tastytrade market metrics',
        sourceUrl: 'https://developer.tastytrade.com/open-api-spec/market-metrics/',
        symbol: 'NVDA',
        timing: 'after-hours',
        title: 'NVDA earnings',
        updatedAt: NOW.toISOString(),
      }], { answered: ['NVDA'], requested: ['NVDA'] }, NOW)
      await persistResearchCatalysts(env, 'gemini', [{
        confidence: 'estimated',
        date: '2027-01-06',
        id: 'gemini:NVDA:product-event:2027-01-06',
        kind: 'product-event',
        source: 'Gemini search · nvidia.com',
        sourceUrl: 'https://www.nvidia.com/en-us/events/ces/',
        symbol: 'NVDA',
        timing: 'unknown',
        title: 'NVIDIA at CES 2027',
        updatedAt: NOW.toISOString(),
      }], NOW)

      const visibleBefore = await readCatalystsForCuration(env, ['NVDA'], NOW)
      expect(visibleBefore.map(({ id, retirable }) => ({ id, retirable }))).toEqual([
        { id: 'gemini:NVDA:product-event:2027-01-06', retirable: true },
        { id: 'tastytrade:NVDA:earnings', retirable: false },
      ])

      const result = await applyDailyCatalystCuration(env, {
        retirements: [
          { id: 'gemini:NVDA:product-event:2027-01-06', reason: 'Duplicate of conference entry for CES 2027.' },
          { id: 'tastytrade:NVDA:earnings', reason: 'Try retiring broker row.' },
          { id: 'gemini:NVDA:conference:2099-01-01', reason: 'Nonexistent id.' },
        ],
      }, NOW)

      expect(result.retiredIds).toEqual(['gemini:NVDA:product-event:2027-01-06'])
      expect(result.rejectedRetirements).toEqual([
        'tastytrade:NVDA:earnings: broker-managed rows cannot be retired',
        'gemini:NVDA:conference:2099-01-01: not found',
      ])

      // Retired row disappears from every reader but stays stored in D1 with its reason.
      expect((await readUpcomingCatalystsForSymbol(env, 'NVDA', NOW)).map((row) => row.id))
        .toEqual(['tastytrade:NVDA:earnings'])
      expect(store.sqlite.prepare('SELECT retired_at, retired_reason FROM catalysts WHERE id = ?')
        .get('gemini:NVDA:product-event:2027-01-06')).toEqual({
        retired_at: NOW.toISOString(),
        retired_reason: 'Duplicate of conference entry for CES 2027.',
      })

      // A newer verified sighting of the same id cleanly restores it.
      const later = new Date('2026-12-16T12:00:00.000Z')
      await persistResearchCatalysts(env, 'gemini', [{
        confidence: 'estimated',
        date: '2027-01-06',
        id: 'gemini:NVDA:product-event:2027-01-06',
        kind: 'product-event',
        source: 'Gemini search · nvidia.com',
        sourceUrl: 'https://www.nvidia.com/en-us/events/ces/',
        symbol: 'NVDA',
        timing: 'unknown',
        title: 'NVIDIA at CES 2027',
        updatedAt: later.toISOString(),
      }], later)
      expect((await readUpcomingCatalystsForSymbol(env, 'NVDA', later)).map((row) => row.id))
        .toContain('gemini:NVDA:product-event:2027-01-06')
    } finally {
      store.close()
    }
  })

  it('prioritizes stale SPY macro benchmark and duplicate-heavy symbols, respects origin priority and recent Gemini runs, then rotates after audit', async () => {
    const store = await migrationStore()
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    try {
      const env: AppEnv = { DB: store.database }
      await ensureInternalWatchlistSymbols(env, ['SPY', 'NVDA', 'DEAD'], 'owner', NOW)
      await ensureInternalWatchlistSymbols(env, ['MSFT'], 'trade-intent', NOW)
      await ensureInternalWatchlistSymbols(env, ['AAPL'], 'visitor-search', NOW)
      await ensureInternalWatchlistSymbols(env, ['AMD'], 'agent-discussion', NOW)
      // Mark DEAD inactive in instrument catalog so curation skips it.
      store.sqlite.prepare(
        `INSERT INTO instrument_catalog
          (symbol, instrument_type, active, description, identity_refreshed_at, status_refreshed_at, created_at, updated_at)
         VALUES ('DEAD', 'Equity', 0, 'Delisted Corp', ?, ?, ?, ?)`,
      ).run(NOW.toISOString(), NOW.toISOString(), NOW.toISOString(), NOW.toISOString())

      // Mark AMD as recently searched by on-demand Gemini so never-searched symbols go ahead of it.
      store.sqlite.prepare(
        `INSERT INTO catalyst_runs (symbol, source_provider, status, ran_at, catalyst_count)
         VALUES ('AMD', 'gemini', 'complete', ?, 1)`,
      ).run(NOW.toISOString())

      // Give NVDA two same-day rows so it jumps ahead of MSFT/AAPL.
      await persistResearchCatalysts(env, 'gemini', [
        {
          confidence: 'estimated',
          date: '2027-01-06',
          id: 'gemini:NVDA:conference:2027-01-06',
          kind: 'conference',
          source: 'Gemini search · nvidia.com',
          sourceUrl: 'https://www.nvidia.com/en-us/events/ces/',
          symbol: 'NVDA',
          timing: 'unknown',
          title: 'NVIDIA at CES 2027',
          updatedAt: NOW.toISOString(),
        },
        {
          confidence: 'estimated',
          date: '2027-01-06',
          id: 'gemini:NVDA:product-event:2027-01-06',
          kind: 'product-event',
          source: 'Gemini search · nvidia.com',
          sourceUrl: 'https://www.nvidia.com/en-us/events/ces/',
          symbol: 'NVDA',
          timing: 'unknown',
          title: 'NVIDIA at CES 2027',
          updatedAt: NOW.toISOString(),
        },
      ], NOW)

      // SPY (stale macro) -> NVDA (duplicate-heavy) -> MSFT (trade-intent beats visitor-search AAPL) -> AAPL -> AMD (recently searched).
      const firstBatch = await selectStaleWatchlistForCuration(env, { limit: 5 }, NOW)
      expect(firstBatch.map((entry) => entry.symbol)).toEqual(['SPY', 'NVDA', 'MSFT', 'AAPL', 'AMD'])
      expect(firstBatch[1]?.catalysts).toHaveLength(2)

      // Stamp SPY and NVDA as audited -> next pick rotates to unaudited MSFT and AAPL ahead of
      // audited NVDA and Gemini-searched AMD, skipping SPY until 7d passes.
      await applyDailyCatalystCuration(env, { auditedSymbols: ['SPY', 'NVDA'] }, NOW)
      const secondBatch = await selectStaleWatchlistForCuration(env, { limit: 2 }, new Date('2026-12-16T12:00:00.000Z'))
      expect(secondBatch.map((entry) => entry.symbol)).toEqual(['MSFT', 'AAPL'])
    } finally {
      store.close()
    }
  })

  it('prevents a redundant on-demand Gemini catalyst search right after the daily run audited a symbol', async () => {
    const store = await migrationStore()
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    try {
      const env: AppEnv = { DB: store.database }
      await ensureInternalWatchlistSymbols(env, ['NVDA'], 'owner', NOW)
      store.sqlite.prepare(
        `INSERT INTO instrument_catalog
          (symbol, instrument_type, active, description, identity_refreshed_at, status_refreshed_at, created_at, updated_at)
         VALUES ('NVDA', 'Equity', 1, 'NVIDIA Corporation', ?, ?, ?, ?)`,
      ).run(NOW.toISOString(), NOW.toISOString(), NOW.toISOString(), NOW.toISOString())
      await applyDailyCatalystCuration(env, { auditedSymbols: ['NVDA'] }, NOW)

      const { refreshCatalystsForSymbol } = await import('../src/server/catalyst-refresh')
      const fetchSpy = vi.fn(() => { throw new Error('must not call Gemini when daily audit is fresh') })
      vi.stubGlobal('fetch', fetchSpy)

      await expect(refreshCatalystsForSymbol(env, 'NVDA', new Date('2026-12-15T15:00:00.000Z')))
        .resolves.toEqual({ catalysts: [], ran: false, reason: 'fresh' })
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      store.close()
    }
  })

  it('returns all upcoming catalysts for curation past the UI runway cap so rows beyond ten can be retired', async () => {
    const store = await migrationStore()
    try {
      const env: AppEnv = { DB: store.database }
      const total = MAX_CATALYSTS_PER_SYMBOL + 3
      const rows = Array.from({ length: total }, (_, index) => {
        const date = addDays('2027-01-05', index * 5)
        return {
          confidence: 'estimated' as const,
          date,
          id: `gemini:NVDA:conference:${date}`,
          kind: 'conference' as const,
          source: 'Gemini search · nvidia.com',
          sourceUrl: 'https://www.nvidia.com/events',
          symbol: 'NVDA',
          timing: 'unknown' as const,
          title: `Event ${index + 1}`,
          updatedAt: NOW.toISOString(),
        }
      })
      await persistResearchCatalysts(env, 'gemini', rows, NOW)

      const visible = await readCatalystsForCuration(env, ['NVDA'], NOW)
      expect(visible).toHaveLength(total)
      expect(visible.at(-1)?.id).toBe(rows.at(-1)?.id)
    } finally {
      store.close()
    }
  })

  it('fails closed when DB or Browser Rendering is unavailable for additions', async () => {
    await expect(readCatalystsForCuration({}, ['NVDA'])).rejects.toThrow('CatalystStoreUnavailable')
    const store = await migrationStore()
    try {
      await expect(applyDailyCatalystCuration({ DB: store.database }, {
        additions: [{
          date: '2027-01-27',
          kind: 'regulatory',
          sourceUrl: 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm',
          symbol: 'SPY',
          title: 'FOMC Rate Decision',
        }],
      }, NOW)).rejects.toThrow('CatalystCuration:page-reading-unavailable')
    } finally {
      store.close()
    }
  })
})
