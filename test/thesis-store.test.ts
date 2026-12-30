import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { type DailyBriefSubmission } from '../src/domain/brief'
import { ThesisWithUpdatesSchema, thesisScoreboard, thesisSlug } from '../src/domain/thesis'
import { publishDailyBrief } from '../src/server/daily-brief-store'
import { createThesesReadTool } from '../src/server/research-read-tools'
import {
  backfillThesesFromBriefs,
  ensureThesesBackfilled,
  queryTheses,
  readThesesForSymbol,
  readThesesHub,
  readThesisBySlug,
  syncThesesFromBrief,
} from '../src/server/thesis-store'
import { replaceYearCandles } from '../src/server/year-candle-store'
import { migrationStore, type SqliteD1Store } from './sqlite-d1'

let store: SqliteD1Store

beforeEach(async () => {
  store = await migrationStore()
})

afterEach(() => {
  store.close()
})

const baseSubmission = (overrides: Partial<DailyBriefSubmission>): DailyBriefSubmission => ({
  links: [],
  marketDate: '2026-12-15',
  model: 'gemini-3.1-pro',
  recommendations: [],
  reviewed: [],
  ...overrides,
})

describe('thesisScoreboard', () => {
  it('computes directional move and excess return vs SPY for bullish and bearish theses', () => {
    const bull = thesisScoreboard({
      closedDate: null,
      direction: 'bullish',
      entryPrice: 100,
      entrySpyPrice: 500,
      exitPrice: null,
      exitSpyPrice: null,
      openedDate: '2026-12-10',
      status: 'active',
    }, 115, 510, '2026-12-18')
    expect(bull.underlyingMovePercent).toBeCloseTo(15, 4)
    expect(bull.spyMovePercent).toBeCloseTo(2, 4)
    expect(bull.excessVsSpyPercent).toBeCloseTo(13, 4)
    expect(bull.holdingDays).toBe(8)
    expect(bull.tone).toBe('up')

    const bear = thesisScoreboard({
      closedDate: '2026-12-18',
      direction: 'bearish',
      entryPrice: 100,
      entrySpyPrice: 500,
      exitPrice: 90,
      exitSpyPrice: 510,
      openedDate: '2026-12-10',
      status: 'closed',
    })
    expect(bear.underlyingMovePercent).toBeCloseTo(-10, 4)
    expect(bear.directionalMovePercent).toBeCloseTo(10, 4)
    expect(bear.excessVsSpyPercent).toBeCloseTo(12, 4)
    expect(bear.tone).toBe('up')
  })

  it('omits returns cleanly when entry or reference prices are missing', () => {
    const missing = thesisScoreboard({
      closedDate: null,
      direction: 'bullish',
      entryPrice: null,
      entrySpyPrice: null,
      exitPrice: null,
      exitSpyPrice: null,
      openedDate: '2026-12-15',
      status: 'active',
    }, 32, 600, '2026-12-18')
    expect(missing.underlyingMovePercent).toBeUndefined()
    expect(missing.excessVsSpyPercent).toBeUndefined()
    expect(missing.tone).toBe('flat')
  })
})

describe('thesis store lifecycle', () => {
  it('tracks open -> hold -> close, expired closures, and idempotent republishing', async () => {
    // Day 1: Open ORCL and GRND; watch CHWY and GME.
    const day1 = await publishDailyBrief(store.database, baseSubmission({
      marketDate: '2026-12-15',
      recommendations: [
        {
          action: 'open',
          direction: 'bullish',
          horizon: '6-12m LEAPS',
          killSwitch: 'OCI backlog growth slows below 25%.',
          symbol: 'ORCL',
          thesis: 'Cloud backlog drives re-rating.',
          trade: 'ORCL 1/15/27: Buy 180c Sell 220c',
          underlyingPrice: 175.5,
          variant: 'Market underprices contracted RPO conversion.',
        },
        {
          direction: 'bullish',
          symbol: 'GRND',
          thesis: 'High margin niche network.',
          trade: 'Buy GRND 15c 1/15/27',
          underlyingPrice: 14.2,
        },
      ],
      spyPrice: 600,
      watching: [
        { direction: 'bullish', symbol: 'CHWY', thesis: 'Autoship margin expansion.', trigger: 'Pullback under $32.' },
        { direction: 'bearish', symbol: 'GME', thesis: 'Valuation stretched.', trigger: 'Post-earnings pop above $30.' },
      ],
    }), new Date('2026-12-15T14:30:00.000Z'))
    await syncThesesFromBrief(store.database, day1, new Date('2026-12-15T14:30:00.000Z'))

    // Day 2: Hold ORCL & GRND, promote CHWY from watching to active, drop GME via explicit pass.
    const day2 = await publishDailyBrief(store.database, baseSubmission({
      marketDate: '2026-12-17',
      recommendations: [
        {
          action: 'open',
          direction: 'bullish',
          horizon: '6-12m LEAPS',
          killSwitch: 'Active customer count turns negative.',
          symbol: 'CHWY',
          thesis: 'Sponsored ads expand EBITDA margin.',
          trade: 'Buy CHWY 30c 1/15/27',
          underlyingPrice: 31.4,
          variant: 'Street models flat margins despite high-margin ads ramp.',
        },
      ],
      reviewed: [
        { decision: 'hold', reason: 'OCI checks remain strong.', symbol: 'ORCL' },
        { decision: 'hold', reason: 'Thesis intact.', symbol: 'GRND' },
        { decision: 'pass', reason: 'IV collapsed, setup gone.', symbol: 'GME' },
      ],
      spyPrice: 606,
      watching: [
        { direction: 'bullish', symbol: 'NVDA', thesis: 'Rubin cycle.', trigger: 'Dip to $170.' },
      ],
    }), new Date('2026-12-17T14:30:00.000Z'))
    await syncThesesFromBrief(store.database, day2, new Date('2026-12-17T14:30:00.000Z'))

    // Day 3: Close ORCL, expire GRND, republish Day 3 twice to prove idempotency.
    const day3Sub = baseSubmission({
      expired: [
        { reason: 'January option contract expired.', symbol: 'GRND', trade: 'Buy GRND 15c 1/15/27', underlyingPrice: 12.5 },
      ],
      marketDate: '2026-12-18',
      recommendations: [
        {
          action: 'close',
          symbol: 'ORCL',
          thesis: 'Target hit after guidance raise.',
          trade: 'Exit ORCL 180c/220c 1/15/27',
          underlyingPrice: 210,
        },
      ],
      reviewed: [
        { decision: 'hold', reason: 'Autoship retention steady.', symbol: 'CHWY' },
      ],
      spyPrice: 612,
      watching: [
        { direction: 'bullish', symbol: 'NVDA', thesis: 'Rubin cycle updated.', trigger: 'Dip to $172.' },
      ],
    })
    const day3 = await publishDailyBrief(store.database, day3Sub, new Date('2026-12-18T14:30:00.000Z'))
    await syncThesesFromBrief(store.database, day3, new Date('2026-12-18T14:30:00.000Z'))
    await syncThesesFromBrief(store.database, day3, new Date('2026-12-18T14:35:00.000Z'))

    const hub = await readThesesHub(store.database)
    expect(hub.active.map((thesis) => thesis.id)).toEqual([thesisSlug('CHWY', '2026-12-17')])
    expect(hub.active[0]?.updates.map((update) => `${update.marketDate}:${update.kind}`)).toEqual([
      '2026-12-18:hold',
      '2026-12-17:opened',
    ])

    expect(hub.closed.map((thesis) => `${thesis.id}:${thesis.status}`)).toEqual([
      `${thesisSlug('GRND', '2026-12-15')}:expired`,
      `${thesisSlug('ORCL', '2026-12-15')}:closed`,
    ])
    const closedOrcl = await readThesisBySlug(store.database, thesisSlug('ORCL', '2026-12-15'))
    expect(closedOrcl).toMatchObject({
      closeReason: 'Target hit after guidance raise.',
      closedDate: '2026-12-18',
      entryPrice: 175.5,
      entrySpyPrice: 600,
      exitPrice: 210,
      exitSpyPrice: 612,
      status: 'closed',
    })
    expect(closedOrcl?.updates.map((update) => `${update.marketDate}:${update.kind}`)).toEqual([
      '2026-12-18:closed',
      '2026-12-17:hold',
      '2026-12-15:opened',
    ])

    // NVDA preserves firstWatchedDate from Dec 17; CHWY promoted; GME dropped.
    expect(hub.watching).toEqual([
      expect.objectContaining({
        firstWatchedDate: '2026-12-17',
        lastWatchedDate: '2026-12-18',
        status: 'watching',
        symbol: 'NVDA',
        trigger: 'Dip to $172.',
      }),
    ])

    // Symbol lookup returns active + historical theses and watching status cleanly.
    const nvda = await readThesesForSymbol(store.database, 'NVDA')
    expect(nvda.theses).toEqual([])
    expect(nvda.watching?.symbol).toBe('NVDA')
  })

  it('backfills non-archived legacy daily_briefs with year_candles entry/SPY prices and skips archived ones', async () => {
    // Seed daily candles for CHWY and SPY across Dec 15-17.
    await replaceYearCandles(
      store.database,
      '2026-12-18T00:00:00.000Z',
      ['CHWY', 'SPY'],
      new Map([
        ['CHWY', [
          { close: 30.25, sequence: 0, time: Date.parse('2026-12-15T00:00:00.000Z') },
          { close: 31.8, sequence: 0, time: Date.parse('2026-12-17T00:00:00.000Z') },
        ]],
        ['SPY', [
          { close: 598.4, sequence: 0, time: Date.parse('2026-12-15T00:00:00.000Z') },
          { close: 604.2, sequence: 0, time: Date.parse('2026-12-17T00:00:00.000Z') },
        ]],
      ]),
    )

    // Archived legacy brief should be skipped completely.
    const archived = await publishDailyBrief(store.database, baseSubmission({
      marketDate: '2026-12-10',
      recommendations: [{ direction: 'bullish', symbol: 'AAPL', thesis: 'Old brief.', trade: 'Buy AAPL' }],
    }), new Date('2026-12-10T14:30:00.000Z'))
    store.sqlite.prepare('UPDATE daily_briefs SET archived = 1 WHERE id = ?').run(archived.id)

    // Non-archived briefs without explicit underlyingPrice/spyPrice.
    await publishDailyBrief(store.database, baseSubmission({
      marketDate: '2026-12-17',
      recommendations: [{ direction: 'bullish', symbol: 'CHWY', thesis: 'Backfilled thesis.', trade: 'Buy CHWY 30c 1/15/27' }],
    }), new Date('2026-12-17T14:30:00.000Z'))
    await publishDailyBrief(store.database, baseSubmission({
      marketDate: '2026-12-18',
      reviewed: [{ decision: 'hold', reason: 'Still holding.', symbol: 'CHWY' }],
    }), new Date('2026-12-18T14:30:00.000Z'))

    await ensureThesesBackfilled(store.database, new Date('2026-12-19T14:00:00.000Z'))
    const hub = await readThesesHub(store.database)
    expect(hub.active).toHaveLength(1)
    expect(hub.active[0]).toMatchObject({
      // Written before the Dec 17 open, so the entry is the prior stored close, not Dec 17's own.
      entryPrice: 30.25,
      entrySpyPrice: 598.4,
      id: 'chwy-2026-12-17',
      symbol: 'CHWY',
    })
    expect(hub.active[0]?.updates.map((update) => update.kind)).toEqual(['hold', 'opened'])

    // Re-running backfill is idempotent and does not duplicate updates.
    const count = await backfillThesesFromBriefs(store.database, new Date('2026-12-19T14:00:00.000Z'))
    expect(count).toBe(2)
    const after = await readThesisBySlug(store.database, 'chwy-2026-12-17')
    expect(after?.updates).toHaveLength(2)
  })

  it('prices an unpriced brief from the last close settled before publication, and never from a stale row', async () => {
    const closes = [
      { close: 30.25, sequence: 0, time: Date.parse('2026-12-16T00:00:00.000Z') },
      { close: 31.8, sequence: 0, time: Date.parse('2026-12-17T00:00:00.000Z') },
    ]
    const entryFor = async (publishedAt: string, candlesAsOf: string) => {
      await replaceYearCandles(store.database, candlesAsOf, ['CHWY', 'SPY'], new Map([['CHWY', closes], ['SPY', closes]]))
      const brief = await publishDailyBrief(store.database, baseSubmission({
        marketDate: '2026-12-17',
        recommendations: [{ direction: 'bullish', symbol: 'CHWY', thesis: 'Unpriced.', trade: 'Buy CHWY' }],
      }), new Date(publishedAt))
      store.sqlite.prepare('DELETE FROM theses').run()
      await syncThesesFromBrief(store.database, brief, new Date('2026-12-19T14:00:00.000Z'))
      const { entryPrice, entrySpyPrice } = (await readThesisBySlug(store.database, 'chwy-2026-12-17'))!
      return [entryPrice, entrySpyPrice]
    }
    expect(await entryFor('2026-12-17T11:35:00.000Z', '2026-12-17')).toEqual([30.25, 30.25])
    expect(await entryFor('2026-12-17T21:35:00.000Z', '2026-12-17')).toEqual([31.8, 31.8])
    // The refresh last ran on the 15th, so nothing stored can speak for the 16th.
    expect(await entryFor('2026-12-17T11:35:00.000Z', '2026-12-15')).toEqual([null, null])
  })

  it('exposes filtered public thesis queries through MCP read_theses without private user ids', async () => {
    const brief = await publishDailyBrief(store.database, baseSubmission({
      marketDate: '2026-12-17',
      recommendations: [{ direction: 'bullish', symbol: 'BRK/B', thesis: 'Cash fortress.', trade: 'Buy BRK/B 450c 1/15/27', underlyingPrice: 448 }],
      spyPrice: 600,
    }), new Date('2026-12-17T14:30:00.000Z'))
    await syncThesesFromBrief(store.database, brief)

    const thesesTool = createThesesReadTool({ DB: store.database })
    const raw = await thesesTool.execute({ symbol: 'BRK/B' })
    const parsed = z.object({ theses: z.array(ThesisWithUpdatesSchema) }).parse(JSON.parse(raw.content[0]!.text))
    expect(parsed.theses).toHaveLength(1)
    expect(parsed.theses[0]?.id).toBe('brk-b-2026-12-17')
    expect(raw.content[0]!.text).not.toContain('created_by_user_id')
    expect(raw.content[0]!.text).not.toContain('createdByUserId')

    const bySlug = await queryTheses(store.database, { slug: 'brk-b-2026-12-17' })
    expect(bySlug.theses[0]?.symbol).toBe('BRK/B')
  })
})
