import { createElement } from 'react'
import { render } from '@testing-library/react'
import { vi } from 'vitest'

import { MarketScreen } from '../../src/components/market-screen'
import { marketSnapshotFixture, marketTickersFixture } from './market'

type MarketScreenProps = Parameters<typeof MarketScreen>[0]

/**
 * Renders `MarketScreen` for a connected member against the shared fixtures. `symbol` is a convenience
 * over passing `selected` directly: it looks the ticker up by symbol in whichever
 * `tickers` array applies — the override if the caller passed one, else the fixture's —
 * so a test that only cares which row starts selected doesn't repeat that lookup itself.
 * This lives outside `./market` (a plain data module several node-environment tests
 * import) because pulling in React Testing Library there would drag a DOM renderer into
 * suites that never touch jsdom.
 */
export function renderMarketScreen(overrides: Partial<MarketScreenProps> & { symbol?: string } = {}): void {
  const { symbol, ...rest } = overrides
  const snapshot = marketSnapshotFixture()
  const tickers = rest.tickers ?? marketTickersFixture
  const selected = rest.selected ?? (symbol === undefined
    ? tickers[0]!
    : tickers.find((ticker) => ticker.symbol === symbol)!)
  render(createElement(MarketScreen, {
    catalysts: snapshot.catalysts,
    connected: true,
    onSelectTicker: () => undefined,
    onTogglePinned: () => undefined,
    pinnedSymbols: [],
    quotesFailed: false,
    signedIn: true,
    tickers,
    ...rest,
    selected,
  }))
}

/** A focus-card endpoint's answer, keyed by the path the card asks. */
type FocusCardAnswers = Partial<Record<'/api/public-symbol-evidence' | '/api/public-year-candles', () => Response>>

/**
 * Answers every request the market screen makes: no evidence, no year series, and an empty
 * catalyst read and search, unless `answers` replaces one. Returns the mock so a test can read
 * which paths were asked.
 */
export function stubFocusCardFetch(answers: FocusCardAnswers = {}): ReturnType<typeof vi.fn> {
  const routes = {
    '/api/public-symbol-evidence': () => Response.json({ evidence: [] }),
    '/api/public-year-candles': () => Response.json({ series: [] }),
    ...answers,
  } satisfies FocusCardAnswers
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    const route = Object.entries(routes).find(([path]) => url.startsWith(path))
    return route ? route[1]() : Response.json({ catalysts: [], ran: false })
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}
