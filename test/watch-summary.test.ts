import { describe, expect, it, vi } from 'vitest'

import { MarketSnapshotSchema } from '../src/domain/market'
import { injectWatchSummary, isWatchDocument, readPublicSnapshotForDocument, renderWatchSummary, SUMMARY_TIMEOUT_MS } from '../src/server/watch-summary'
import { marketSnapshotFixture } from './fixtures/market'

const fixture = marketSnapshotFixture()
const snapshot = MarketSnapshotSchema.parse({
  ...fixture,
  marketState: 'closed',
  syncedAt: '2026-10-15T08:12:59.466Z',
  tickers: [{ name: 'American Airlines <Group>', symbol: 'AAL' }, { name: 'Apple', symbol: 'AAPL' }],
})

describe('watch summary', () => {
  it('renders market state, update time and names from the public snapshot', () => {
    const html = renderWatchSummary(snapshot)
    expect(html).toContain('Market closed · updated <time datetime="2026-10-15T08:12:59.466Z">')
    expect(html).toContain('<th scope="row"><a href="/options/AAL">AAL</a></th><td>American Airlines &lt;Group&gt;</td>')
    // The summary is the most public surface there is: names only, never a figure.
    expect(html).not.toMatch(/\$|%/)
  })

  it('links a share-class symbol to its page with the slash percent-encoded', () => {
    const shareClass = MarketSnapshotSchema.parse({ ...snapshot, tickers: [{ ...snapshot.tickers[0], symbol: 'BRK/B' }] })
    expect(renderWatchSummary(shareClass)).toContain('<a href="/options/BRK%2FB">BRK/B</a>')
  })

  it.each([snapshot, undefined])('writes the reading inside noscript, so a hydrating browser never paints it', (reading) => {
    const written: string[] = []
    // The Workers runtime's streaming rewriter, reduced to the one element this module fills.
    vi.stubGlobal('HTMLRewriter', class {
      handler?: { element: (element: { setInnerContent: (html: string) => void }) => void }
      on(_selector: string, handler: NonNullable<this['handler']>) { this.handler = handler; return this }
      transform(response: Response) { this.handler?.element({ setInnerContent: (html) => written.push(html) }); return response }
    })
    injectWatchSummary(new Response('<main></main>', { headers: { 'content-type': 'text/html' } }), reading)
    expect(written).toHaveLength(1)
    expect(written[0]).toMatch(/^<noscript><section class="watch-summary"[\s\S]*<\/section><\/noscript>$/)
  })

  it('applies to the watch document only', () => {
    expect(isWatchDocument('/watch')).toBe(true)
    expect(isWatchDocument('/connect')).toBe(false)
  })
})


describe('document snapshot boundary', () => {
  const request = new Request('https://spicy.trade/watch', { headers: { Authorization: 'Bearer private', Cookie: 'session=private' } })

  it('reads anonymously and clears the latency timer after success', async () => {
    vi.useFakeTimers()
    try {
      const serve = vi.fn(async (input: Request) => {
        expect(input.headers.get('Authorization')).toBeNull()
        expect(input.headers.get('Cookie')).toBeNull()
        expect(new URL(input.url).pathname).toBe('/api/public-snapshot')
        return Response.json(snapshot)
      })
      expect(await readPublicSnapshotForDocument(request, serve)).toEqual(snapshot)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it.each([
    async () => new Response(null, { status: 502 }),
    async () => Response.json({ invalid: true }),
    async () => new Response('invalid json'),
    async () => { throw new Error('unavailable') },
  ])('reports an unusable snapshot as unavailable', async (serve) => {
    expect(await readPublicSnapshotForDocument(request, serve)).toBeUndefined()
  })

  it('bounds a stalled read by the document latency budget', async () => {
    vi.useFakeTimers()
    try {
      const result = readPublicSnapshotForDocument(request, () => new Promise(() => undefined))
      await vi.advanceTimersByTimeAsync(SUMMARY_TIMEOUT_MS)
      expect(await result).toBeUndefined()
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })
})
