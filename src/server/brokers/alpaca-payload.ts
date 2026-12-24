import {
  BROKER_ORDER_ID_MAX_LENGTH,
  BROKER_SYMBOL_MAX_LENGTH,
  type BrokerAccountListing,
  type BrokerAccountSnapshot,
  type BrokerBalances,
  type BrokerHistoryOrder,
  type BrokerHistoryOrderLeg,
  type BrokerHistoryTransaction,
  type BrokerOrderRecord,
  type BrokerOrderRecordLeg,
  type BrokerPosition,
  type BrokerWorkingOrder,
} from '../../domain/broker'
import { errorName, failureCode, toError } from '../../domain/failure'
import { MAX_PROVIDER_LABEL_LENGTH, parseEquitySymbol } from '../../domain/instrument'
import { isValidIsoDate } from '../../domain/iso-date'
import {
  JsonArraySchema,
  jsonLooseText,
  jsonNumber,
  jsonObject,
  jsonText,
  type JsonObject,
  type JsonValue,
} from '../../domain/json-payload'
import { ALPACA_BROKER_ID } from '../alpaca-oauth'
import { MAX_HISTORY_ORDER_LEGS } from '../brokerage-read-contracts'
import {
  invalidResponse,
  optionalDate,
  optionalNumber,
  optionalText,
  optionalTimestamp,
  requiredIdentifier,
  requiredText,
  requiredTimestamp,
} from '../brokerage-read-normalization'
import { CallerVisibleError } from '../caller-visible-error'
import { echoesOrderPayload, type OrderPayload } from '../order-payload'
import {
  BrokerageSubmissionUnknownError,
  BrokerOrderRejectedError,
  BrokerSnapshotError,
} from './contract'

/** Alpaca issues RFC 4122 UUID order ids (36 characters: 8-4-4-4-12 hex). */
export const ALPACA_ORDER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isAlpacaOrderId(orderId: string): boolean {
  return ALPACA_ORDER_ID.test(orderId)
}

/** Standard OCC contract multiplier for US equity options traded through Alpaca. */
export const ALPACA_OPTION_MULTIPLIER = 100

/** Alpaca Trading API v2 maximum page size for `/v2/orders`. */
export const ALPACA_ORDERS_PAGE_SIZE = 500

/** Alpaca Trading API v2 maximum page size for `/v2/account/activities`. */
export const ALPACA_ACTIVITIES_PAGE_SIZE = 100

// Standard OCC option symbols use a 1-6 character root (right-padded with spaces to 6 characters
// in canonical 21-char OCC notation, or unpadded in Alpaca's compact wire format) followed by
// YYMMDD, C/P, and an 8-digit strike in thousandths of a dollar.
const COMPACT_OCC_REGEX = /^([A-Z][A-Z0-9]{0,5})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/
const PADDED_OCC_REGEX = /^([A-Z][A-Z0-9]{0,5})( {0,5})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/

export type ParsedOccOptionSymbol = {
  alpacaSymbol: string
  expiry: string
  occSymbol: string
  optionType: 'C' | 'P'
  root: string
  strike: number
}

/**
 * Parse either 21-char padded OCC (`AAPL  260918C00200000`) or Alpaca compact OCC
 * (`AAPL260918C00200000`). Rejects malformed spacing, impossible calendar dates, and zero strikes.
 */
export function parseOccOptionSymbol(raw: string): ParsedOccOptionSymbol | undefined {
  const normalized = raw.toUpperCase()
  let root: string
  let yy: string
  let mm: string
  let dd: string
  let optionType: 'C' | 'P'
  let strikeDigits: string

  const compact = COMPACT_OCC_REGEX.exec(normalized)
  if (compact) {
    root = compact[1]!
    yy = compact[2]!
    mm = compact[3]!
    dd = compact[4]!
    optionType = compact[5] === 'C' ? 'C' : 'P'
    strikeDigits = compact[6]!
  } else {
    const padded = PADDED_OCC_REGEX.exec(normalized)
    if (!padded || padded[1]!.length + padded[2]!.length !== 6) return undefined
    root = padded[1]!
    yy = padded[3]!
    mm = padded[4]!
    dd = padded[5]!
    optionType = padded[6] === 'C' ? 'C' : 'P'
    strikeDigits = padded[7]!
  }

  const expiry = `20${yy}-${mm}-${dd}`
  if (!isValidIsoDate(expiry)) return undefined
  const strike = Number(strikeDigits) / 1_000
  if (!Number.isFinite(strike) || strike <= 0) return undefined

  const suffix = `${yy}${mm}${dd}${optionType}${strikeDigits}`
  return {
    alpacaSymbol: `${root}${suffix}`,
    expiry,
    occSymbol: `${root.padEnd(6, ' ')}${suffix}`,
    optionType,
    root,
    strike,
  }
}

/** Normalize an OCC option symbol into Alpaca's compact no-space format (`AAPL260918C00200000`). */
export function normalizeOccSymbolForAlpaca(symbol: string): string {
  const parsed = parseOccOptionSymbol(symbol)
  if (!parsed) throw new CallerVisibleError('AlpacaPayload:invalid-option-symbol')
  return parsed.alpacaSymbol
}

/**
 * Normalize an OCC option symbol into SpicyTrade's canonical 21-char padded OCC format
 * (`AAPL  260918C00200000`) so position-close matching and order-echo checks stay consistent
 * with contracts resolved from the live option chain.
 */
export function normalizeOccSymbolForDomain(symbol: string): string {
  const parsed = parseOccOptionSymbol(symbol)
  if (!parsed) throw new CallerVisibleError('AlpacaPayload:invalid-option-symbol')
  return parsed.occSymbol
}

const ALPACA_DOT_SHARE_CLASS_REGEX = /^[A-Z0-9]{1,6}\.[A-Z0-9]{1,3}$/

/**
 * Normalize a US equity symbol for Alpaca (`BRK/B` -> `BRK.B`).
 * Only applies to `us_equity` / `Equity`; option OCC and crypto pairs (`BTC/USD`) use separate paths.
 */
export function normalizeEquitySymbolForAlpaca(symbol: string): string {
  const canonical = parseEquitySymbol(symbol.trim().toUpperCase().replace('.', '/'))
  if (!canonical) throw new CallerVisibleError('AlpacaOrder:invalid-symbol')
  return canonical.replace('/', '.')
}

/**
 * Normalize an Alpaca `us_equity` symbol into SpicyTrade's canonical slash share-class format
 * (`BRK.B` -> `BRK/B`, `BF.A` -> `BF/A`). Leaves non-share-class tickers untouched.
 */
export function normalizeEquitySymbolForDomain(symbol: string): string {
  const normalized = symbol.trim().toUpperCase()
  return ALPACA_DOT_SHARE_CLASS_REGEX.test(normalized)
    ? normalized.replace('.', '/')
    : normalized
}

function detail(cause: unknown): string {
  const error = toError(cause)
  return failureCode(error) ?? errorName(error)
}

function requiredNumber(row: JsonObject, field: string): number {
  const parsed = jsonNumber(row[field])
  if (parsed === undefined) throw new Error(`AlpacaPayload:invalid-${field}`)
  return parsed
}

function optionalFiniteNumber(row: JsonObject, field: string): number | undefined {
  if (row[field] === undefined || row[field] === null) return undefined
  return requiredNumber(row, field)
}

function optionalStrictBoolean(row: JsonObject, field: string): boolean | undefined {
  const value = row[field]
  if (value === undefined || value === null) return undefined
  if (value !== true && value !== false) throw new Error(`AlpacaPayload:invalid-${field}`)
  return value
}

function accountListingFromObject(row: JsonObject): BrokerAccountListing | undefined {
  const accountId = jsonText(row.id)
  const status = jsonText(row.status)
  if (!accountId || !isAlpacaOrderId(accountId) || !status) {
    throw new CallerVisibleError('AlpacaAccount:invalid-account')
  }
  if (status.toUpperCase() !== 'ACTIVE') return undefined

  const listing: BrokerAccountListing = {
    accountNumber: accountId,
    broker: ALPACA_BROKER_ID,
  }
  if (row.multiplier !== undefined && row.multiplier !== null) {
    const multiplier = jsonNumber(row.multiplier)
    if (multiplier === undefined || !Number.isSafeInteger(multiplier) || multiplier < 1) {
      throw new CallerVisibleError('AlpacaAccount:invalid-account')
    }
    const marginOrCash = multiplier === 1 ? 'Cash' : 'Margin'
    listing.marginOrCash = marginOrCash
    listing.accountType = multiplier === 1 ? 'Individual Cash' : 'Individual Margin'
  }
  return listing
}

/**
 * Normalize Alpaca `/v2/account` (or an array of account objects) into active account listings.
 * Inactive or closed accounts are excluded; malformed rows or duplicate account ids fail closed.
 */
export function alpacaAccountListingFromPayload(payload: JsonValue): BrokerAccountListing[] {
  const rows = JsonArraySchema.safeParse(payload).data
  if (rows) {
    const listings: BrokerAccountListing[] = []
    const seen = new Set<string>()
    for (const item of rows) {
      const row = jsonObject(item)
      if (!row) throw new CallerVisibleError('AlpacaAccount:invalid-account')
      const listing = accountListingFromObject(row)
      if (!listing) continue
      if (seen.has(listing.accountNumber)) throw new CallerVisibleError('AlpacaAccount:duplicate-account')
      seen.add(listing.accountNumber)
      listings.push(listing)
    }
    return listings
  }
  const single = jsonObject(payload)
  if (!single) throw new CallerVisibleError('AlpacaAccount:invalid-account')
  const listing = accountListingFromObject(single)
  return listing ? [listing] : []
}

export type AlpacaAccountPreflight = {
  accountBlocked: boolean
  active: boolean
  balances: BrokerBalances
  optionsTradingLevel?: number
  tradeSuspendedByUser: boolean
  tradingBlocked: boolean
}

/**
 * Parse live balances and trading-eligibility flags from one Alpaca `/v2/account` object.
 * Fails closed on account mismatch, non-USD currency, missing live `equity`, or malformed fields.
 */
export function alpacaAccountPreflightFromPayload(
  payload: JsonValue,
  expectedAccountId?: string,
): AlpacaAccountPreflight {
  const row = jsonObject(payload)
  if (!row) throw new Error('AlpacaPayload:invalid-account-record')

  const accountId = jsonText(row.id)
  if (!accountId || !isAlpacaOrderId(accountId)) throw new Error('AlpacaPayload:invalid-account-id')
  if (expectedAccountId !== undefined && accountId !== expectedAccountId) {
    throw new Error('AlpacaPayload:account-mismatch')
  }

  const status = jsonText(row.status)
  if (!status) throw new Error('AlpacaPayload:invalid-status')

  if (row.currency !== undefined && row.currency !== null) {
    const currency = jsonText(row.currency)?.toUpperCase()
    if (currency !== 'USD') throw new Error('AlpacaPayload:unsupported-currency')
  }

  // Require Alpaca's live `equity` figure; never borrow `last_equity` (previous close).
  const netLiquidatingValue = requiredNumber(row, 'equity')
  const cashBalance = requiredNumber(row, 'cash')
  const equityBuyingPower = requiredNumber(row, 'buying_power')
  const dayTradingBuyingPower = requiredNumber(row, 'daytrading_buying_power')
  const nonMarginableBuyingPower = requiredNumber(row, 'non_marginable_buying_power')
  const optionsBuyingPower = optionalFiniteNumber(row, 'options_buying_power')
  const cashWithdrawable = optionalFiniteNumber(row, 'cash_withdrawable')

  // Alpaca Trading API v2 always reports `non_marginable_buying_power` (1x settled/cash funds),
  // while `options_buying_power` and `cash_withdrawable` are optional on some account tiers.
  // Defaults apply only when those optional fields are omitted, never when present and malformed.
  const balances: BrokerBalances = {
    availableTradingFunds: nonMarginableBuyingPower,
    cashAvailableToWithdraw: cashWithdrawable ?? Math.min(cashBalance, nonMarginableBuyingPower),
    cashBalance,
    dayTradingBuyingPower,
    derivativeBuyingPower: optionsBuyingPower ?? nonMarginableBuyingPower,
    equityBuyingPower,
    netLiquidatingValue,
  }

  const accountBlocked = optionalStrictBoolean(row, 'account_blocked') ?? false
  const tradingBlocked = optionalStrictBoolean(row, 'trading_blocked') ?? false
  const tradeSuspendedByUser = optionalStrictBoolean(row, 'trade_suspended_by_user') ?? false
  const optionsLevel = optionalFiniteNumber(row, 'options_trading_level')
  if (optionsLevel !== undefined && (!Number.isSafeInteger(optionsLevel) || optionsLevel < 0)) {
    throw new Error('AlpacaPayload:invalid-options_trading_level')
  }

  const preflight: AlpacaAccountPreflight = {
    accountBlocked,
    active: status.toUpperCase() === 'ACTIVE',
    balances,
    tradeSuspendedByUser,
    tradingBlocked,
  }
  if (optionsLevel !== undefined) preflight.optionsTradingLevel = optionsLevel
  return preflight
}

export function alpacaBalancesFromPayload(
  payload: JsonValue,
  expectedAccountId?: string,
): BrokerBalances {
  return alpacaAccountPreflightFromPayload(payload, expectedAccountId).balances
}

function normalizeAssetClass(raw: string): string {
  const lowered = raw.toLowerCase()
  if (lowered === 'us_equity') return 'Equity'
  if (lowered === 'us_option') return 'Equity Option'
  if (lowered === 'crypto') return 'Crypto'
  return raw
}

function positionFromRecord(row: JsonObject): BrokerPosition | undefined {
  const rawSymbol = jsonText(row.symbol)
  const rawAssetClass = jsonText(row.asset_class)
  const qty = jsonNumber(row.qty)
  const rawSide = jsonText(row.side)?.toLowerCase()
  if (!rawSymbol || !rawAssetClass || qty === undefined) {
    throw new Error('AlpacaAccount:invalid-position')
  }
  if (qty === 0 && (rawSide === undefined || rawSide === 'long' || rawSide === 'short')) {
    return undefined
  }
  if (rawSide !== 'long' && rawSide !== 'short') {
    throw new Error('AlpacaAccount:invalid-position')
  }
  // Alpaca encodes short positions as negative `qty` paired with `side: "short"`; refuse any
  // contradiction between sign and side rather than guessing which one to trust.
  if ((rawSide === 'long' && qty <= 0) || (rawSide === 'short' && qty >= 0)) {
    throw new Error('AlpacaAccount:invalid-position')
  }

  const instrumentType = normalizeAssetClass(rawAssetClass)
  const direction: 'Long' | 'Short' = rawSide === 'long' ? 'Long' : 'Short'
  const quantity = Math.abs(qty)

  let symbol = rawSymbol.toUpperCase()
  let underlying = symbol
  let expiresAt: string | undefined
  if (instrumentType === 'Equity Option') {
    const occ = parseOccOptionSymbol(rawSymbol)
    if (!occ) throw new Error('AlpacaAccount:invalid-position-option-symbol')
    symbol = occ.occSymbol
    underlying = occ.root
    expiresAt = occ.expiry
  } else if (instrumentType === 'Equity') {
    symbol = normalizeEquitySymbolForDomain(rawSymbol)
    underlying = symbol
  }

  const averageOpenPrice = optionalFiniteNumber(row, 'avg_entry_price')
  const position: BrokerPosition = {
    direction,
    instrumentType,
    quantity,
    symbol,
    underlying,
  }
  if (averageOpenPrice !== undefined) position.averageOpenPrice = averageOpenPrice
  if (expiresAt) position.expiresAt = expiresAt
  return position
}

/** Parse Alpaca `/v2/positions` array into domain `BrokerPosition[]`; fails closed on bad rows. */
export function alpacaPositionsFromPayload(payload: JsonValue): BrokerPosition[] {
  const items = JsonArraySchema.safeParse(payload).data
  if (!items) throw new BrokerSnapshotError('positions', 'page', 'AlpacaAccount:invalid-positions-collection')
  const rows = items.map((item) => {
    const row = jsonObject(item)
    if (!row) throw new BrokerSnapshotError('positions', 'page', 'AlpacaAccount:invalid-positions-collection')
    return row
  })
  try {
    return rows.flatMap((row) => {
      const position = positionFromRecord(row)
      return position ? [position] : []
    })
  } catch (cause) {
    throw new BrokerSnapshotError('positions', 'record', detail(cause))
  }
}

const TERMINAL_ORDER_STATUSES = new Set([
  'canceled',
  'cancelled',
  'expired',
  'filled',
  'rejected',
  'replaced',
])

const EDITABLE_ORDER_STATUSES = new Set([
  'accepted',
  'held',
  'new',
  'partially_filled',
])

const TERMINAL_TIMESTAMP_FIELDS = [
  'canceled_at',
  'expired_at',
  'failed_at',
  'filled_at',
  'replaced_at',
] as const

function hasTerminalTimestamp(row: JsonObject): boolean {
  return TERMINAL_TIMESTAMP_FIELDS.some((field) => jsonText(row[field]) !== undefined)
}

/** Treat active and unfamiliar statuses as working; exclude only verified terminal orders. */
export function isWorkingAlpacaOrderRecord(row: JsonObject): boolean {
  if (hasTerminalTimestamp(row)) return false
  const status = jsonText(row.status)?.toLowerCase() ?? ''
  return !TERMINAL_ORDER_STATUSES.has(status)
}

function normalizeOrderType(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const lowered = raw.toLowerCase()
  if (lowered === 'limit') return 'Limit'
  if (lowered === 'market') return 'Market'
  if (lowered === 'stop') return 'Stop'
  if (lowered === 'stop_limit') return 'Stop Limit'
  if (lowered === 'trailing_stop') return 'Trailing Stop'
  return raw
}

function normalizeTimeInForce(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const lowered = raw.toLowerCase()
  if (lowered === 'day') return 'Day'
  if (lowered === 'gtc') return 'GTC'
  if (lowered === 'opg') return 'OPG'
  if (lowered === 'cls') return 'CLS'
  if (lowered === 'ioc') return 'IOC'
  if (lowered === 'fok') return 'FOK'
  return raw
}

function normalizeAction(intentRaw: string | undefined, sideRaw: string | undefined): string | undefined {
  if (intentRaw) {
    const intent = intentRaw.toLowerCase()
    if (intent === 'buy_to_open') return 'Buy to Open'
    if (intent === 'sell_to_open') return 'Sell to Open'
    if (intent === 'buy_to_close') return 'Buy to Close'
    if (intent === 'sell_to_close') return 'Sell to Close'
    return undefined
  }
  if (!sideRaw) return undefined
  const side = sideRaw.toLowerCase()
  if (side === 'buy') return 'Buy'
  if (side === 'sell') return 'Sell'
  return undefined
}

function normalizeOrderSymbol(rawSymbol: string | undefined, instrumentType: string | undefined): string | undefined {
  if (!rawSymbol) return undefined
  if (instrumentType === 'Equity Option') return parseOccOptionSymbol(rawSymbol)?.occSymbol
  if (instrumentType === 'Equity') return normalizeEquitySymbolForDomain(rawSymbol)
  return rawSymbol.toUpperCase()
}

function deriveLegInstrumentType(leg: JsonObject, isMultiLeg: boolean): string | undefined {
  const rawClass = jsonText(leg.asset_class)
  if (rawClass) return normalizeAssetClass(rawClass)
  if (isMultiLeg) {
    const rawSymbol = jsonText(leg.symbol)
    if (rawSymbol && parseOccOptionSymbol(rawSymbol)) return 'Equity Option'
  }
  return undefined
}

function deriveLegQuantity(leg: JsonObject, parentQty: number | undefined): number | undefined {
  const directQty = jsonNumber(leg.qty)
  const ratioQty = jsonNumber(leg.ratio_qty)
  if (directQty !== undefined) {
    if (ratioQty !== undefined && parentQty !== undefined && directQty !== parentQty * ratioQty) {
      return undefined
    }
    return directQty
  }
  if (ratioQty !== undefined && parentQty !== undefined) {
    return parentQty * ratioQty
  }
  return undefined
}

function orderRecordLegFromRow(
  leg: JsonObject,
  parentQty: number | undefined,
  parentFilledQty: number | undefined,
  isMultiLeg: boolean,
): BrokerOrderRecordLeg {
  const instrumentType = deriveLegInstrumentType(leg, isMultiLeg)
  const quantity = deriveLegQuantity(leg, parentQty)
  const ratioQty = jsonNumber(leg.ratio_qty)
  let filledQty: number | undefined
  if (leg.filled_qty !== undefined && leg.filled_qty !== null) {
    filledQty = jsonNumber(leg.filled_qty)
  } else if (isMultiLeg && parentFilledQty !== undefined && ratioQty !== undefined) {
    filledQty = parentFilledQty * ratioQty
  }
  let fillCount: number | undefined
  let remainingQuantity: number | undefined
  if (quantity !== undefined && filledQty !== undefined && filledQty >= 0 && filledQty <= quantity) {
    fillCount = filledQty > 0 ? 1 : 0
    remainingQuantity = quantity - filledQty
  }
  return {
    action: normalizeAction(jsonText(leg.position_intent), jsonText(leg.side)),
    fillCount,
    instrumentType,
    quantity,
    remainingQuantity,
    symbol: normalizeOrderSymbol(jsonText(leg.symbol), instrumentType),
  }
}

type OrderPriceEffect = {
  price?: number
  priceEffect?: string
}

function priceAndEffect(row: JsonObject, isMultiLeg: boolean): OrderPriceEffect {
  const rawLimit = jsonNumber(row.limit_price)
  if (isMultiLeg) {
    if (rawLimit === undefined || rawLimit === 0) return {}
    // Alpaca encodes mleg net debits as positive `limit_price` and net credits as negative.
    return {
      price: Math.abs(rawLimit),
      priceEffect: rawLimit > 0 ? 'Debit' : 'Credit',
    }
  }
  const side = jsonText(row.side)?.toLowerCase()
  const priceEffect = side === 'buy' ? 'Debit' : side === 'sell' ? 'Credit' : undefined
  const result: OrderPriceEffect = {}
  if (rawLimit !== undefined) result.price = rawLimit
  if (priceEffect) result.priceEffect = priceEffect
  return result
}

/**
 * Report one Alpaca order row as a provider-neutral `BrokerOrderRecord` without repairing
 * missing or unreadable fields. Replacement echo checks and reconciliation fingerprints rely
 * on unreadable fields reading back as `undefined` ("not a match").
 */
export function alpacaOrderRecord(row: JsonObject): BrokerOrderRecord {
  const orderClass = jsonText(row.order_class)?.toLowerCase()
  const isMultiLeg = orderClass === 'mleg'
  const status = jsonLooseText(row.status)
  const loweredStatus = status?.toLowerCase() ?? ''
  const terminal = !isWorkingAlpacaOrderRecord(row)
  const editable = !terminal && EDITABLE_ORDER_STATUSES.has(loweredStatus)
  const rejected = loweredStatus === 'rejected'
  const parentQty = jsonNumber(row.qty)
  const parentFilledQty = jsonNumber(row.filled_qty)

  let legs: Array<BrokerOrderRecordLeg | undefined> | undefined
  if (isMultiLeg) {
    const rawLegs = JsonArraySchema.safeParse(row.legs).data
    legs = rawLegs?.map((value) => {
      const legRow = jsonObject(value)
      return legRow ? orderRecordLegFromRow(legRow, parentQty, parentFilledQty, true) : undefined
    })
  } else if (jsonText(row.symbol) !== undefined || jsonText(row.side) !== undefined) {
    legs = [orderRecordLegFromRow(row, undefined, undefined, false)]
  }

  const { price, priceEffect } = priceAndEffect(row, isMultiLeg)
  return {
    editable,
    id: jsonLooseText(row.id),
    legs,
    orderType: normalizeOrderType(jsonText(row.type) ?? jsonText(row.order_type)),
    price,
    priceEffect,
    receivedAt: jsonLooseText(row.submitted_at) ?? jsonLooseText(row.created_at),
    rejected,
    replacesOrderId: jsonLooseText(row.replaces),
    status,
    terminal,
    timeInForce: normalizeTimeInForce(jsonText(row.time_in_force)),
    updatedAt: jsonLooseText(row.updated_at) ?? jsonLooseText(row.submitted_at) ?? jsonLooseText(row.created_at),
  }
}

/** Unwrap a single Alpaca order object; collections or non-objects fail closed. */
export function alpacaOrderFromPayload(payload: JsonValue): BrokerOrderRecord {
  const row = jsonObject(payload)
  if (!row) throw new CallerVisibleError('OrderReplacement:invalid-order')
  return alpacaOrderRecord(row)
}

const COMPLEX_CHILD_ORDER_CLASSES = new Set(['bracket', 'oco', 'oto'])

function singleWorkingOrder(row: JsonObject, complexOrderId?: string): BrokerWorkingOrder | undefined {
  if (!isWorkingAlpacaOrderRecord(row)) return undefined
  const record = alpacaOrderRecord(row)
  const id = record.id && record.id.length <= BROKER_ORDER_ID_MAX_LENGTH ? record.id : undefined
  if (!id || !record.status || !record.orderType || !record.legs?.length) {
    throw new Error('AlpacaPayload:invalid-working-order')
  }
  const legs = record.legs.map((leg) => {
    if (!leg?.action || !leg.instrumentType || leg.quantity === undefined || leg.quantity <= 0 || !leg.symbol) {
      throw new Error('AlpacaPayload:invalid-order-leg')
    }
    return {
      action: leg.action,
      instrumentType: leg.instrumentType,
      quantity: leg.quantity,
      symbol: leg.symbol,
    }
  })
  const order: BrokerWorkingOrder = {
    id,
    legs,
    status: record.status,
    symbol: legs[0]!.symbol,
    type: record.orderType,
  }
  if (complexOrderId) order.complexOrderId = complexOrderId
  if (record.price !== undefined) order.price = record.price
  if (record.priceEffect) order.priceEffect = record.priceEffect
  if (record.timeInForce) order.timeInForce = record.timeInForce
  return order
}

function workingOrdersFromRow(row: JsonObject): BrokerWorkingOrder[] {
  const orderClass = jsonText(row.order_class)?.toLowerCase() ?? ''
  const expanded: BrokerWorkingOrder[] = []
  const parent = singleWorkingOrder(row)
  if (parent) expanded.push(parent)
  // For bracket / OCO / OTO orders returned with `nested=true`, child legs are independent
  // working exit orders (take-profit / stop-loss) that must remain visible to risk checks.
  if (COMPLEX_CHILD_ORDER_CLASSES.has(orderClass) && row.legs !== undefined && row.legs !== null) {
    const parentId = jsonLooseText(row.id)
    if (!parentId || parentId.length > BROKER_ORDER_ID_MAX_LENGTH) {
      throw new Error('AlpacaPayload:invalid-complex-order')
    }
    const rawChildren = JsonArraySchema.safeParse(row.legs).data
    if (!rawChildren) throw new Error('AlpacaPayload:invalid-complex-order')
    for (const value of rawChildren) {
      const childRow = jsonObject(value)
      if (!childRow) throw new Error('AlpacaPayload:invalid-complex-order')
      const child = singleWorkingOrder(childRow, parentId)
      if (child) expanded.push(child)
    }
  }
  return expanded
}

/** Parse Alpaca `/v2/orders?status=open&nested=true` rows into `BrokerWorkingOrder[]`. */
export function alpacaWorkingOrdersFromPayload(payload: JsonValue): BrokerWorkingOrder[] {
  const items = JsonArraySchema.safeParse(payload).data
  if (!items) throw new BrokerSnapshotError('orders', 'page', 'AlpacaAccount:invalid-orders-collection')
  const rows = items.map((item) => {
    const row = jsonObject(item)
    if (!row) throw new BrokerSnapshotError('orders', 'page', 'AlpacaAccount:invalid-orders-collection')
    return row
  })
  try {
    const orders = rows.flatMap(workingOrdersFromRow)
    return [...new Map(orders.map((order) => [order.id, order])).values()]
  } catch (cause) {
    throw new BrokerSnapshotError('orders', 'record', detail(cause))
  }
}

/**
 * Pure snapshot compositor: parses positions first, then balances, then orders so callers
 * receive a deterministic `BrokerSnapshotError` regardless of concurrent fetch order.
 */
export function alpacaAccountSnapshotFromPayloads(
  accountPayload: JsonValue,
  positionsPayload: JsonValue,
  ordersPayload: JsonValue,
  expectedAccountId: string,
  asOf = new Date().toISOString(),
): BrokerAccountSnapshot {
  const positions = alpacaPositionsFromPayload(positionsPayload)
  let balances: BrokerBalances
  try {
    balances = alpacaBalancesFromPayload(accountPayload, expectedAccountId)
  } catch (cause) {
    throw new BrokerSnapshotError('balances', 'record', detail(cause))
  }
  const orders = alpacaWorkingOrdersFromPayload(ordersPayload)
  return { asOf, balances, orders, positions }
}

/** Normalize one Alpaca `/v2/orders` row for the `readAccountHistory` (`orders`) tool. */
export function alpacaHistoryOrder(row: JsonObject): BrokerHistoryOrder {
  const label = 'Alpaca order history'
  const id = requiredIdentifier(row, 'id', label)
  const record = alpacaOrderRecord(row)
  if (!record.legs || record.legs.length < 1 || record.legs.length > MAX_HISTORY_ORDER_LEGS) {
    return invalidResponse(label)
  }
  const orderType = record.orderType
  const status = record.status
  const timeInForce = record.timeInForce
  if (!orderType || !status || !timeInForce
    || orderType.length > MAX_PROVIDER_LABEL_LENGTH
    || status.length > MAX_PROVIDER_LABEL_LENGTH
    || timeInForce.length > MAX_PROVIDER_LABEL_LENGTH) {
    return invalidResponse(label)
  }
  const legs: BrokerHistoryOrderLeg[] = record.legs.map((leg) => {
    if (!leg?.action || !leg.instrumentType || leg.quantity === undefined || leg.quantity <= 0 || !leg.symbol) {
      return invalidResponse(label)
    }
    if (leg.action.length > MAX_PROVIDER_LABEL_LENGTH
      || leg.instrumentType.length > MAX_PROVIDER_LABEL_LENGTH
      || leg.symbol.length > BROKER_SYMBOL_MAX_LENGTH) {
      return invalidResponse(label)
    }
    const normalizedLeg: BrokerHistoryOrderLeg = {
      action: leg.action,
      instrumentType: leg.instrumentType,
      quantity: leg.quantity,
      symbol: leg.symbol,
    }
    if (leg.remainingQuantity !== undefined) normalizedLeg.remainingQuantity = leg.remainingQuantity
    return normalizedLeg
  })

  const firstLeg = legs[0]!
  let underlyingSymbol = firstLeg.symbol
  let underlyingInstrumentType = firstLeg.instrumentType
  if (firstLeg.instrumentType === 'Equity Option') {
    const occ = parseOccOptionSymbol(firstLeg.symbol)
    if (!occ) return invalidResponse(label)
    underlyingSymbol = occ.root
    underlyingInstrumentType = 'Equity'
  }

  const receivedAt = optionalTimestamp(row, ['submitted_at', 'created_at'], label)
  const updatedAt = requiredTimestamp(row, ['updated_at', 'submitted_at', 'created_at'], label)
  const size = optionalNumber(row, ['qty'], label)

  const order: BrokerHistoryOrder = {
    id,
    legs,
    orderType,
    status,
    timeInForce,
    underlyingInstrumentType,
    underlyingSymbol,
    updatedAt,
  }
  if (record.price !== undefined) order.price = record.price
  if (record.priceEffect) order.priceEffect = record.priceEffect
  if (receivedAt) order.receivedAt = receivedAt
  if (size !== undefined) order.size = size
  return order
}

const TRADE_ACTIVITY_TYPES = new Set(['FILL', 'OPTRD'])
const MONEY_MOVEMENT_ACTIVITY_TYPES = new Set([
  'ACATC',
  'CFEE',
  'CSD',
  'CSW',
  'DIV',
  'DIVCGL',
  'DIVCGS',
  'DIVFEE',
  'DIVFT',
  'DIVNRA',
  'DIVROC',
  'DIVTW',
  'DIVTXEX',
  'FEE',
  'INT',
  'INTNRA',
  'INTTW',
  'JNL',
  'JNLC',
  'OPCSH',
  'PTC',
  'PTR',
  'TAX',
  'TRANS',
])

/** Normalize one Alpaca `/v2/account/activities` row for `readAccountHistory` (`transactions`). */
export function alpacaHistoryTransaction(row: JsonObject): BrokerHistoryTransaction {
  const label = 'Alpaca transaction history'
  const id = requiredIdentifier(row, 'id', label)
  const activityType = requiredText(row, ['activity_type'], label, MAX_PROVIDER_LABEL_LENGTH).toUpperCase()
  const occurredAt = optionalTimestamp(row, ['transaction_time'], label)
    ?? optionalDate(row, ['date'], label)
    ?? invalidResponse(label)

  const transactionType = TRADE_ACTIVITY_TYPES.has(activityType)
    ? 'Trade'
    : MONEY_MOVEMENT_ACTIVITY_TYPES.has(activityType)
      ? 'Money Movement'
      : activityType

  const rawSymbol = optionalText(row, ['symbol'], label, BROKER_SYMBOL_MAX_LENGTH)
  const occ = rawSymbol ? parseOccOptionSymbol(rawSymbol) : undefined
  const domainNonOption = rawSymbol ? normalizeEquitySymbolForDomain(rawSymbol) : undefined
  const symbol = occ ? occ.occSymbol : domainNonOption
  const underlyingSymbol = occ ? occ.root : domainNonOption
  const instrumentType = occ ? 'Equity Option' : rawSymbol ? 'Equity' : undefined

  const rawOrderId = row.order_id
  const orderId = rawOrderId === undefined || rawOrderId === null || rawOrderId === ''
    ? undefined
    : requiredIdentifier(row, 'order_id', label)

  const action = normalizeAction(
    optionalText(row, ['position_intent'], label, MAX_PROVIDER_LABEL_LENGTH),
    optionalText(row, ['side'], label, MAX_PROVIDER_LABEL_LENGTH),
  )
  const netValue = optionalNumber(row, ['net_amount'], label)
  const price = optionalNumber(row, ['price'], label)
  const quantity = optionalNumber(row, ['qty'], label)
  const subType = optionalText(row, ['type'], label, MAX_PROVIDER_LABEL_LENGTH) ?? activityType

  const tx: BrokerHistoryTransaction = {
    id,
    occurredAt,
    transactionSubType: subType,
    transactionType,
  }
  if (action) tx.action = action
  if (instrumentType) tx.instrumentType = instrumentType
  if (netValue !== undefined) tx.netValue = netValue
  if (orderId) tx.orderId = orderId
  if (price !== undefined) tx.price = price
  if (quantity !== undefined) tx.quantity = quantity
  if (symbol) tx.symbol = symbol
  if (underlyingSymbol) tx.underlyingSymbol = underlyingSymbol
  return tx
}

export type AlpacaPositionIntent =
  | 'buy_to_close'
  | 'buy_to_open'
  | 'sell_to_close'
  | 'sell_to_open'

export type AlpacaOrderLegRequest = {
  position_intent: AlpacaPositionIntent
  ratio_qty: string
  side: 'buy' | 'sell'
  symbol: string
}

export type AlpacaSingleOrderRequest = {
  limit_price: string
  position_intent: AlpacaPositionIntent
  qty: string
  side: 'buy' | 'sell'
  symbol: string
  time_in_force: 'day'
  type: 'limit'
}

export type AlpacaMultiLegOrderRequest = {
  legs: AlpacaOrderLegRequest[]
  limit_price: string
  order_class: 'mleg'
  qty: string
  time_in_force: 'day'
  type: 'limit'
}

export type AlpacaOrderRequest = AlpacaMultiLegOrderRequest | AlpacaSingleOrderRequest

export type AlpacaReplaceOrderRequest = {
  limit_price: string
}

type AlpacaIntentAndSide = {
  intent: AlpacaPositionIntent
  side: 'buy' | 'sell'
}

function alpacaIntentAndSide(action: string): AlpacaIntentAndSide {
  if (action === 'Buy to Open') return { intent: 'buy_to_open', side: 'buy' }
  if (action === 'Sell to Open') return { intent: 'sell_to_open', side: 'sell' }
  if (action === 'Buy to Close') return { intent: 'buy_to_close', side: 'buy' }
  if (action === 'Sell to Close') return { intent: 'sell_to_close', side: 'sell' }
  throw new CallerVisibleError('AlpacaOrder:unsupported-action')
}

function validatedLimitPrice(rawPrice: string): number {
  const numeric = Number(rawPrice)
  if (!/^\d+\.\d{2}$/.test(rawPrice) || !Number.isFinite(numeric) || numeric <= 0) {
    throw new CallerVisibleError('AlpacaOrder:invalid-limit-price')
  }
  return numeric
}

/**
 * Translate a SpicyTrade `OrderPayload` (single-leg equity, single-leg equity option with OCC
 * normalization, or 2-leg debit vertical `mleg`) into an Alpaca Trading API v2 order request body.
 */
export function buildAlpacaOrderBody(payload: OrderPayload): AlpacaOrderRequest {
  if (payload['order-type'] !== 'Limit' || payload['time-in-force'] !== 'Day') {
    throw new CallerVisibleError('AlpacaOrder:unsupported-order-parameters')
  }
  validatedLimitPrice(payload.price)

  if (payload.legs.length === 1) {
    const leg = payload.legs[0]!
    if (!Number.isSafeInteger(leg.quantity) || leg.quantity <= 0) {
      throw new CallerVisibleError('AlpacaOrder:invalid-quantity')
    }
    const { intent, side } = alpacaIntentAndSide(leg.action)
    const expectedEffect = side === 'buy' ? 'Debit' : 'Credit'
    if (payload['price-effect'] !== expectedEffect) {
      throw new CallerVisibleError('AlpacaOrder:price-effect-mismatch')
    }
    const symbol = leg['instrument-type'] === 'Equity Option'
      ? normalizeOccSymbolForAlpaca(leg.symbol)
      : normalizeEquitySymbolForAlpaca(leg.symbol)
    return {
      limit_price: payload.price,
      position_intent: intent,
      qty: String(leg.quantity),
      side,
      symbol,
      time_in_force: 'day',
      type: 'limit',
    }
  }

  if (payload.legs.length === 2) {
    const longLeg = payload.legs[0]!
    const shortLeg = payload.legs[1]!
    if (payload['price-effect'] !== 'Debit'
      || longLeg['instrument-type'] !== 'Equity Option'
      || shortLeg['instrument-type'] !== 'Equity Option'
      || longLeg.action !== 'Buy to Open'
      || shortLeg.action !== 'Sell to Open'
      || !Number.isSafeInteger(longLeg.quantity)
      || longLeg.quantity <= 0
      || longLeg.quantity !== shortLeg.quantity) {
      throw new CallerVisibleError('AlpacaOrder:unsupported-multileg-order')
    }
    const longSymbol = normalizeOccSymbolForAlpaca(longLeg.symbol)
    const shortSymbol = normalizeOccSymbolForAlpaca(shortLeg.symbol)
    if (longSymbol === shortSymbol) {
      throw new CallerVisibleError('AlpacaOrder:duplicate-multileg-symbol')
    }
    return {
      legs: [
        {
          position_intent: 'buy_to_open',
          ratio_qty: '1',
          side: 'buy',
          symbol: longSymbol,
        },
        {
          position_intent: 'sell_to_open',
          ratio_qty: '1',
          side: 'sell',
          symbol: shortSymbol,
        },
      ],
      limit_price: payload.price,
      order_class: 'mleg',
      qty: String(longLeg.quantity),
      time_in_force: 'day',
      type: 'limit',
    }
  }

  throw new CallerVisibleError('AlpacaOrder:unsupported-leg-count')
}

/** Build the price-only replacement body for `PATCH /v2/orders/:id`. */
export function buildAlpacaReplaceBody(payload: OrderPayload): AlpacaReplaceOrderRequest {
  buildAlpacaOrderBody(payload)
  return { limit_price: payload.price }
}

/**
 * Canonicalize an `OrderPayload`'s option leg symbols to 21-char padded OCC before calling
 * `echoesOrderPayload`, so echoes match whether callers built `intended` with padded or compact OCC.
 */
function canonicalIntendedOrder(intended: OrderPayload): OrderPayload {
  return {
    ...intended,
    legs: intended.legs.map((leg) => ({
      ...leg,
      symbol: leg['instrument-type'] === 'Equity Option'
        ? normalizeOccSymbolForDomain(leg.symbol)
        : normalizeEquitySymbolForDomain(leg.symbol),
    })),
  }
}

export function echoesAlpacaOrderPayload(record: BrokerOrderRecord, intended: OrderPayload): boolean {
  let canonical: OrderPayload
  try {
    canonical = canonicalIntendedOrder(intended)
  } catch {
    return false
  }
  return echoesOrderPayload(record, canonical)
}

export type AlpacaPlacedOrderReceipt = {
  id: string
  warnings: string[]
}

export type AlpacaReplacedOrderReceipt = {
  id: string
}

/**
 * Validate a 2xx `POST /v2/orders` receipt against the intended `OrderPayload`.
 * An exact echo whose status is `rejected` is a verified refusal; anything else short of an
 * exact echo with a valid Alpaca UUID order id is ambiguous (`BrokerageSubmissionUnknownError`).
 */
export function validateAlpacaPlacedOrder(
  payload: JsonValue,
  intended: OrderPayload,
): AlpacaPlacedOrderReceipt {
  const row = jsonObject(payload)
  if (!row) throw new BrokerageSubmissionUnknownError('Alpaca')
  const record = alpacaOrderRecord(row)
  if (!echoesAlpacaOrderPayload(record, intended)) {
    throw new BrokerageSubmissionUnknownError('Alpaca')
  }
  if (record.rejected) {
    throw new BrokerOrderRejectedError([], 'Alpaca', undefined, 'AlpacaOrderRejected')
  }
  if (!record.id || !isAlpacaOrderId(record.id)) {
    throw new BrokerageSubmissionUnknownError('Alpaca')
  }
  return { id: record.id, warnings: [] }
}

/**
 * Validate a 2xx `PATCH /v2/orders/:id` replacement receipt against `replacedOrderId` and `intended`.
 */
export function validateAlpacaReplacedOrder(
  payload: JsonValue,
  replacedOrderId: string,
  intended: OrderPayload,
): AlpacaReplacedOrderReceipt {
  const row = jsonObject(payload)
  if (!row) throw new BrokerageSubmissionUnknownError('Alpaca')
  const record = alpacaOrderRecord(row)
  const exact = record.id !== undefined
    && isAlpacaOrderId(record.id)
    && record.id !== replacedOrderId
    && record.replacesOrderId === replacedOrderId
    && echoesAlpacaOrderPayload(record, intended)
  if (!exact) throw new BrokerageSubmissionUnknownError('Alpaca')
  if (record.rejected) {
    throw new BrokerOrderRejectedError([], 'Alpaca', undefined, 'AlpacaOrderRejected')
  }
  return { id: record.id! }
}

export type AlpacaBuyingPowerRequirement = {
  amount: number
  bucket: 'derivative' | 'equity' | 'none'
  effect: 'Credit' | 'Debit'
}

/**
 * Compute the buying-power requirement for Alpaca preflight validation.
 * Opening debits check `equityBuyingPower` (equities) or `derivativeBuyingPower` (options/mleg).
 * Risk-reducing closes (`Sell to Close`, `Buy to Close`) never fail on a gross-debit check because
 * closing a short releases margin rather than consuming incremental buying power.
 */
export function requiredBuyingPowerForOrder(payload: OrderPayload): AlpacaBuyingPowerRequirement {
  const price = validatedLimitPrice(payload.price)
  const firstLeg = payload.legs[0]!
  const isOption = payload.legs.some((leg) => leg['instrument-type'] === 'Equity Option')
  const multiplier = isOption ? ALPACA_OPTION_MULTIPLIER : 1
  const amount = Math.round(price * firstLeg.quantity * multiplier * 100) / 100
  const isClose = payload.legs.every((leg) => leg.action.endsWith('to Close'))
  if (isClose) {
    return { amount, bucket: 'none', effect: payload['price-effect'] }
  }
  return {
    amount,
    bucket: isOption ? 'derivative' : 'equity',
    effect: payload['price-effect'],
  }
}

/** Minimum Alpaca options trading level required for opening option legs (undefined for equities/closes). */
export function requiredOptionsTradingLevel(payload: OrderPayload): number | undefined {
  const opensOption = payload.legs.some(
    (leg) => leg['instrument-type'] === 'Equity Option' && leg.action.endsWith('to Open'),
  )
  if (!opensOption) return undefined
  // Alpaca options tiers: Level 2 allows long calls/puts; Level 3 allows multi-leg spreads.
  return payload.legs.length > 1 ? 3 : 2
}
