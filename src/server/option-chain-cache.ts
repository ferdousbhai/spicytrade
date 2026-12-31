import { BROKER_SYMBOL_MAX_LENGTH } from '../domain/broker'
import { MAX_PROVIDER_LABEL_LENGTH } from '../domain/instrument'
import {
  JsonArraySchema,
  jsonNumber,
  jsonObjectOrEmpty,
  jsonTextOrEmpty,
  type JsonObject,
  type JsonValue,
} from '../domain/json-payload'
import { type BrokerCredential } from './broker-credential'
import { MAX_CHAIN_ROWS } from './brokerage-read-contracts'
import {
  invalidResponse,
  itemEnvelope,
  optionalBoolean,
  optionalDate,
  optionalNumber,
  requiredText,
} from './brokerage-read-normalization'
import { sha256Base64Url } from './digest'

/**
 * Isolate-local cache lifetime for static `/option-chains/{underlying}` contract catalogs.
 * Listed expirations and strikes rarely change intraday, while live quotes, Greeks, open interest,
 * and volume are always read fresh from `/market-data/by-type` or DXLink.
 */
export const OPTION_CHAIN_CACHE_TTL_MS = 3 * 60_000

/**
 * Bounds isolate memory across heavily listed underlyings (e.g. SPY/QQQ/GLD/DIA) while keeping
 * active symbols warm across repeated `/mcp` calls in the same isolate.
 */
export const MAX_OPTION_CHAIN_CACHE_ENTRIES = 16

export type CachedStandardOption = {
  active: boolean
  expirationDate: string
  isClosingOnly?: boolean
  optionType: string
  sharesPerContract?: number
  streamerSymbol?: string
  strikePrice?: number
  symbol: string
}

export type ParsedOptionChain = {
  hasDataItems: boolean
  standardRows: readonly CachedStandardOption[]
  strictValid: boolean
}

type CacheEntry = {
  chain: ParsedOptionChain
  expiresAt: number
}

const OPTION_CHAIN_LABEL = 'Tastytrade option chain'

// Keyed by a SHA-256 digest of `(apiBase, broker, accessToken)` plus underlying so two callers
// never share a broker-licensed chain and raw access tokens are never retained in Map keys.
const chainCache = new Map<string, CacheEntry>()
const inFlightChains = new Map<string, Promise<ParsedOptionChain>>()

export function clearOptionChainCache(): void {
  chainCache.clear()
  inFlightChains.clear()
}

function parseStrictStandardRow(row: JsonObject, underlying: string): CachedStandardOption | undefined {
  const instrumentType = requiredText(row, ['instrument-type'], OPTION_CHAIN_LABEL, MAX_PROVIDER_LABEL_LENGTH)
  const rowUnderlying = requiredText(row, ['underlying-symbol'], OPTION_CHAIN_LABEL, BROKER_SYMBOL_MAX_LENGTH).toUpperCase()
  const chainType = requiredText(row, ['option-chain-type'], OPTION_CHAIN_LABEL, MAX_PROVIDER_LABEL_LENGTH)
  const active = optionalBoolean(row, ['active'], OPTION_CHAIN_LABEL)
  if (active === undefined) invalidResponse(OPTION_CHAIN_LABEL)
  if (instrumentType !== 'Equity Option'
    || rowUnderlying !== underlying
    || chainType !== 'Standard') {
    return undefined
  }
  if (!active) return toCachedStandardOption(row)
  const optionType = requiredText(row, ['option-type'], OPTION_CHAIN_LABEL, 1)
  if (optionType !== 'C' && optionType !== 'P') invalidResponse(OPTION_CHAIN_LABEL)
  const expirationDate = optionalDate(row, ['expiration-date'], OPTION_CHAIN_LABEL) ?? invalidResponse(OPTION_CHAIN_LABEL)
  const strikePrice = optionalNumber(row, ['strike-price'], OPTION_CHAIN_LABEL)
  const sharesPerContract = optionalNumber(row, ['shares-per-contract'], OPTION_CHAIN_LABEL)
  if (strikePrice === undefined || strikePrice <= 0
    || sharesPerContract === undefined || !Number.isSafeInteger(sharesPerContract) || sharesPerContract <= 0) {
    invalidResponse(OPTION_CHAIN_LABEL)
  }
  const symbol = requiredText(row, ['symbol'], OPTION_CHAIN_LABEL, BROKER_SYMBOL_MAX_LENGTH)
  const isClosingOnly = optionalBoolean(row, ['is-closing-only'], OPTION_CHAIN_LABEL)
  const streamerSymbol = jsonTextOrEmpty(row['streamer-symbol'])
  const entry: CachedStandardOption = {
    active: true,
    expirationDate,
    optionType,
    sharesPerContract,
    strikePrice,
    symbol,
  }
  if (isClosingOnly !== undefined) entry.isClosingOnly = isClosingOnly
  if (streamerSymbol) entry.streamerSymbol = streamerSymbol
  return entry
}

function toCachedStandardOption(row: JsonObject): CachedStandardOption {
  const streamerSymbol = jsonTextOrEmpty(row['streamer-symbol'])
  const isClosingOnly = row['is-closing-only'] === true
    ? true
    : row['is-closing-only'] === false
      ? false
      : undefined
  const entry: CachedStandardOption = {
    active: row.active === true,
    expirationDate: jsonTextOrEmpty(row['expiration-date']),
    optionType: jsonTextOrEmpty(row['option-type']),
    sharesPerContract: jsonNumber(row['shares-per-contract']),
    strikePrice: jsonNumber(row['strike-price']),
    symbol: jsonTextOrEmpty(row.symbol),
  }
  if (isClosingOnly !== undefined) entry.isClosingOnly = isClosingOnly
  if (streamerSymbol) entry.streamerSymbol = streamerSymbol
  return entry
}

function extractStandardRows(rows: readonly JsonObject[], underlying: string): CachedStandardOption[] {
  const standardRows: CachedStandardOption[] = []
  for (const row of rows) {
    if (jsonTextOrEmpty(row['instrument-type']) !== 'Equity Option'
      || jsonTextOrEmpty(row['underlying-symbol']).toUpperCase() !== underlying
      || jsonTextOrEmpty(row['option-chain-type']) !== 'Standard') {
      continue
    }
    standardRows.push(toCachedStandardOption(row))
  }
  return standardRows
}

/**
 * Project one raw `/option-chains/{underlying}` payload into the compact standard-contract
 * records shared by chain discovery and tuple resolution, dropping unused provider fields.
 */
export function parseOptionChainPayload(payload: JsonValue, underlying: string): ParsedOptionChain {
  const data = jsonObjectOrEmpty(jsonObjectOrEmpty(payload).data)
  const rawDataItems = JsonArraySchema.safeParse(data.items).data
  const hasDataItems = rawDataItems !== undefined

  try {
    const envelope = itemEnvelope(payload, OPTION_CHAIN_LABEL, MAX_CHAIN_ROWS)
    const standardRows: CachedStandardOption[] = []
    for (const row of envelope.rows) {
      const parsed = parseStrictStandardRow(row, underlying)
      if (parsed) standardRows.push(parsed)
    }
    return { hasDataItems, standardRows, strictValid: true }
  } catch (error) {
    // Only validation failures from `itemEnvelope` / `parseStrictStandardRow` mark strict invalid;
    // unexpected runtime faults propagate rather than being swallowed.
    if (!(error instanceof Error)) throw error
    return {
      hasDataItems,
      standardRows: rawDataItems ? extractStandardRows(rawDataItems.map(jsonObjectOrEmpty), underlying) : [],
      strictValid: false,
    }
  }
}

function pruneAndStore(key: string, chain: ParsedOptionChain, nowMs: number): void {
  chainCache.delete(key)
  if (chainCache.size >= MAX_OPTION_CHAIN_CACHE_ENTRIES) {
    for (const [candidateKey, candidate] of chainCache) {
      if (candidate.expiresAt <= nowMs) chainCache.delete(candidateKey)
    }
  }
  while (chainCache.size >= MAX_OPTION_CHAIN_CACHE_ENTRIES) {
    const oldestKey = chainCache.keys().next().value
    if (oldestKey === undefined) break
    chainCache.delete(oldestKey)
  }
  chainCache.set(key, { chain, expiresAt: nowMs + OPTION_CHAIN_CACHE_TTL_MS })
}

async function cacheKeyFor(baseUrl: string, credential: BrokerCredential, underlying: string): Promise<string> {
  const subjectDigest = await sha256Base64Url(`${baseUrl}\0${credential.broker}\0${credential.accessToken}`)
  return `${subjectDigest}:${underlying}`
}

/**
 * Load and project a tastytrade option chain, reusing a short-TTL isolate-memory entry keyed by
 * the caller's presented credential and underlying. Order execution paths pass `bypassCache: true`
 * to always verify live contract tradability directly against the broker.
 */
export async function loadCachedOptionChain(
  baseUrl: string,
  underlying: string,
  credential: BrokerCredential,
  fetchChain: () => Promise<JsonValue>,
  options: { bypassCache?: boolean } = {},
): Promise<ParsedOptionChain> {
  // Missing/blank tokens fall straight through so the broker boundary emits its standard error.
  if (options.bypassCache || !credential.accessToken.trim()) {
    return parseOptionChainPayload(await fetchChain(), underlying)
  }

  const key = await cacheKeyFor(baseUrl, credential, underlying)
  const nowMs = Date.now()
  const cached = chainCache.get(key)
  if (cached) {
    if (cached.expiresAt > nowMs) {
      // Refresh LRU recency so hot underlyings stay resident under eviction pressure.
      chainCache.delete(key)
      chainCache.set(key, cached)
      return cached.chain
    }
    chainCache.delete(key)
  }

  const pending = inFlightChains.get(key)
  if (pending) return pending

  const loading = (async () => {
    const parsed = parseOptionChainPayload(await fetchChain(), underlying)
    // Never cache malformed or incomplete provider responses.
    if (parsed.hasDataItems && parsed.strictValid) {
      pruneAndStore(key, parsed, Date.now())
    }
    return parsed
  })()
  inFlightChains.set(key, loading)
  try {
    return await loading
  } finally {
    if (inFlightChains.get(key) === loading) inFlightChains.delete(key)
  }
}
