import { z } from 'zod'

import { EquitySymbolSchema, MAX_PROVIDER_LABEL_LENGTH } from '../domain/instrument'
import { jsonNumber, type JsonObject } from '../domain/json-payload'
import { MAX_LIVE_STREAM_SYMBOLS } from '../domain/watchlist'
import { sha256Base64Url } from './digest'

/** A dxLink login: a bearer token for one tastytrade customer, and the socket that accepts it. */
const QuoteTokenSchema = z.strictObject({ token: z.string().min(1), url: z.string().startsWith('wss://') })
export type QuoteToken = z.infer<typeof QuoteTokenSchema>

/** Carries the member's quote token from `/api/stream` to their relay; it never reaches a browser. */
const QUOTE_TOKEN_HEADER = 'X-Relay-Quote-Token'

/** The request a member's relay is opened with; any copy of the header a caller sent is replaced. */
export function relayRequest(request: Request, url: URL, quoteToken: QuoteToken): Request {
  const headers = new Headers(request.headers)
  headers.delete('Cookie')
  headers.set(QUOTE_TOKEN_HEADER, JSON.stringify(quoteToken))
  return new Request(url, { headers })
}

export function quoteTokenFromRequest(request: Request): QuoteToken {
  return QuoteTokenSchema.parse(JSON.parse(request.headers.get(QUOTE_TOKEN_HEADER) ?? 'null'))
}

/**
 * The relay that serves one member. Named by a digest of their own quote token, so two members
 * can never share an upstream login, which tastytrade's terms forbid, and the name reveals nothing.
 */
export async function memberFeedInstance(token: string): Promise<string> {
  return `member:${await sha256Base64Url(token)}`
}

/**
 * How often a browser announces it is still reading the live feed. The relay derives its idle
 * cutoff from this and the browser sends on it, so both ends read the one constant.
 */
export const CLIENT_HEARTBEAT_MS = 30_000

export const MarketFeedSymbolsSchema = z.array(EquitySymbolSchema)
  .min(1)
  .max(MAX_LIVE_STREAM_SYMBOLS)

export const LiveMarketEventSchema = z.object({
  type: z.literal('market'),
  symbol: EquitySymbolSchema,
  price: z.number().finite().positive().optional(),
  change: z.number().finite().optional(),
  bid: z.number().finite().positive().optional(),
  ask: z.number().finite().positive().optional(),
  timestamp: z.string().datetime(),
})

export type LiveMarketEvent = z.infer<typeof LiveMarketEventSchema>

/**
 * The feed status's optional detail is one line of this Worker's own wording shown beside the
 * status dot; a named budget of about one line at phone width, refusing a runaway message.
 */
const MAX_FEED_STATUS_DETAIL_LENGTH = 160

export const MarketFeedStatusSchema = z.object({
  asOf: z.string().datetime(),
  detail: z.string().max(MAX_FEED_STATUS_DETAIL_LENGTH).optional(),
  state: z.enum(['connecting', 'live', 'reconnecting', 'degraded']),
  type: z.literal('feed-status'),
})

export type MarketFeedStatus = z.infer<typeof MarketFeedStatusSchema>

// One interactive Greeks RPC subscribes to these contracts on the shared DXLink socket,
// derived from the same per-reader subscription budget the live stream uses.
export const MAX_OPTION_GREEKS_CONTRACTS = MAX_LIVE_STREAM_SYMBOLS

export const OptionStreamerSymbolSchema = z.string()
  .trim()
  .max(MAX_PROVIDER_LABEL_LENGTH)
  .regex(new RegExp(`^\\.[A-Z0-9.]{1,${MAX_PROVIDER_LABEL_LENGTH - 1}}$`))

const OptionGreeksEventSchema = z.object({
  delta: z.number().finite(),
  eventAt: z.string().datetime(),
  gamma: z.number().finite(),
  impliedVolatility: z.number().finite().nonnegative(),
  impliedVolatilityUnit: z.literal('decimal_ratio'),
  optionPrice: z.number().finite().nonnegative(),
  receivedAt: z.string().datetime(),
  rho: z.number().finite(),
  source: z.literal('tastytrade-dxlink'),
  streamerSymbol: OptionStreamerSymbolSchema,
  theta: z.number().finite(),
  vega: z.number().finite(),
})

export type OptionGreeksEvent = z.infer<typeof OptionGreeksEventSchema>

export const OptionGreeksReadResultSchema = z.object({
  asOf: z.string().datetime(),
  greeks: z.array(OptionGreeksEventSchema).max(MAX_OPTION_GREEKS_CONTRACTS),
  impliedVolatilityUnit: z.literal('decimal_ratio'),
  source: z.literal('tastytrade-dxlink'),
})

export type OptionGreeksReadResult = z.infer<typeof OptionGreeksReadResultSchema>

/** Validate the bounded, exact broker streamer symbols accepted by the public DO RPC. */
export function parseOptionStreamerSymbols(value: readonly string[]): string[] {
  const parsed = z.array(OptionStreamerSymbolSchema)
    .min(1)
    .max(MAX_OPTION_GREEKS_CONTRACTS)
    .parse(value)
  return [...new Set(parsed)]
}

/**
 * A provider epoch-millisecond instant as ISO text, or undefined for one that is not a positive
 * safe integer or lies past ECMAScript's maximum time value (the largest instant a `Date` holds).
 */
export function isoFromEpoch(epoch: number | undefined): string | undefined {
  if (epoch === undefined || epoch <= 0 || !Number.isSafeInteger(epoch)) return undefined
  const date = new Date(epoch)
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
}

/** Parse one compact dxFeed Greeks row, rejecting partial or non-finite observations. */
export function optionGreeksFromRow(
  row: JsonObject,
  receivedAt = new Date(),
): OptionGreeksEvent | undefined {
  const streamerSymbol = OptionStreamerSymbolSchema.safeParse(row.eventSymbol)
  const eventAt = isoFromEpoch(jsonNumber(row.time))
  const optionPrice = jsonNumber(row.price)
  const impliedVolatility = jsonNumber(row.volatility)
  const delta = jsonNumber(row.delta)
  const gamma = jsonNumber(row.gamma)
  const theta = jsonNumber(row.theta)
  const rho = jsonNumber(row.rho)
  const vega = jsonNumber(row.vega)
  if (!streamerSymbol.success
    || eventAt === undefined
    || optionPrice === undefined
    || optionPrice < 0
    || impliedVolatility === undefined
    || impliedVolatility < 0
    || delta === undefined
    || gamma === undefined
    || theta === undefined
    || rho === undefined
    || vega === undefined
    || !Number.isFinite(receivedAt.getTime())) return undefined
  return OptionGreeksEventSchema.parse({
    delta,
    eventAt,
    gamma,
    impliedVolatility,
    impliedVolatilityUnit: 'decimal_ratio',
    optionPrice,
    receivedAt: receivedAt.toISOString(),
    rho,
    source: 'tastytrade-dxlink',
    streamerSymbol: streamerSymbol.data,
    theta,
    vega,
  })
}

type SymbolWait<T> = {
  received: Map<string, T>
  reject: (error: Error) => void
  resolve: (received: Map<string, T>) => void
  settled: boolean
  symbols: readonly string[]
  timeout: ReturnType<typeof setTimeout>
}

type SymbolWaitLease<T> = {
  promise: Promise<T>
  release: () => void
}

/**
 * Overlapping bounded RPC waiters that share one upstream subscription per symbol. Each waiter
 * settles when every symbol it named has delivered, or when its own timeout fires; the refcount
 * is what tells the relay which symbols are still demanded once a waiter releases.
 */
class SymbolWaitRegistry<T> {
  private nextRequestId = 0
  private readonly requests = new Map<number, SymbolWait<T>>()
  private readonly symbolRefCounts = new Map<string, number>()

  constructor(private readonly label: string) {}

  register(symbols: readonly string[], timeoutMs: number): SymbolWaitLease<Map<string, T>> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error(`The ${this.label} timeout must be a positive number of milliseconds.`)
    }
    const requestId = ++this.nextRequestId
    let resolvePromise!: (received: Map<string, T>) => void
    let rejectPromise!: (error: Error) => void
    const promise = new Promise<Map<string, T>>((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })
    const request: SymbolWait<T> = {
      received: new Map(),
      reject: rejectPromise,
      resolve: resolvePromise,
      settled: false,
      symbols,
      timeout: setTimeout(() => this.timeout(requestId), timeoutMs),
    }
    this.requests.set(requestId, request)
    for (const symbol of symbols) {
      this.symbolRefCounts.set(symbol, (this.symbolRefCounts.get(symbol) ?? 0) + 1)
    }
    let released = false
    return {
      promise,
      release: () => {
        if (released) return
        released = true
        clearTimeout(request.timeout)
        this.requests.delete(requestId)
        for (const symbol of symbols) {
          const count = (this.symbolRefCounts.get(symbol) ?? 1) - 1
          if (count > 0) this.symbolRefCounts.set(symbol, count)
          else this.symbolRefCounts.delete(symbol)
        }
      },
    }
  }

  deliver(symbol: string, value: T): void {
    for (const request of this.requests.values()) {
      if (request.settled || !request.symbols.includes(symbol)) continue
      request.received.set(symbol, value)
      if (request.received.size !== request.symbols.length) continue
      request.settled = true
      clearTimeout(request.timeout)
      request.resolve(request.received)
    }
  }

  demandSymbols(): Set<string> {
    return new Set(this.symbolRefCounts.keys())
  }

  get activeRequestCount(): number {
    return this.requests.size
  }

  private timeout(requestId: number): void {
    const request = this.requests.get(requestId)
    if (!request || request.settled) return
    request.settled = true
    const missing = request.symbols.filter((symbol) => !request.received.has(symbol))
    request.reject(new Error(`Timed out waiting for ${this.label}: ${missing.join(', ')}.`))
  }
}

type OptionGreeksLease = SymbolWaitLease<OptionGreeksEvent[]>

/** Account for overlapping bounded RPC waiters while sharing one upstream subscription. */
export class OptionGreeksRequestRegistry {
  private readonly waits = new SymbolWaitRegistry<OptionGreeksEvent>('option Greeks')

  register(symbols: readonly string[], timeoutMs: number): OptionGreeksLease {
    const requested = parseOptionStreamerSymbols(symbols)
    const lease = this.waits.register(requested, timeoutMs)
    return {
      promise: lease.promise.then((received) => requested.map((symbol) => received.get(symbol)!)),
      release: lease.release,
    }
  }

  accept(event: OptionGreeksEvent): void {
    this.waits.deliver(event.streamerSymbol, event)
  }

  demandSymbols(): Set<string> {
    return this.waits.demandSymbols()
  }

  get activeRequestCount(): number {
    return this.waits.activeRequestCount
  }
}

/** Validate the entire subscription before normalization can change its cardinality. */
function parseMarketFeedSymbols(value: readonly string[]): string[] {
  return [...new Set(MarketFeedSymbolsSchema.parse(value))]
}

export function parseRequestedSymbols(url: URL): string[] {
  const parameters = url.searchParams.getAll('symbols')
  if (parameters.length !== 1) throw new Error('Exactly one symbols parameter is required.')
  return parseMarketFeedSymbols(parameters[0]!.split(','))
}

export function isSameOriginWebSocketRequest(request: Request): boolean {
  const origin = request.headers.get('Origin')
  return origin === new URL(request.url).origin
}
