import { type BrokerCredential } from './broker-credential'
import { type AppEnv } from './env'
import { type EquityOptionTuple } from '../domain/equity-option'
import { isValidIsoDate } from '../domain/iso-date'
import { type JsonValue } from '../domain/json-payload'
import { resolveAlpacaEquityOptionTuples } from './alpaca-market'
import {
  loadCachedOptionChain,
  parseOptionChainPayload,
  type CachedStandardOption,
  type ParsedOptionChain,
} from './option-chain-cache'
import { apiBase, brokerApi } from './tastytrade'
import { CallerVisibleError } from './caller-visible-error'

// Error details show enough alternatives to correct a tuple without echoing a full option chain.
const MAX_RESOLUTION_SUGGESTIONS = 8

export class OptionContractUnavailableError extends CallerVisibleError {
  constructor(detail: string) {
    super(`Requested option contract is not available. ${detail}`)
    this.name = 'OptionContractUnavailableError'
  }
}

function shortList(values: string[]): string {
  const unique = [...new Set(values)].sort()
  return unique.length ? unique.slice(0, MAX_RESOLUTION_SUGGESTIONS).join(', ') : 'none'
}

function nearestStrikes(rows: readonly CachedStandardOption[], requestedStrike: number): string {
  const strikes = [...new Set(rows.flatMap((row) => (
    row.strikePrice === undefined ? [] : [row.strikePrice]
  )))]
  return strikes
    .sort((left, right) => Math.abs(left - requestedStrike) - Math.abs(right - requestedStrike))
    .slice(0, MAX_RESOLUTION_SUGGESTIONS)
    .sort((left, right) => left - right)
    .join(', ') || 'none'
}

export interface EquityOptionContract {
  pennyPilot?: boolean
  sharesPerContract: number
  symbol: string
  streamerSymbol?: string
}

export type ResolutionOptions = {
  /** Skip the isolate option-chain cache and read the live broker chain (used for order execution). */
  bypassCache?: boolean
  /**
   * Which listed contract a tuple names, without asking whether it can still be traded: activity
   * and opening status are skipped. Only for reading back an order already sent, where the
   * question is its identity, never for anything about to be submitted.
   */
  identityOnly?: boolean
  opening?: boolean
  requireStreamerSymbol?: boolean
}

export type ResolvedEquityOptionTuple = EquityOptionTuple & EquityOptionContract

function resolveContractFromChain(
  chain: ParsedOptionChain,
  tuple: EquityOptionTuple,
  options: ResolutionOptions = {},
): EquityOptionContract {
  if (!chain.hasDataItems) {
    throw new OptionContractUnavailableError('The option chain response was incomplete.')
  }
  const standardRows = chain.standardRows
  const expirationRows = standardRows.filter((row) => row.expirationDate === tuple.expiry)
  if (!expirationRows.length) {
    // Suggestions reach the caller in a caller-visible message, so only values that bind to a
    // calendar date are echoed; any other provider text in that field is dropped, not relayed.
    throw new OptionContractUnavailableError(`Available standard expirations: ${shortList(standardRows.map((row) => row.expirationDate).filter(isValidIsoDate))}.`)
  }
  const sideRows = expirationRows.filter((row) => row.optionType === tuple.optionType)
  const strikeRows = sideRows.filter((row) => row.strikePrice === tuple.strike)
  if (!strikeRows.length) {
    throw new OptionContractUnavailableError(`Nearest ${tuple.optionType === 'C' ? 'call' : 'put'} strikes: ${nearestStrikes(sideRows, tuple.strike)}.`)
  }
  const candidates: EquityOptionContract[] = []
  for (const row of strikeRows) {
    if ((!options.identityOnly && !row.active)
      || (!options.identityOnly && options.opening && row.isClosingOnly !== false)
      || !row.symbol
      || row.sharesPerContract === undefined
      || !Number.isSafeInteger(row.sharesPerContract)
      || row.sharesPerContract <= 0) continue
    const candidate: EquityOptionContract = { symbol: row.symbol, sharesPerContract: row.sharesPerContract }
    if (row.streamerSymbol) candidate.streamerSymbol = row.streamerSymbol
    candidates.push(candidate)
  }
  if (candidates.length > 1) throw new OptionContractUnavailableError('The requested tuple is ambiguous: it matched more than one contract.')
  if (candidates.length === 1) {
    const candidate = candidates[0]!
    if (options.requireStreamerSymbol && !candidate.streamerSymbol) {
      throw new OptionContractUnavailableError('The matching contract has no verified market-data streamer symbol.')
    }
    return candidate
  }
  if (options.opening && strikeRows.some((row) => row.active && row.isClosingOnly !== false)) {
    throw new OptionContractUnavailableError('The matching contract is closing-only or its opening status could not be verified.')
  }
  throw new OptionContractUnavailableError('The matching contract is inactive or its multiplier could not be verified.')
}

/** Resolve one exact, standard, active contract without assuming its root equals the underlying. */
export function equityOptionContractFromChainTuple(
  payload: JsonValue,
  tuple: EquityOptionTuple,
  options: ResolutionOptions = {},
): EquityOptionContract {
  return resolveContractFromChain(parseOptionChainPayload(payload, tuple.underlying), tuple, options)
}

/** Load one underlying's projected option chain, sharing the per-credential isolate cache. */
export function loadTastytradeOptionChain(
  env: AppEnv,
  underlying: string,
  credential: BrokerCredential,
  options: { bypassCache?: boolean } = {},
): Promise<ParsedOptionChain> {
  return loadCachedOptionChain(
    apiBase(env),
    underlying,
    credential,
    () => brokerApi().tastyRequest(env, `/option-chains/${encodeURIComponent(underlying)}`, {}, credential),
    options,
  )
}

/** Fetch each underlying once (reusing the isolate catalog cache for reads), then resolve tuples. */
export async function resolveEquityOptionTuples(
  env: AppEnv,
  tuples: readonly EquityOptionTuple[],
  credential: BrokerCredential,
  options: ResolutionOptions = {},
): Promise<ResolvedEquityOptionTuple[]> {
  if (credential.broker === 'alpaca') {
    return resolveAlpacaEquityOptionTuples(env, tuples, credential, options)
  }
  const groups = new Map<string, Array<{ index: number; tuple: EquityOptionTuple }>>()
  tuples.forEach((tuple, index) => {
    const group = groups.get(tuple.underlying) ?? []
    group.push({ index, tuple })
    groups.set(tuple.underlying, group)
  })
  // The groups partition every tuple index exactly once, and an unresolvable tuple throws,
  // so every requested slot is filled when the loop ends.
  const resolved: ResolvedEquityOptionTuple[] = []
  for (const [underlying, group] of groups) {
    const chain = await loadTastytradeOptionChain(env, underlying, credential, { bypassCache: options.bypassCache })
    for (const { index, tuple } of group) {
      resolved[index] = { ...tuple, ...resolveContractFromChain(chain, tuple, options) }
    }
  }
  return resolved
}
