// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { memberQuotesFixture } from './fixtures/market'

/** The module remembers a disconnect until the page reloads, so each case loads it afresh. */
let quotes: typeof import('../src/data/member-quotes')

const fresh = () => new AbortController().signal
const NVDA = memberQuotesFixture().find((quote) => quote.symbol === 'NVDA')!
const later = (ms: number) => new Date(Date.parse(NVDA.updatedAt) + ms).toISOString()

beforeEach(async () => {
  vi.resetModules()
  quotes = await import('../src/data/member-quotes')
})

afterEach(() => vi.unstubAllGlobals())

describe('member quotes on screen', () => {
  it('keeps the newest price and recomputes the day move from the prior close', () => {
    quotes.applyMemberQuotes([NVDA])
    quotes.applyLiveMarketEvent({ type: 'market', symbol: 'NVDA', price: NVDA.price + 10, timestamp: later(60_000) })
    const held = quotes.quoteCollection.get('NVDA')!
    expect(held.price).toBe(NVDA.price + 10)
    expect(held.change).toBeCloseTo(NVDA.change + 10)
    expect(held.changePercent).toBeCloseTo(((NVDA.change + 10) / (NVDA.price - NVDA.change)) * 100)

    quotes.applyLiveMarketEvent({ type: 'market', symbol: 'NVDA', price: 1, timestamp: NVDA.updatedAt })
    expect(quotes.quoteCollection.get('NVDA')?.price).toBe(NVDA.price + 10)
  })

  it('ignores a tick for a symbol this member was never quoted', () => {
    quotes.applyLiveMarketEvent({ type: 'market', symbol: 'NVDA', price: 5, timestamp: later(0) })
    expect(quotes.quoteCollection.size).toBe(0)
  })

  it('keeps a streamed price newer than the refresh, and drops a reading the refresh lacks', () => {
    quotes.applyMemberQuotes([NVDA])
    quotes.applyLiveMarketEvent({ type: 'market', symbol: 'NVDA', price: NVDA.price + 5, timestamp: later(60_000) })
    const { ivRank: _ivRank, ivTermStructure: _term, marketCap: _cap, ...thinner } = NVDA
    quotes.applyMemberQuotes([thinner])
    const held = quotes.quoteCollection.get('NVDA')!
    expect(held).toMatchObject({ price: NVDA.price + 5, updatedAt: later(60_000) })
    expect(held.ivRank).toBeUndefined()
    expect(held.ivTermStructure).toBeUndefined()
    expect(held.marketCap).toBeUndefined()

    quotes.applyMemberQuotes([{ ...thinner, updatedAt: later(120_000) }])
    expect(quotes.quoteCollection.get('NVDA')?.price).toBe(NVDA.price)
  })
})

describe('the end of a connection', () => {
  it('empties the screen when tastytrade no longer accepts the login', async () => {
    quotes.applyMemberQuotes([NVDA])
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })))
    await quotes.loadMemberQuotes('NVDA', fresh())
    expect(quotes.quoteCollection.size).toBe(0)
  })

  it('never puts back a read that was in flight when the member disconnected', async () => {
    let answer!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn((_input: string, init?: RequestInit) => (
      init?.method === 'DELETE'
        ? Promise.resolve(new Response(null, { status: 204 }))
        : new Promise<Response>((resolve) => { answer = resolve })
    )))
    const read = quotes.loadMemberQuotes('NVDA', fresh())
    await quotes.disconnectTastytrade()
    answer(Response.json({ quotes: [NVDA] }))
    await read
    expect(quotes.quoteCollection.size).toBe(0)
  })

  it('keeps what is on screen when a disconnect or a read fails', async () => {
    quotes.applyMemberQuotes([NVDA])
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })))
    await expect(quotes.disconnectTastytrade()).rejects.toThrow('503')
    await expect(quotes.loadMemberQuotes('NVDA', fresh())).rejects.toThrow('503')
    expect(quotes.quoteCollection.size).toBe(1)
  })
})
