import { chunked } from '../domain/chunked'
import { errorName, toError } from '../domain/failure'
import { EquitySymbolSchema, equitySymbolFromModelText } from '../domain/instrument'
import {
  MarketSnapshotSchema,
  type MarketQuote,
  type MarketSnapshot,
  type PublicSymbolLookup,
  type PublicTicker,
} from '../domain/market'
import {
  createTastytradeClient,
  memoryTokenStore,
  TastytradeApiError,
  TastytradeAuthError,
  TastytradeOutcomeUnknownError,
  TastytradeTransportError,
  type RequestOptions,
} from 'tasty-agent/tastytrade'
import { type AppEnv } from './env'
import {
  readUpcomingCatalysts,
  readUpcomingCatalystsForSymbol,
} from './catalysts'
import { ensureInternalWatchlistSymbols, readInternalWatchlistCatalogCandidates } from './internal-watchlist'
import {
  envelopeRows,
  jsonObject,
  jsonObjectOrEmpty,
  jsonText,
  type JsonObject,
  type JsonValue,
} from '../domain/json-payload'
import { readStoredSecret } from './secrets'
import {
  missingInstrumentCatalogSymbols,
  loadInstrumentCatalog,
  persistInstrumentCatalog,
  readInstrumentCatalog,
  type InstrumentCatalogRefresh,
  unresolvedInstrumentCatalogItem,
} from './instrument-catalog'
import {
  marketClosesAtFromTastytradeSession,
  marketOpensAtFromTastytradeSession,
  marketStateFromTastytradeSession,
  normalizeTastytradeMarketQuote,
  publicTickerFromCatalog,
  strictTastytradeRows,
  tastytradeRowsByRequestedSymbol,
} from './tastytrade-market-normalization'
import { defineSeam, type SeamValue } from './seam'
import { clearOptionChainCache } from './option-chain-cache'
import { searchInstrumentCatalog } from './symbol-search'
import { loadStoredPublicMarketUniverse } from './public-market-universe'
import { readLatestDailyBrief } from './daily-brief-store'
import {
  BrokerCredentialMissingError,
  type BrokerCredential,
} from './broker-credential'
import {
  claimMarketRefresh,
  renewMarketRefresh,
  persistMarketSession,
  readStoredMarketSession,
  releaseMarketRefresh,
} from './tastytrade-market-store'
import { MAX_YAHOO_CANDLES_PER_TICK, readYahooDailySummaries, refreshYahooDailyCandles } from './yahoo-daily-candles'
import { refreshStaleYahooEarnings } from './yahoo-positioning'
import { CallerVisibleError } from './caller-visible-error'
import { type QuoteToken } from './market-feed-contracts'

export const USER_AGENT = 'Spice/0.1'
/**
 * The symbols one tastytrade request names. tastytrade's market-data endpoint documents a
 * combined limit of 100 symbols per request, and every symbol-listing read here — metrics,
 * quotes, the equity instruments catalog — pages by this one figure. It is deliberately
 * independent of how long the watchlist grows: the list is paged into requests, never sent as
 * one URL. D1 persistence does not borrow it; storage chunks by `d1-limits`.
 */
export const BROKER_SYMBOL_CHUNK_SIZE = 100
/**
 * How long one tastytrade request may take before it is abandoned. A named budget, the owner's
 * judgment rather than a provider figure: long enough for tastytrade's slowest ordinary read, and
 * short enough that one hung request fails promptly. A full snapshot needs several batches;
 * its refresh claim is renewed while that work remains in flight.
 */
export const TASTYTRADE_REQUEST_TIMEOUT_MS = 20_000
// This store holds only the Worker's market-data token, as a settled value: the shared client
// keeps a pending refresh to itself. A per-request account token is never stored, because this
// module state is shared by every isolate user.
const marketTokens = memoryTokenStore()

export function apiBase(env: AppEnv) {
  return env.TASTYTRADE_API_BASE || 'https://api.tastyworks.com'
}

function safeEndpoint(path: string): string {
  return path.split('?')[0]!.replace(/\/accounts\/[^/]+/g, '/accounts/[redacted]')
}

type BrokerRequestGate = ReturnType<NonNullable<AppEnv['BROKER_GATE']>['getByName']>

export type BrokerMutationLease = {
  renew(): Promise<void>
}

/** The account's mutation lease lapsed before the next broker step, so nothing further was sent. */
class BrokerMutationLeaseExpiredError extends CallerVisibleError {
  constructor() {
    super('BrokerMutationLeaseExpired')
    this.name = 'BrokerMutationLeaseExpiredError'
  }
}

function requestGate(env: AppEnv, accountNumber?: string): BrokerRequestGate {
  // Broker coordination is part of the provider safety boundary. Validate the
  // binding before reading credentials so a misbound deployment cannot silently
  // bypass request throttling.
  const namespace = env.BROKER_GATE
  if (!namespace) throw new CallerVisibleError('TastytradeCoordinatorUnavailable')
  // A rate budget belongs to one broker account, so two members' account work must not
  // share a gate. Market requests and initial account discovery have no account number.
  return namespace.getByName(accountNumber ? `tastytrade:${accountNumber}` : 'tastytrade:market')
}

/**
 * Serialize one broker read-modify-write sequence across Worker isolates. Renewals
 * are explicit so callers can prove the durable lease is still theirs immediately
 * before each broker mutation. A failed cleanup must not obscure an accepted or
 * ambiguous broker result; the persisted lease expires on its own as a backstop.
 */
export async function withBrokerMutationLease<T>(
  env: AppEnv,
  accountNumber: string,
  operation: (lease: BrokerMutationLease) => Promise<T>,
): Promise<T> {
  if (!accountNumber) throw new CallerVisibleError('TastytradeAccount:invalid-account-number')
  const gate = requestGate(env, accountNumber)
  const token = await gate.acquireMutation()
  try {
    return await operation({
      renew: async () => {
        if (!await gate.renewMutation(token)) throw new BrokerMutationLeaseExpiredError()
      },
    })
  } finally {
    try {
      await gate.releaseMutation(token)
    } catch {
      console.error('BrokerMutationLeaseReleaseFailed')
    }
  }
}

/**
 * Explicit GET-only allowlist of broker endpoints that may spend the Worker's own credential:
 * instrument names and the trading session. tastytrade licenses its market data to one customer
 * at a time, so no quote, metrics (earnings dates included), chain, or quote-token path is here, and the Worker's login cannot price anything for anyone. Every other path or method
 * (accounts, customers, private watchlists, order writes, path traversals) requires a
 * caller-presented credential and can never fall back to the Worker's stored grant.
 */
const WORKER_MARKET_EXACT_PATHS = new Set([
  '/market-time/equities/sessions/current',
  '/instruments/equities',
])

function isWorkerMarketRequest(path: string, method: string | undefined): boolean {
  if (method !== undefined && method.toUpperCase() !== 'GET') return false
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return false
  const rawPathname = path.split(/[?#]/, 1)[0]!
  let resolvedPathname: string
  try {
    resolvedPathname = new URL(rawPathname, 'https://api.tastyworks.com').pathname
  } catch {
    return false
  }
  if (resolvedPathname !== rawPathname) return false
  for (const rawSegment of resolvedPathname.split('/')) {
    let decoded: string
    try {
      decoded = decodeURIComponent(rawSegment)
    } catch {
      return false
    }
    if (decoded === '.' || decoded === '..') return false
  }
  return WORKER_MARKET_EXACT_PATHS.has(resolvedPathname)
}

function accountNumberFromPath(path: string): string | undefined {
  if (!path.startsWith('/accounts/')) return undefined
  const encoded = path.slice('/accounts/'.length).split(/[/?]/, 1)[0]
  if (!encoded) throw new CallerVisibleError('TastytradeAccount:invalid-path-account')
  // A non-empty segment either decodes to non-empty text or throws on a malformed escape.
  try {
    return decodeURIComponent(encoded)
  } catch {
    throw new CallerVisibleError('TastytradeAccount:invalid-path-account')
  }
}

/**
 * A client for one request's lane. Only explicit GET market-data paths spend the Worker's own
 * grant, whose secrets are read only when a token has to be minted. Every other path or method
 * spends the caller's credential and nothing else: the shared client neither refreshes nor retries
 * a caller-minted token.
 */
function laneClient(env: AppEnv, memberToken: string | undefined, gate: BrokerRequestGate) {
  const common = {
    apiBase: apiBase(env),
    gate: { acquire: () => gate.acquire() },
    timeoutMs: TASTYTRADE_REQUEST_TIMEOUT_MS,
    userAgent: USER_AGENT,
  }
  if (memberToken !== undefined) return createTastytradeClient({ ...common, accessToken: memberToken })
  return createTastytradeClient({
    ...common,
    clientSecret: () => readStoredSecret(env.TASTYTRADE_CLIENT_SECRET, 'TASTYTRADE_CLIENT_SECRET'),
    refreshToken: () => readStoredSecret(env.TASTYTRADE_REFRESH_TOKEN, 'TASTYTRADE_REFRESH_TOKEN'),
    tokenStore: marketTokens,
  })
}

function accountToken(credential: BrokerCredential | undefined): string {
  if (credential?.broker !== 'tastytrade' || !credential.accessToken.trim()) throw new BrokerCredentialMissingError()
  return credential.accessToken
}

/**
 * Restates a shared-client failure in this repository's vocabulary. No provider text crosses:
 * an API refusal keeps only its status and the redacted endpoint, and anything the broker may
 * still have acted on (a 5xx, a timeout, no response) is named ambiguous, which is what makes
 * mutation callers quarantine rather than retry.
 */
function restated(error: Error | undefined, path: string): Error {
  const endpoint = safeEndpoint(path)
  const named = (message: string, name: string) => Object.assign(new Error(message), { name })
  // An unanswered mutation arrives wrapped; its status, when the broker sent one, is kept.
  const apiError = error instanceof TastytradeOutcomeUnknownError ? error.cause : error
  if (apiError instanceof TastytradeApiError) {
    const ambiguous = apiError.ambiguous || error instanceof TastytradeOutcomeUnknownError
    return named(`TastytradeApi:${apiError.status}:${endpoint}`, ambiguous ? 'TastytradeApiAmbiguousError' : 'TastytradeApiError')
  }
  if (error instanceof TastytradeAuthError) {
    if (error.reason === 'missing-token') return new CallerVisibleError('TastytradeAuth:missing-token')
    if (error.reason === 'invalid-lifetime') return new CallerVisibleError('TastytradeAuth:invalid-token-lifetime')
    return new Error(`TastytradeAuth:${error.status ?? 'no-response'}`)
  }
  // No response, a body that could not be read, or anything else: the broker may have acted, so
  // a mutation caller must quarantine rather than read this as a refusal.
  const reason = error instanceof TastytradeOutcomeUnknownError || error instanceof TastytradeTransportError
    ? 'no-response'
    : 'unreadable-response'
  return named(`TastytradeApi:${reason}:${endpoint}`, 'TastytradeApiAmbiguousError')
}

type TastyRequestInit = Pick<RequestOptions, 'body' | 'method' | 'signal'>

export async function tastyRequest(
  env: AppEnv,
  path: string,
  init: TastyRequestInit = {},
  credential?: BrokerCredential,
): Promise<JsonValue> {
  // A presented credential is always the one spent. Without one, only explicit GET market-data
  // requests may spend the Worker's own grant; everything else checks the caller credential before any platform or network I/O; market requests retain the
  // coordinator-first failure order before stored secrets are read.
  const memberToken = credential === undefined && isWorkerMarketRequest(path, init.method)
    ? undefined
    : accountToken(credential)
  const gate = requestGate(env, accountNumberFromPath(path))
  try {
    return await laneClient(env, memberToken, gate).request(path, { ...init, raw: true })
  } catch (cause) {
    throw restated(toError(cause), path)
  }
}

export type CustomerAccountRecord = {
  accountNumber: string
  accountType?: string
  marginOrCash?: string
}

async function listCustomerAccounts(
  env: AppEnv,
  credential: BrokerCredential | undefined,
): Promise<CustomerAccountRecord[]> {
  const payload = await tastyRequest(env, '/customers/me/accounts', {}, credential)
  const rows = envelopeRows(payload)
  if (!rows) throw new CallerVisibleError('TastytradeAccount:invalid-accounts')
  const accounts: CustomerAccountRecord[] = []
  for (const item of rows) {
    const row = jsonObject(item)
    if (!row) throw new CallerVisibleError('TastytradeAccount:invalid-account')
    const account = jsonObject(row.account ?? row)
    if (!account) throw new CallerVisibleError('TastytradeAccount:invalid-account')
    if (account['is-closed'] === true) continue
    const accountNumber = jsonText(account['account-number'])
    if (!accountNumber) throw new CallerVisibleError('TastytradeAccount:not-found')
    const accountType = jsonText(account['account-type-name'])
    const marginOrCash = jsonText(account['margin-or-cash'])
    const record: CustomerAccountRecord = { accountNumber }
    if (accountType) record.accountType = accountType
    if (marginOrCash) record.marginOrCash = marginOrCash
    accounts.push(record)
  }
  return accounts
}

async function resolveAccountNumber(
  env: AppEnv,
  credential: BrokerCredential | undefined,
): Promise<string> {
  const accounts = await listCustomerAccounts(env, credential)
  if (accounts.length === 0) throw new CallerVisibleError('TastytradeAccount:not-found')
  if (accounts.length !== 1) throw new CallerVisibleError('TastytradeAccount:explicit-account-required')
  return accounts[0]!.accountNumber
}

async function loadQuoteToken(env: AppEnv, credential: BrokerCredential): Promise<QuoteToken> {
  const data = jsonObjectOrEmpty(jsonObjectOrEmpty(await tastyRequest(env, '/api-quote-tokens', {}, credential)).data)
  const token = jsonText(data.token)
  const url = jsonText(data['dxlink-url'])
  if (!token || !url || !url.startsWith('wss://')) throw new CallerVisibleError('TastytradeQuoteToken:invalid')
  return { token, url }
}

/** A missing store is a fault, never an empty brief. */
async function loadStoredBrief(env: AppEnv): Promise<MarketSnapshot['brief']> {
  if (!env.DB) throw new CallerVisibleError('DailyBrief:store-unavailable')
  return readLatestDailyBrief(env.DB)
}

/**
 * Quotes and volatility for `symbols` on the member's own login, for that member alone: nothing
 * here is stored or cached. A symbol tastytrade does not answer for is left out, which the
 * screen shows as a row with no quote.
 */
async function loadMemberQuotes(
  env: AppEnv,
  symbols: readonly string[],
  credential: BrokerCredential,
): Promise<MarketQuote[]> {
  const metrics: JsonObject[] = []
  const quotes: JsonObject[] = []
  // Both reads name every symbol in the query string, so a long watchlist is paged.
  for (const chunk of chunked(symbols, BROKER_SYMBOL_CHUNK_SIZE)) {
    const marketDataQuery = chunk.map((symbol) => `equity=${encodeURIComponent(symbol)}`).join('&')
    const [metricRows, marketDataPayload] = await Promise.all([
      loadMetricRows(env, chunk, credential),
      tastyRequest(env, `/market-data/by-type?${marketDataQuery}`, {}, credential),
    ])
    metrics.push(...metricRows)
    quotes.push(...strictTastytradeRows(marketDataPayload, 'TastytradeMarketData'))
  }
  const metricBySymbol = tastytradeRowsByRequestedSymbol(metrics, symbols, 'TastytradeMetrics')
  const quoteBySymbol = tastytradeRowsByRequestedSymbol(quotes, symbols, 'TastytradeMarketData')
  const answered = symbols.flatMap((symbol) => {
    const metricRow = metricBySymbol.get(symbol)
    const quoteRow = quoteBySymbol.get(symbol)
    return metricRow && quoteRow ? [normalizeTastytradeMarketQuote(symbol, metricRow, quoteRow)] : []
  })
  if (answered.length < symbols.length) console.warn('MarketSymbolsDropped', symbols.length - answered.length)
  return answered
}

async function loadMetricRows(
  env: AppEnv,
  symbols: readonly string[],
  credential: BrokerCredential,
): Promise<JsonObject[]> {
  const query = symbols.map(encodeURIComponent).join(',')
  return strictTastytradeRows(
    await tastyRequest(env, `/market-metrics?symbols=${query}`, {}, credential),
    'TastytradeMetrics',
  )
}

function equityInstrumentPath(symbols: readonly string[]): string {
  const query = symbols.map((symbol) => `symbol[]=${encodeURIComponent(symbol)}`).join('&')
  return `/instruments/equities?per-page=${symbols.length}&${query}`
}

async function loadTastytradeInstrumentCatalog(
  env: AppEnv,
  symbols: readonly string[],
  now: Date,
) {
  return loadInstrumentCatalog(
    symbols,
    (chunk) => tastyRequest(env, equityInstrumentPath(chunk)),
    BROKER_SYMBOL_CHUNK_SIZE,
    now,
  )
}

/** A catalog load's resolved rows, and an unresolved placeholder for every symbol it missed. */
async function persistLoadedCatalog(
  env: AppEnv,
  loaded: Awaited<ReturnType<typeof loadTastytradeInstrumentCatalog>>,
  now: Date,
): Promise<void> {
  await persistInstrumentCatalog(env, [
    ...loaded.items,
    ...loaded.missingSymbols.map((symbol) => unresolvedInstrumentCatalogItem(symbol, now)),
  ])
}

export async function refreshTastytradeInstrumentCatalog(
  env: AppEnv,
  symbols: readonly string[],
  now = new Date(),
): Promise<InstrumentCatalogRefresh> {
  const result = await loadTastytradeInstrumentCatalog(env, symbols, now)
  await persistLoadedCatalog(env, result, now)
  return {
    missingSymbols: result.missingSymbols,
    receivedCount: result.items.length,
    requestedCount: result.requestedCount,
  }
}

type InternalInstrumentCatalogChunkRefresh = InstrumentCatalogRefresh & {
  complete: boolean
  nextOffset: number
  totalCount: number
}

/**
 * One bounded ops chunk of the internal watchlist's catalog, put to the broker. A preview
 * (`persist: false`) reports what the broker answers without writing; an apply persists it. One
 * chunk stays below D1's per-invocation query limit.
 */
export async function internalInstrumentCatalogChunkFromTastytrade(
  env: AppEnv,
  offset: number,
  persist: boolean,
  now = new Date(),
): Promise<InternalInstrumentCatalogChunkRefresh> {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new CallerVisibleError('InstrumentCatalog:invalid-offset')
  const symbols = await readInternalWatchlistCatalogCandidates(env)
  if (offset > symbols.length) throw new CallerVisibleError('InstrumentCatalog:invalid-offset')
  const chunk = symbols.slice(offset, offset + BROKER_SYMBOL_CHUNK_SIZE)
  const loaded = await loadTastytradeInstrumentCatalog(env, chunk, now)
  if (persist) await persistLoadedCatalog(env, loaded, now)
  const nextOffset = Math.min(symbols.length, offset + chunk.length)
  return {
    complete: nextOffset >= symbols.length,
    missingSymbols: loaded.missingSymbols,
    nextOffset,
    receivedCount: loaded.items.length,
    requestedCount: loaded.requestedCount,
    totalCount: symbols.length,
  }
}

async function refreshMissingTastytradeInstruments(env: AppEnv, symbols: readonly string[]): Promise<void> {
  const now = new Date()
  const missing = await missingInstrumentCatalogSymbols(env, symbols, now)
  if (missing.length) await refreshTastytradeInstrumentCatalog(env, missing, now)
}

/** The listed, tradable symbols among `symbols`, named from the instrument catalog with Yahoo EOD closes. */
async function readPublicTickers(env: AppEnv, symbols: readonly string[]): Promise<PublicTicker[]> {
  const [catalog, yahoo] = await Promise.all([
    readInstrumentCatalog(env, symbols),
    readYahooDailySummaries(env.DB, symbols).catch((cause: unknown) => {
      console.error('YahooDailySummaryReadFailed', errorName(toError(cause)))
      return new Map()
    }),
  ])
  return symbols.flatMap((symbol) => {
    const item = catalog.get(symbol)
    if (!item || item.resolutionStatus !== 'resolved' || item.active === false) return []
    const base = publicTickerFromCatalog(item)
    const eod = yahoo.get(symbol)
    if (!eod) return [base]
    return [{
      ...base,
      ...(eod.change !== undefined && { change: eod.change }),
      ...(eod.changePercent !== undefined && { changePercent: eod.changePercent }),
      price: eod.close,
      priceAsOf: eod.asOf,
      priceSource: 'yahoo-eod' as const,
      ...(eod.volume !== undefined && { volume: eod.volume }),
      ...(eod.yearAgoClose !== undefined && { yearAgoClose: eod.yearAgoClose }),
      ...(eod.yearHigh !== undefined && { yearHigh: eod.yearHigh }),
      ...(eod.yearLow !== undefined && { yearLow: eod.yearLow }),
    }]
  })
}

/**
 * Resolve a symbol the loaded watchlist does not carry yet: the instrument catalog answers
 * first, an unknown ticker is put to the broker once, and whatever resolves to a tradable name is
 * admitted to the maintained list so the row keeps arriving with every later snapshot.
 */
async function lookupPublicMarketSymbol(
  env: AppEnv,
  query: string,
  admitToWatchlist = true,
): Promise<PublicSymbolLookup | undefined> {
  const symbol = await resolveSearchedSymbol(env, query)
  if (!symbol) return undefined
  const [ticker] = await readPublicTickers(env, [symbol])
  if (!ticker) return undefined
  const retained = admitToWatchlist ? await ensureInternalWatchlistSymbols(env, [symbol], 'visitor-search') : []
  return {
    catalysts: await readUpcomingCatalystsForSymbol(env, symbol),
    ticker,
    watchlisted: retained.includes(symbol),
  }
}

/**
 * The catalog's answer to a search. A ticker-shaped query is answered only by that exact ticker;
 * a name query takes the catalog's best match.
 */
async function catalogSymbolForQuery(
  env: AppEnv,
  query: string,
): Promise<{ candidate: string | undefined; symbol: string | undefined }> {
  const candidate = equitySymbolFromModelText(query)
  const [match] = await searchInstrumentCatalog(env, candidate ?? query, 1)
  // A stored fuzzy match cannot establish that an unchecked exact ticker is absent.
  if (candidate && match?.symbol !== candidate) return { candidate, symbol: undefined }
  return { candidate, symbol: match?.symbol }
}

/** The same lookup, answered from the store without a provider call. */
async function lookupStoredMarketSymbol(
  env: AppEnv,
  query: string,
): Promise<PublicSymbolLookup | undefined> {
  if (!env.DB) return undefined
  const { symbol } = await catalogSymbolForQuery(env, query)
  if (!symbol) return undefined
  const [[ticker], catalysts] = await Promise.all([
    readPublicTickers(env, [symbol]),
    readUpcomingCatalystsForSymbol(env, symbol),
  ])
  if (!ticker) return undefined
  // A stored answer says nothing about maintained-list membership, which only the live
  // lookup decides; claiming otherwise would tell the reader their search was retained.
  return { catalysts, ticker, watchlisted: false }
}

async function resolveSearchedSymbol(env: AppEnv, query: string): Promise<string | undefined> {
  const { candidate, symbol } = await catalogSymbolForQuery(env, query)
  if (symbol || !candidate) return symbol
  // A ticker-shaped query the catalog does not hold exactly is resolved against the broker, then
  // re-read under the same exact-match rule: a prefix or name match never stands in for it.
  await refreshMissingTastytradeInstruments(env, [candidate])
  const { symbol: resolved } = await catalogSymbolForQuery(env, candidate)
  return resolved
}

/** What a stored snapshot still needs from the provider before the next reader. */
export type PublicMarketRefresh = { session: boolean }

/** Minimum interval between background Yahoo EOD catch-up batches (aligns with the 60s snapshot refresh). */
const YAHOO_CANDLE_CATCHUP_LEASE_MS = 45 * 1_000
/** Minimum interval between background Yahoo positioning & earnings catch-up batches. */
const YAHOO_EARNINGS_CATCHUP_LEASE_MS = 60 * 1_000
/** Bounded per-tick batch size for background Yahoo earnings catch-up inside `refreshPublicMarket`. */
const MAX_YAHOO_EARNINGS_CATCHUP_PER_TICK = 15

/**
 * Bring the store behind the public snapshot up to date: resolve any symbol admitted without a
 * catalog row, re-read the trading session when it is due, and catch up any missing/stale Yahoo
 * EOD daily closes and Yahoo earnings/positioning rows behind independent leases.
 */
async function refreshPublicMarket(env: AppEnv, due: PublicMarketRefresh): Promise<void> {
  const { symbols } = await loadStoredPublicMarketUniverse(env)
  await refreshMissingTastytradeInstruments(env, symbols)
  if (due.session) await cacheProviderSession(env, await tastyRequest(env, '/market-time/equities/sessions/current'))
  if (env.DB && symbols.length) {
    const now = new Date()
    await Promise.all([
      claimMarketRefresh(env, YAHOO_CANDLE_CATCHUP_LEASE_MS, now, 'yahoo-daily-candles')
        .then((claimed) => (
          claimed
            ? refreshYahooDailyCandles(env, symbols, now, undefined, { maxSymbols: MAX_YAHOO_CANDLES_PER_TICK })
            : undefined
        ))
        .catch((cause: unknown) => console.error('YahooDailyCandlesCatchupFailed', errorName(toError(cause)))),
      claimMarketRefresh(env, YAHOO_EARNINGS_CATCHUP_LEASE_MS, now, 'yahoo-earnings')
        .then((claimed) => (
          claimed
            ? refreshStaleYahooEarnings(env.DB, symbols, now, { maxSymbols: MAX_YAHOO_EARNINGS_CATCHUP_PER_TICK })
            : undefined
        ))
        .catch((cause: unknown) => console.error('YahooEarningsCatchupFailed', errorName(toError(cause)))),
    ])
  }
}

async function cacheProviderSession(env: AppEnv, payload: JsonValue): Promise<void> {
  const now = new Date()
  await persistMarketSession(
    env,
    marketStateFromTastytradeSession(payload),
    marketOpensAtFromTastytradeSession(payload, now),
    marketClosesAtFromTastytradeSession(payload, now),
  )
}

/**
 * A snapshot read from the store, with the instant its session was last asked for. That stays
 * beside the snapshot rather than in it, because the snapshot is the public wire contract.
 */
export type StoredPublicMarketSnapshot = {
  /** Absent when no session has ever been stored. */
  sessionObservedAt?: string
  snapshot: MarketSnapshot
}

/** Build the public snapshot entirely from the store: no visitor's read reaches a provider. */
async function loadStoredPublicMarketSnapshot(env: AppEnv, now = new Date()): Promise<StoredPublicMarketSnapshot> {
  const { symbols } = await loadStoredPublicMarketUniverse(env)
  const [tickers, catalysts, session, brief] = await Promise.all([
    readPublicTickers(env, symbols),
    readUpcomingCatalysts(env, symbols),
    readStoredMarketSession(env),
    loadStoredBrief(env),
  ])
  const snapshot = MarketSnapshotSchema.parse({
    brief,
    catalysts,
    marketClosesAt: session?.closesAt,
    marketOpensAt: session?.opensAt,
    marketState: session?.state ?? 'unknown',
    syncedAt: now.toISOString(),
    tickers,
  })
  return session ? { sessionObservedAt: session.observedAt, snapshot } : { snapshot }
}

/** Which of `symbols` the public snapshot lists, and so which have a page of their own. */
export async function readListedPublicTickers(env: AppEnv, symbols: readonly string[]): Promise<PublicTicker[]> {
  const { symbols: listed } = await loadStoredPublicMarketUniverse(env)
  const universe = new Set(listed)
  return readPublicTickers(env, [...new Set(symbols)].filter((symbol) => universe.has(symbol)))
}

/**
 * One symbol as the stored public snapshot carries it, for that symbol's own document
 * (`/options/$symbol`), which every crawler requests for every name.
 *
 * Read-only by construction, and it must stay so: it never asks the provider, admits no symbol
 * to the watchlist, records no reader attention and schedules no refresh -- a crawler walking
 * the sitemap is not a reader, and attention is what buys a search.
 */
export async function loadStoredPublicSymbol(
  env: AppEnv,
  symbol: string,
): Promise<Pick<PublicSymbolLookup, 'catalysts' | 'ticker'> | undefined> {
  const [ticker] = await readListedPublicTickers(env, [EquitySymbolSchema.parse(symbol)])
  return ticker && { catalysts: await readUpcomingCatalystsForSymbol(env, ticker.symbol), ticker }
}

/**
 * The slice of the Tastytrade API that the rest of the server reaches for. Production
 * code calls it through `brokerApi()` so a test can install a faithful in-memory broker
 * with `setBrokerApi` instead of replacing this module. Each entry is the
 * implementation above, so the contract type cannot drift from the real signatures.
 */
const brokerApiSeam = defineSeam(() => ({
  claimMarketRefresh,
  renewMarketRefresh,
  loadStoredPublicMarketSnapshot,
  lookupPublicMarketSymbol,
  lookupStoredMarketSymbol,
  loadMemberQuotes,
  loadQuoteToken,
  refreshPublicMarket,
  releaseMarketRefresh,
  listCustomerAccounts,
  resolveAccountNumber,
  tastyRequest,
  withBrokerMutationLease,
}))

export type BrokerApi = SeamValue<typeof brokerApiSeam>

export const brokerApi = brokerApiSeam.current

export function setBrokerApi(next: BrokerApi): void {
  clearOptionChainCache()
  brokerApiSeam.set(next)
}

export function resetBrokerApi(): void {
  clearOptionChainCache()
  brokerApiSeam.reset()
}
