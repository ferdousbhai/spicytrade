import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { z } from 'zod'

import { type JsonValue } from '../domain/json-payload'
import {
  MarketQuoteSchema,
  MarketQuotesSchema,
  type MarketQuote,
  type PublicTicker,
  type Ticker,
} from '../domain/market'
import { TASTYTRADE_CONNECTED_COOKIE } from '../domain/tastytrade-connection'
import { LiveMarketEventSchema } from '../server/market-feed-contracts'
import { startPoller } from './poller'
import { createReactiveCollection, useCollection } from './reactive-store'

/** The feed streams prices; this re-reads the volatility and range figures it does not carry. */
export const QUOTE_REFETCH_MS = 60 * 1_000

/**
 * Quotes read on this member's own tastytrade login. In memory only: they are licensed to be
 * shown to that member, so nothing here reaches storage, and a disconnect empties it.
 */
export const quoteCollection = createReactiveCollection({
  getKey: (quote) => quote.symbol,
  schema: MarketQuoteSchema,
})

const listeners = new Set<() => void>()
let endedHere = false

function readConnected(): boolean {
  return !endedHere && document.cookie.split('; ').includes(`${TASTYTRADE_CONNECTED_COOKIE}=1`)
}

function subscribeConnection(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Whether this browser holds a tastytrade login. The server render never does. */
export function useTastytradeConnected(): boolean {
  return useSyncExternalStore(subscribeConnection, readConnected, () => false)
}

function forgetQuotes(): void {
  endedHere = true
  const held = [...quoteCollection.keys()]
  if (held.length) quoteCollection.delete(held)
  for (const listener of listeners) listener()
}

const ConnectAnswerSchema = z.object({ url: z.url({ protocol: /^https$/ }) })

/** Leaves for tastytrade's approval page, and comes back to the page it was called from. */
export async function connectTastytrade(): Promise<void> {
  const returnTo = encodeURIComponent(window.location.pathname)
  const response = await fetch(`/api/brokers/tastytrade/web?returnTo=${returnTo}`, { method: 'POST' })
  if (!response.ok) throw new Error(`Connect failed (${response.status})`)
  window.location.assign(ConnectAnswerSchema.parse(await response.json()).url)
}

export async function disconnectTastytrade(): Promise<void> {
  const response = await fetch('/api/brokers/tastytrade/web', { method: 'DELETE' })
  if (!response.ok) throw new Error(`Disconnect failed (${response.status})`)
  forgetQuotes()
}

/** A refresh replaces the row, except for a streamed price that is newer than the refresh. */
export function applyMemberQuotes(quotes: readonly MarketQuote[]): void {
  for (const quote of quotes) {
    const held = quoteCollection.get(quote.symbol)
    if (!held) {
      quoteCollection.insert(quote)
      continue
    }
    const { change, changePercent, price, updatedAt } = held
    const next = Date.parse(updatedAt) > Date.parse(quote.updatedAt)
      ? { ...quote, change, changePercent, price, updatedAt }
      : quote
    quoteCollection.update(quote.symbol, (draft) => {
      // An optional reading the provider stopped reporting is gone, not unchanged; the store
      // merges drafts, so it has to be unset explicitly.
      for (const key of MarketQuoteSchema.keyof().options) Object.assign(draft, { [key]: next[key] })
    })
  }
}

/** Apply one streamed tick to a quote already on screen. */
export function applyLiveMarketEvent(untrusted: JsonValue): void {
  const event = LiveMarketEventSchema.parse(untrusted)
  if (!quoteCollection.get(event.symbol)) return
  quoteCollection.update(event.symbol, (quote) => {
    if (event.price === undefined && event.change === undefined) return
    if (Date.parse(event.timestamp) < Date.parse(quote.updatedAt)) return
    const priorClose = quote.price - quote.change
    if (event.price !== undefined) quote.price = event.price
    if (event.change !== undefined) quote.change = event.change
    else if (event.price !== undefined && priorClose > 0) quote.change = event.price - priorClose
    // Only a frame that carried a price alongside the change implies a new close; a change-only
    // frame leaves the price stale, so the stored pair's close still rules.
    const referenceClose = event.price !== undefined && event.change !== undefined
      ? quote.price - quote.change
      : priorClose
    if (referenceClose > 0) quote.changePercent = (quote.change / referenceClose) * 100
    quote.updatedAt = event.timestamp
  })
}

export async function loadMemberQuotes(symbols: string, signal: AbortSignal): Promise<void> {
  const response = await fetch(`/api/market-quotes?symbols=${encodeURIComponent(symbols)}`, { signal })
  if (response.status === 401) {
    forgetQuotes()
    return
  }
  if (!response.ok) throw new Error(`Quote read failed (${response.status})`)
  const { quotes } = MarketQuotesSchema.parse(await response.json())
  if (!signal.aborted && !endedHere) applyMemberQuotes(quotes)
}

export type MemberQuotes = {
  connected: boolean
  /** The last read failed, so what is on screen may be old or missing. */
  failed: boolean
  tickers: readonly Ticker[]
}

/** `tickers` with this member's quotes on them, kept fresh while the page is visible. */
export function useMemberQuotes(tickers: readonly PublicTicker[]): MemberQuotes {
  const connected = useTastytradeConnected()
  const { data: quotes } = useCollection(quoteCollection)
  const [failed, setFailed] = useState(false)
  const symbols = useMemo(() => tickers.map((ticker) => ticker.symbol).sort().join(','), [tickers])

  useEffect(() => {
    if (!connected || !symbols) return
    return startPoller(
      (signal) => loadMemberQuotes(symbols, signal),
      ({ error }) => setFailed(error !== undefined),
      QUOTE_REFETCH_MS,
    )
  }, [connected, symbols])

  const quoted = useMemo(() => {
    if (!connected || !quotes.length) return tickers
    const bySymbol = new Map(quotes.map((quote) => [quote.symbol, quote]))
    return tickers.map((ticker) => {
      const quote = bySymbol.get(ticker.symbol)
      return quote ? { ...ticker, ...quote } : ticker
    })
  }, [connected, quotes, tickers])
  return { connected, failed: connected && failed, tickers: quoted }
}

/** One page's symbol, for the pages that stand alone outside the watchlist. */
export function useMemberQuote(ticker: PublicTicker): Ticker {
  const { name, symbol } = ticker
  const assetType = ticker.assetType
  const tickers = useMemo(() => [{ ...(assetType && { assetType }), name, symbol }], [assetType, name, symbol])
  return useMemberQuotes(tickers).tickers[0]!
}

/** Runs a connect or disconnect request, holding its progress and failure for the control. */
export function useConnectionAction(action: () => Promise<void>) {
  const [phase, setPhase] = useState<'idle' | 'working' | 'failed'>('idle')
  const run = useCallback(() => {
    setPhase('working')
    action().then(() => setPhase('idle'), () => setPhase('failed'))
  }, [action])
  return { phase, run }
}
