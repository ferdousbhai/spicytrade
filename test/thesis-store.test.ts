import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { type DailyBriefSubmission } from '../src/domain/brief'
import { ThesisWithUpdatesSchema, thesisHoldingDays, thesisScore, thesisSlug, thesisTone } from '../src/domain/thesis'
import { publishDailyBrief } from '../src/server/daily-brief-store'
import { createThesesReadTool } from '../src/server/research-read-tools'
import {
  type DailyCloseReader,
  queryTheses,
  readThesesForSymbol,
  readThesesHub,
  readThesisBySlug,
  syncThesesFromBrief,
} from '../src/server/thesis-store'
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

/** No close on file: every price a brief left out stays unrecorded. */
const noCloses: DailyCloseReader = async () => []

describe('thesis score', () => {
  const entry = { price: 100, spyPrice: 500 }

  it('reports the raw move, and the edge over SPY in the thesis\'s own direction', () => {
    const bull = thesisScore('bullish', entry, { date: '2026-12-18', price: 115, spyPrice: 510 })
    expect(bull).toEqual({ asOf: '2026-12-18', movePercent: 15, vsSpyPercent: 13 })
    expect(thesisTone({ direction: 'bullish', score: bull })).toBe('up')

    const bear = thesisScore('bearish', entry, { date: '2026-12-18', price: 90, spyPrice: 510 })
    expect(bear).toEqual({ asOf: '2026-12-18', movePercent: -10, vsSpyPercent: 12 })
    expect(thesisTone({ direction: 'bearish', score: bear })).toBe('up')
    expect(thesisTone({ direction: 'bullish', score: bear })).toBe('down')
  })

  it('is absent without both prices, and leaves out SPY rather than assuming it flat', () => {
    expect(thesisScore('bullish', { price: null, spyPrice: 500 }, { date: '2026-12-18', price: 32, spyPrice: 600 })).toBeNull()
    expect(thesisScore('bullish', entry, { date: '2026-12-18', price: null, spyPrice: 600 })).toBeNull()
    expect(thesisScore('bullish', entry, { date: '2026-12-18', price: 101, spyPrice: null })?.vsSpyPercent).toBeNull()
    expect(thesisTone({ direction: 'bullish', score: null })).toBe('flat')
  })

  it('never prints a negative zero or colours a move that rounds away', () => {
    const still = thesisScore('bullish', entry, { date: '2026-12-18', price: 99.999, spyPrice: 500.01 })
    expect(Object.is(still?.movePercent, 0)).toBe(true)
    expect(Object.is(still?.vsSpyPercent, 0)).toBe(true)
    expect(thesisTone({ direction: 'bearish', score: still })).toBe('flat')
  })

  it('counts holding days to the close, or to the given day while active', () => {
    expect(thesisHoldingDays({ closedDate: '2026-12-18', openedDate: '2026-12-10' })).toBe(8)
    expect(thesisHoldingDays({ closedDate: null, openedDate: '2026-12-10' }, '2026-12-12')).toBe(2)
    expect(thesisHoldingDays({ closedDate: null, openedDate: '2026-12-10' })).toBeUndefined()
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
    await syncThesesFromBrief(store.database, day1, noCloses)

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
    await syncThesesFromBrief(store.database, day2, noCloses)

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
    await syncThesesFromBrief(store.database, day3, noCloses)
    await syncThesesFromBrief(store.database, day3, noCloses)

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
      // 175.5 to 210, against SPY's 600 to 612.
      score: { asOf: '2026-12-18', movePercent: 19.66, vsSpyPercent: 17.66 },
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

  it('prices an unpriced brief from the last close settled before publication', async () => {
    const asked: Array<{ endDate: string; startDate: string }> = []
    const closes = [{ close: 30.25, date: '2026-12-16' }, { close: 31.8, date: '2026-12-17' }]
    const readCloses: DailyCloseReader = async (_symbol, range) => {
      asked.push(range)
      return closes.filter(({ date }) => date >= range.startDate && date <= range.endDate)
    }
    const entryFor = async (publishedAt: string, reader = readCloses) => {
      const brief = await publishDailyBrief(store.database, baseSubmission({
        marketDate: '2026-12-17',
        recommendations: [{ direction: 'bullish', symbol: 'CHWY', thesis: 'Unpriced.', trade: 'Buy CHWY' }],
      }), new Date(publishedAt))
      store.sqlite.prepare('DELETE FROM theses').run()
      await syncThesesFromBrief(store.database, brief, reader)
      return store.sqlite.prepare('SELECT entry_price, entry_spy_price FROM theses').get()
    }
    expect(await entryFor('2026-12-17T11:35:00.000Z')).toEqual({ entry_price: 30.25, entry_spy_price: 30.25 })
    expect(asked[0]).toEqual({ endDate: '2026-12-16', startDate: '2026-12-12' })
    expect(await entryFor('2026-12-17T21:35:00.000Z')).toEqual({ entry_price: 31.8, entry_spy_price: 31.8 })

    // A close that cannot be read is a thesis without a price, never one with a guess, and is said.
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(await entryFor('2026-12-17T11:35:00.000Z', async () => { throw new Error('yahoo') }))
      .toEqual({ entry_price: null, entry_spy_price: null })
    expect(logged).toHaveBeenCalledWith('ThesisPriceReadFailed', 'Error')
    expect((await readThesisBySlug(store.database, 'chwy-2026-12-17'))?.score).toBeNull()
  })

  it('exposes filtered public thesis queries through MCP read_theses without private user ids', async () => {
    const brief = await publishDailyBrief(store.database, baseSubmission({
      marketDate: '2026-12-17',
      recommendations: [{ direction: 'bullish', symbol: 'BRK/B', thesis: 'Cash fortress.', trade: 'Buy BRK/B 450c 1/15/27', underlyingPrice: 448 }],
      spyPrice: 600,
    }), new Date('2026-12-17T14:30:00.000Z'))
    await syncThesesFromBrief(store.database, brief, noCloses)

    const thesesTool = createThesesReadTool({ DB: store.database })
    const raw = await thesesTool.execute({ symbol: 'BRK/B' })
    const parsed = z.object({ theses: z.array(ThesisWithUpdatesSchema) }).parse(JSON.parse(raw.content[0]!.text))
    expect(parsed.theses).toHaveLength(1)
    expect(parsed.theses[0]?.id).toBe('brk-b-2026-12-17')
    expect(raw.content[0]!.text).not.toContain('created_by_user_id')
    expect(raw.content[0]!.text).not.toContain('createdByUserId')
    // The price levels a score is made from stay in the store.
    expect(raw.content[0]!.text).not.toMatch(/entryPrice|spyPrice|underlyingPrice|448/i)

    const bySlug = await queryTheses(store.database, { slug: 'brk-b-2026-12-17' })
    expect(bySlug.theses[0]?.symbol).toBe('BRK/B')
  })
})
