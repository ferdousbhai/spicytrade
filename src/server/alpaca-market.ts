import { chunked } from '../domain/chunked'
import { type EquityOptionTuple } from '../domain/equity-option'
import { isValidIsoDate } from '../domain/iso-date'
import {
  JsonArraySchema,
  jsonNumber,
  jsonObject,
  jsonText,
  type JsonObject,
  type JsonValue,
} from '../domain/json-payload'
import { type FreshOrderPlacement } from './agent-contracts'
import { alpacaDataRequest, alpacaRequest } from './alpaca-oauth'
import { type BrokerCredential } from './broker-credential'
import {
  MAX_CHAIN_ROWS,
  MAX_OPTION_CONTRACTS,
  type CompactOptionContract,
  type InstrumentQuoteReadResult,
  type OptionContractFindInput,
  type OptionContractFindResult,
} from './brokerage-read-contracts'
import { invalidResponse, optionalBoolean, optionalNumber, optionalText, requiredTimestamp } from './brokerage-read-normalization'
import {
  normalizeEquitySymbolForAlpaca,
  normalizeEquitySymbolForDomain,
  normalizeOccSymbolForAlpaca,
  normalizeOccSymbolForDomain,
} from './brokers/alpaca-payload'
import { CallerVisibleError } from './caller-visible-error'
import { type AppEnv } from './env'
import {
  type EquityOptionContract,
  OptionContractUnavailableError,
  type ResolutionOptions,
  type ResolvedEquityOptionTuple,
} from './option-contract'
import {
  BROKER_CLOCK_SKEW_MS,
  isTickAligned,
  offTick,
  type OrderMarket,
  OrderMarketError,
  outsideQuote,
  QUOTE_MAX_AGE_MS,
} from './order-market'

/*
 * Alpaca market-data reads, option-contract resolution, and pre-trade market guards.
 *
 * Every call spends the caller's own Alpaca OAuth bearer token against Alpaca's Trading API v2
 * (`/v2/assets`, `/v2/options/contracts`) and Market Data API (`data.alpaca.markets`), never
 * falling back to tastytrade or any Worker-held brokerage credential.
 */

/** Alpaca's documented per-request symbol ceiling for `/v1beta1/options/quotes/latest` and `/snapshots`. */
const ALPACA_DATA_SYMBOL_CHUNK_SIZE = 100
/** Alpaca's documented maximum page size for `GET /v2/options/contracts`. */
const ALPACA_CONTRACTS_PAGE_SIZE = 1_000
/** Error suggestions show enough nearby expirations/strikes to fix a tuple without echoing a chain. */
const MAX_RESOLUTION_SUGGESTIONS = 8
/** OPRA Penny Interval Program classes that trade in $0.01 increments at every price level. */
const ALL_PRICE_PENNY_UNDERLYINGS = new Set(['IWM', 'QQQ', 'SPY'])

type ParsedAlpacaContract = {
  alpacaSymbol: string
  expirationDate: string
  occSymbol: string
  openInterest?: number
  optionType: 'C' | 'P'
  pennyPilot: boolean
  sharesPerContract: number
  status: string
  strikePrice: number
  tradable: boolean
  underlyingSymbol: string
}

function contractsFromPayload(payload: JsonValue, label: string): { nextPageToken?: string; rows: JsonObject[] } {
  const body = jsonObject(payload)
  const items = body ? JsonArraySchema.safeParse(body.option_contracts).data : undefined
  if (!body || !items || items.length > ALPACA_CONTRACTS_PAGE_SIZE) return invalidResponse(label)
  const rows = items.map((item) => jsonObject(item) ?? invalidResponse(label))
  const nextPageToken = optionalText(body, ['next_page_token'], label, 256)
  return { nextPageToken, rows }
}

function parseAlpacaContract(row: JsonObject, label: string): ParsedAlpacaContract | undefined {
  const rawSymbol = jsonText(row.symbol)
  const rawUnderlying = jsonText(row.underlying_symbol)
  const expirationDate = jsonText(row.expiration_date)
  const rawType = jsonText(row.type)?.toLowerCase()
  const strikePrice = jsonNumber(row.strike_price)
  const size = jsonNumber(row.size)
  const status = jsonText(row.status)?.toLowerCase()
  const tradable = optionalBoolean(row, ['tradable'], label)
  if (!rawSymbol || !rawUnderlying || !expirationDate || !isValidIsoDate(expirationDate)
    || (rawType !== 'call' && rawType !== 'put')
    || strikePrice === undefined || strikePrice <= 0
    || size === undefined || !Number.isSafeInteger(size) || size <= 0
    || !status || tradable === undefined) {
    return undefined
  }
  let occSymbol: string
  let alpacaSymbol: string
  try {
    occSymbol = normalizeOccSymbolForDomain(rawSymbol)
    alpacaSymbol = normalizeOccSymbolForAlpaca(rawSymbol)
  } catch {
    return undefined
  }
  const openInterest = optionalNumber(row, ['open_interest'], label)
  return {
    alpacaSymbol,
    expirationDate,
    occSymbol,
    openInterest: openInterest !== undefined && Number.isSafeInteger(openInterest) && openInterest >= 0
      ? openInterest
      : undefined,
    optionType: rawType === 'call' ? 'C' : 'P',
    pennyPilot: row.ppind === true,
    sharesPerContract: size,
    status,
    strikePrice,
    tradable,
    underlyingSymbol: normalizeEquitySymbolForDomain(rawUnderlying),
  }
}

async function fetchAlpacaContracts(
  env: AppEnv,
  params: URLSearchParams,
  credential: BrokerCredential,
  label: string,
  maxRows = MAX_CHAIN_ROWS,
): Promise<ParsedAlpacaContract[]> {
  const parsed: ParsedAlpacaContract[] = []
  const seenTokens = new Set<string>()
  let pageToken: string | undefined

  for (;;) {
    const query = new URLSearchParams(params)
    query.set('limit', String(Math.min(ALPACA_CONTRACTS_PAGE_SIZE, Math.max(1, maxRows - parsed.length))))
    if (pageToken) query.set('page_token', pageToken)
    const payload = await alpacaRequest(env, `/v2/options/contracts?${query.toString()}`, {}, credential)
    const { nextPageToken, rows } = contractsFromPayload(payload, label)
    for (const row of rows) {
      const contract = parseAlpacaContract(row, label)
      if (contract) parsed.push(contract)
    }
    if (!nextPageToken || !rows.length || parsed.length >= maxRows || seenTokens.has(nextPageToken)) break
    seenTokens.add(nextPageToken)
    pageToken = nextPageToken
  }
  return parsed
}

function shortList(values: string[]): string {
  const unique = [...new Set(values)].sort()
  return unique.length ? unique.slice(0, MAX_RESOLUTION_SUGGESTIONS).join(', ') : 'none'
}

function nearestStrikes(contracts: readonly ParsedAlpacaContract[], requestedStrike: number): string {
  const strikes = [...new Set(contracts.map((contract) => contract.strikePrice))]
  return strikes
    .sort((left, right) => Math.abs(left - requestedStrike) - Math.abs(right - requestedStrike))
    .slice(0, MAX_RESOLUTION_SUGGESTIONS)
    .sort((left, right) => left - right)
    .join(', ') || 'none'
}

/** Resolve exact option tuples against Alpaca's `/v2/options/contracts` endpoint. */
export async function resolveAlpacaEquityOptionTuples(
  env: AppEnv,
  tuples: readonly EquityOptionTuple[],
  credential: BrokerCredential,
  options: ResolutionOptions = {},
): Promise<ResolvedEquityOptionTuple[]> {
  const resolved: ResolvedEquityOptionTuple[] = []
  for (const tuple of tuples) {
    const alpacaUnderlying = normalizeEquitySymbolForAlpaca(tuple.underlying)
    const query = new URLSearchParams({
      expiration_date: tuple.expiry,
      strike_price_gte: String(tuple.strike),
      strike_price_lte: String(tuple.strike),
      type: tuple.optionType === 'C' ? 'call' : 'put',
      underlying_symbols: alpacaUnderlying,
    })
    if (!options.identityOnly) query.set('status', 'active')
    const contracts = await fetchAlpacaContracts(env, query, credential, 'Alpaca option contract', 100)
    const exact = contracts.filter((contract) => (
      contract.underlyingSymbol === tuple.underlying
      && contract.expirationDate === tuple.expiry
      && contract.optionType === tuple.optionType
      && contract.strikePrice === tuple.strike
    ))
    const eligible = exact.filter((contract) => (
      options.identityOnly || (contract.status === 'active' && contract.tradable)
    ))
    if (eligible.length > 1) {
      throw new OptionContractUnavailableError('The requested tuple is ambiguous: it matched more than one contract.')
    }
    if (eligible.length === 1) {
      const match = eligible[0]!
      resolved.push({
        ...tuple,
        pennyPilot: match.pennyPilot,
        sharesPerContract: match.sharesPerContract,
        symbol: match.occSymbol,
      })
      continue
    }
    if (exact.length > 0) {
      throw new OptionContractUnavailableError('The matching contract is inactive or not tradable.')
    }
    // Look up nearby active contracts so the caller gets concrete expirations or strikes to pick from.
    const nearby = await fetchAlpacaContracts(
      env,
      new URLSearchParams({ status: 'active', underlying_symbols: alpacaUnderlying }),
      credential,
      'Alpaca option chain',
      ALPACA_CONTRACTS_PAGE_SIZE,
    )
    const sameExpirySide = nearby.filter((contract) => (
      contract.underlyingSymbol === tuple.underlying
      && contract.expirationDate === tuple.expiry
      && contract.optionType === tuple.optionType
    ))
    if (sameExpirySide.length) {
      throw new OptionContractUnavailableError(
        `Nearest ${tuple.optionType === 'C' ? 'call' : 'put'} strikes: ${nearestStrikes(sameExpirySide, tuple.strike)}.`,
      )
    }
    throw new OptionContractUnavailableError(
      `Available standard expirations: ${shortList(nearby.map((contract) => contract.expirationDate))}.`,
    )
  }
  return resolved
}

function validatedAlpacaQuote(row: JsonObject | undefined, now: Date) {
  const bid = jsonNumber(row?.bp)
  const ask = jsonNumber(row?.ap)
  const observed = Date.parse(jsonText(row?.t) ?? '')
  if (bid === undefined || ask === undefined || bid < 0 || ask <= 0 || bid > ask
    || !Number.isFinite(observed)
    || observed > now.getTime() + BROKER_CLOCK_SKEW_MS
    || now.getTime() - observed > QUOTE_MAX_AGE_MS) {
    throw new OrderMarketError('OrderMarketQuote:invalid-or-stale')
  }
  return { ask, bid, observed }
}

/** SEC Rule 612 minimum price increment for US NMS equities. */
function equityTickSize(price: number): number {
  return price >= 1 ? 0.01 : 0.0001
}

/** OPRA Penny Interval Program minimum increment for single-leg US equity options. */
function optionTickSize(underlying: string, price: number, pennyPilot: boolean | undefined): number {
  if (pennyPilot) {
    if (ALL_PRICE_PENNY_UNDERLYINGS.has(underlying)) return 0.01
    return price < 3 ? 0.01 : 0.05
  }
  return price < 3 ? 0.05 : 0.10
}

/** OPRA complex order books price multi-leg vertical debit/credit spreads in $0.01 increments. */
const SPREAD_TICK_SIZE = 0.01

function quotesMapFromPayload(payload: JsonValue, label: string): JsonObject {
  const body = jsonObject(payload)
  const quotes = body ? jsonObject(body.quotes) : undefined
  if (!quotes) throw new OrderMarketError(`${label}:invalid-response`)
  return quotes
}

/** Pre-trade market guard for Alpaca orders using the caller's own Alpaca OAuth token. */
export async function assertAlpacaOrderMarketSafe(
  env: AppEnv,
  action: FreshOrderPlacement,
  resolvedOptions: readonly EquityOptionContract[],
  credential: BrokerCredential,
  now = new Date(),
): Promise<OrderMarket> {
  if (action.kind === 'place_equity_order') {
    const alpacaSymbol = normalizeEquitySymbolForAlpaca(action.symbol)
    const [assetPayload, quotePayload] = await Promise.all([
      alpacaRequest(env, `/v2/assets/${encodeURIComponent(alpacaSymbol)}`, {}, credential),
      alpacaDataRequest(env, `/v2/stocks/quotes/latest?symbols=${encodeURIComponent(alpacaSymbol)}`, {}, credential),
    ])
    const asset = jsonObject(assetPayload)
    const assetSymbol = jsonText(asset?.symbol)
    if (!asset || !assetSymbol || normalizeEquitySymbolForDomain(assetSymbol) !== action.symbol) {
      throw new OrderMarketError('OrderMarketInstrument:mismatch')
    }
    if (jsonText(asset.status)?.toLowerCase() !== 'active' || asset.tradable !== true) {
      throw new OrderMarketError('OrderMarketInstrument:not-tradable')
    }
    const quotes = quotesMapFromPayload(quotePayload, 'OrderMarketQuote')
    const { ask, bid, observed } = validatedAlpacaQuote(jsonObject(quotes[alpacaSymbol]), now)
    const tickSize = equityTickSize(action.limitPrice)
    if (!isTickAligned(action.limitPrice, tickSize)) throw offTick(tickSize)
    if (action.limitPrice < bid || action.limitPrice > ask) throw outsideQuote(bid, ask)
    return { ask, bid, observedAt: new Date(observed).toISOString(), tickSize }
  }

  if (action.kind === 'place_option_order') {
    const resolvedOption = resolvedOptions[0]
    if (!resolvedOption) throw new OrderMarketError('OrderMarket:missing-contract')
    const alpacaOcc = normalizeOccSymbolForAlpaca(resolvedOption.symbol)
    const quotePayload = await alpacaDataRequest(
      env,
      `/v1beta1/options/quotes/latest?symbols=${encodeURIComponent(alpacaOcc)}`,
      {},
      credential,
    )
    const quotes = quotesMapFromPayload(quotePayload, 'OrderMarketQuote')
    const { ask, bid, observed } = validatedAlpacaQuote(jsonObject(quotes[alpacaOcc]), now)
    const tickSize = optionTickSize(action.underlying, action.limitPrice, resolvedOption.pennyPilot)
    if (!isTickAligned(action.limitPrice, tickSize)) throw offTick(tickSize)
    if (action.limitPrice < bid || action.limitPrice > ask) throw outsideQuote(bid, ask)
    return { ask, bid, observedAt: new Date(observed).toISOString(), tickSize }
  }

  if (resolvedOptions.length !== 2) throw new OrderMarketError('OrderMarket:missing-spread-contracts')
  const occSymbols = resolvedOptions.map((contract) => normalizeOccSymbolForAlpaca(contract.symbol))
  const quotePayload = await alpacaDataRequest(
    env,
    `/v1beta1/options/quotes/latest?symbols=${encodeURIComponent(occSymbols.join(','))}`,
    {},
    credential,
  )
  const quotes = quotesMapFromPayload(quotePayload, 'OrderMarketQuote')
  const parsed = occSymbols.map((occ) => validatedAlpacaQuote(jsonObject(quotes[occ]), now))
  const bid = Math.round(Math.max(0, parsed[0]!.bid - parsed[1]!.ask) * 1e8) / 1e8
  const ask = Math.round((parsed[0]!.ask - parsed[1]!.bid) * 1e8) / 1e8
  if (ask <= 0 || bid > ask) throw new OrderMarketError('OrderMarketQuote:invalid-spread-market')
  if (!isTickAligned(action.limitPrice, SPREAD_TICK_SIZE)) throw offTick(SPREAD_TICK_SIZE)
  if (action.limitPrice < bid || action.limitPrice > ask) throw outsideQuote(bid, ask)
  return {
    ask,
    bid,
    observedAt: new Date(Math.min(parsed[0]!.observed, parsed[1]!.observed)).toISOString(),
    tickSize: SPREAD_TICK_SIZE,
  }
}

function alpacaQuoteToReadEntry(
  row: JsonObject,
  symbol: string,
  instrumentType: 'Equity' | 'Equity Option',
  underlying?: string,
): InstrumentQuoteReadResult['quotes'][number] {
  const label = 'Alpaca market quote'
  const bid = optionalNumber(row, ['bp'], label)
  const ask = optionalNumber(row, ['ap'], label)
  const bidSize = optionalNumber(row, ['bs'], label)
  const askSize = optionalNumber(row, ['as'], label)
  const observedAt = requiredTimestamp(row, ['t'], label)
  if (bid === undefined || ask === undefined || bid < 0 || ask <= 0 || bid > ask) return invalidResponse(label)
  const quote: InstrumentQuoteReadResult['quotes'][number] = {
    ask,
    bid,
    instrumentType,
    mid: Math.round(((bid + ask) / 2) * 1e6) / 1e6,
    observedAt,
    symbol,
  }
  if (askSize !== undefined) quote.askSize = askSize
  if (bidSize !== undefined) quote.bidSize = bidSize
  if (underlying) quote.underlying = underlying
  return quote
}

/** Live equity and/or option bid/ask/mid quotes from Alpaca Market Data API. */
export async function readAlpacaInstrumentQuotes(
  env: AppEnv,
  symbols: readonly string[],
  contracts: readonly EquityOptionTuple[],
  credential: BrokerCredential,
  now = new Date(),
): Promise<InstrumentQuoteReadResult> {
  const label = 'Alpaca market quote'
  const resolvedContracts = contracts.length
    ? await resolveAlpacaEquityOptionTuples(env, contracts, credential)
    : []
  const quotes: InstrumentQuoteReadResult['quotes'] = []

  for (const chunk of chunked(symbols, ALPACA_DATA_SYMBOL_CHUNK_SIZE)) {
    const alpacaSymbols = chunk.map(normalizeEquitySymbolForAlpaca)
    const payload = await alpacaDataRequest(
      env,
      `/v2/stocks/quotes/latest?symbols=${encodeURIComponent(alpacaSymbols.join(','))}`,
      {},
      credential,
    )
    const rawQuotes = jsonObject(jsonObject(payload)?.quotes)
    if (!rawQuotes) return invalidResponse(label)
    for (let index = 0; index < chunk.length; index += 1) {
      const row = jsonObject(rawQuotes[alpacaSymbols[index]!])
      if (!row) return invalidResponse(label)
      quotes.push(alpacaQuoteToReadEntry(row, chunk[index]!, 'Equity'))
    }
  }

  for (const chunk of chunked(resolvedContracts, ALPACA_DATA_SYMBOL_CHUNK_SIZE)) {
    const occSymbols = chunk.map((contract) => normalizeOccSymbolForAlpaca(contract.symbol))
    const payload = await alpacaDataRequest(
      env,
      `/v1beta1/options/quotes/latest?symbols=${encodeURIComponent(occSymbols.join(','))}`,
      {},
      credential,
    )
    const rawQuotes = jsonObject(jsonObject(payload)?.quotes)
    if (!rawQuotes) return invalidResponse(label)
    for (let index = 0; index < chunk.length; index += 1) {
      const contract = chunk[index]!
      const row = jsonObject(rawQuotes[occSymbols[index]!])
      if (!row) return invalidResponse(label)
      quotes.push(alpacaQuoteToReadEntry(row, contract.symbol, 'Equity Option', contract.underlying))
    }
  }

  return { asOf: now.toISOString(), quotes, source: 'alpaca-market-data' }
}

/** Higher counts first; a missing reading sorts after a present one, including zero. */
function compareCountDesc(left?: number, right?: number): number {
  if (left === undefined && right === undefined) return 0
  if (left === undefined) return 1
  if (right === undefined) return -1
  return right - left
}

/** Discover option expirations or active contracts through Alpaca `/v2/options/contracts`. */
export async function findAlpacaOptionContracts(
  env: AppEnv,
  input: OptionContractFindInput & { underlying: string },
  credential: BrokerCredential,
  now = new Date(),
): Promise<OptionContractFindResult> {
  const query = new URLSearchParams({
    status: 'active',
    underlying_symbols: normalizeEquitySymbolForAlpaca(input.underlying),
  })
  if (input.expiry) query.set('expiration_date', input.expiry)
  if (input.optionType) query.set('type', input.optionType === 'C' ? 'call' : 'put')
  if (input.strike !== undefined) {
    query.set('strike_price_gte', String(input.strike))
    query.set('strike_price_lte', String(input.strike))
  }
  const active = (await fetchAlpacaContracts(env, query, credential, 'Alpaca option chain', MAX_CHAIN_ROWS))
    .filter((contract) => contract.underlyingSymbol === input.underlying && contract.status === 'active' && contract.tradable)
  const mode = input.expiry === undefined && input.nearStrike === undefined && input.strike === undefined
    ? 'expirations'
    : 'contracts'
  const base = { asOf: now.toISOString(), source: 'alpaca' as const }
  if (mode === 'expirations') {
    const expirationDates = [...new Set(active.map((contract) => contract.expirationDate))].sort()
    return { ...base, expirationDates, mode, truncated: false }
  }
  const nearStrike = input.nearStrike
  const byExpiryThenNearness = (left: CompactOptionContract, right: CompactOptionContract) => (
    left.expirationDate.localeCompare(right.expirationDate)
    || (nearStrike === undefined ? 0 : Math.abs(left.strikePrice - nearStrike) - Math.abs(right.strikePrice - nearStrike))
  )
  const published = active.map((contract): CompactOptionContract => {
    const entry: CompactOptionContract = {
      expirationDate: contract.expirationDate,
      optionType: contract.optionType,
      sharesPerContract: contract.sharesPerContract,
      strikePrice: contract.strikePrice,
    }
    if (contract.openInterest !== undefined) entry.openInterest = contract.openInterest
    return entry
  })
  const sorted = [...published].sort((left, right) => byExpiryThenNearness(left, right)
    || compareCountDesc(left.openInterest, right.openInterest)
    || left.strikePrice - right.strikePrice
    || left.optionType.localeCompare(right.optionType))
  const contracts = sorted.slice(0, MAX_OPTION_CONTRACTS)
  return { ...base, contracts, mode, truncated: contracts.length < active.length }
}

export type AlpacaOptionGreeksEntry = EquityOptionTuple & {
  delta: number
  eventAt: string
  gamma: number
  impliedVolatility: number
  impliedVolatilityUnit: 'decimal_ratio'
  optionPrice: number
  receivedAt: string
  rho: number
  sharesPerContract: number
  source: 'alpaca-options-snapshot'
  symbol: string
  theta: number
  vega: number
}

/** Live option IV and Greeks from Alpaca `/v1beta1/options/snapshots`. */
export async function readAlpacaExactOptionGreeks(
  env: AppEnv,
  tuples: readonly EquityOptionTuple[],
  credential: BrokerCredential,
  now = new Date(),
): Promise<{
  asOf: string
  contracts: AlpacaOptionGreeksEntry[]
  impliedVolatilityUnit: 'decimal_ratio'
  source: 'alpaca-options-snapshot'
}> {
  const resolved = await resolveAlpacaEquityOptionTuples(env, tuples, credential)
  const receivedAt = now.toISOString()
  const contracts: AlpacaOptionGreeksEntry[] = []
  let oldestEventAt: string | undefined

  for (const chunk of chunked(resolved, ALPACA_DATA_SYMBOL_CHUNK_SIZE)) {
    const occSymbols = chunk.map((contract) => normalizeOccSymbolForAlpaca(contract.symbol))
    const payload = await alpacaDataRequest(
      env,
      `/v1beta1/options/snapshots?symbols=${encodeURIComponent(occSymbols.join(','))}`,
      {},
      credential,
    )
    const snapshots = jsonObject(jsonObject(payload)?.snapshots)
    if (!snapshots) {
      throw new CallerVisibleError('Live option Greeks returned an incomplete or mismatched observation.')
    }
    for (let index = 0; index < chunk.length; index += 1) {
      const contract = chunk[index]!
      const snap = jsonObject(snapshots[occSymbols[index]!])
      const greeks = jsonObject(snap?.greeks)
      const latestQuote = jsonObject(snap?.latestQuote)
      const latestTrade = jsonObject(snap?.latestTrade)
      const delta = jsonNumber(greeks?.delta)
      const gamma = jsonNumber(greeks?.gamma)
      const theta = jsonNumber(greeks?.theta)
      const vega = jsonNumber(greeks?.vega)
      const rho = jsonNumber(greeks?.rho)
      const impliedVolatility = jsonNumber(snap?.impliedVolatility)
      const bid = jsonNumber(latestQuote?.bp)
      const ask = jsonNumber(latestQuote?.ap)
      const tradePrice = jsonNumber(latestTrade?.p)
      const optionPrice = bid !== undefined && ask !== undefined && bid >= 0 && ask > 0 && bid <= ask
        ? Math.round(((bid + ask) / 2) * 1e6) / 1e6
        : tradePrice
      const rawTime = jsonText(latestQuote?.t) ?? jsonText(latestTrade?.t)
      const eventMs = rawTime ? Date.parse(rawTime) : Number.NaN
      if (delta === undefined || gamma === undefined || theta === undefined || vega === undefined || rho === undefined
        || impliedVolatility === undefined || impliedVolatility < 0
        || optionPrice === undefined || optionPrice < 0
        || !Number.isFinite(eventMs)) {
        throw new CallerVisibleError('Live option Greeks returned an incomplete or mismatched observation.')
      }
      const eventAt = new Date(eventMs).toISOString()
      if (oldestEventAt === undefined || eventAt < oldestEventAt) oldestEventAt = eventAt
      contracts.push({
        delta,
        eventAt,
        expiry: contract.expiry,
        gamma,
        impliedVolatility,
        impliedVolatilityUnit: 'decimal_ratio',
        optionPrice,
        optionType: contract.optionType,
        receivedAt,
        rho,
        sharesPerContract: contract.sharesPerContract,
        source: 'alpaca-options-snapshot',
        strike: contract.strike,
        symbol: contract.symbol,
        theta,
        underlying: contract.underlying,
        vega,
      })
    }
  }

  return {
    asOf: oldestEventAt ?? receivedAt,
    contracts,
    impliedVolatilityUnit: 'decimal_ratio',
    source: 'alpaca-options-snapshot',
  }
}
