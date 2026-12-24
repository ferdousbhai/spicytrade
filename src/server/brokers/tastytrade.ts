import {
  BROKER_ACCOUNT_HANDLE_REGEX,
  BROKER_SYMBOL_MAX_LENGTH,
  TASTYTRADE_ORDER_ID,
  type BrokerAccountHistoryPage,
  type BrokerAccountListing,
  type BrokerAccountRef,
  type BrokerAccountSnapshot,
  type BrokerHistoryOrder,
  type BrokerHistoryOrderLeg,
  type BrokerHistoryTransaction,
  type BrokerOrderHistoryPage,
  type BrokerOrderRecord,
  type BrokerPosition,
  type BrokerWorkingOrder,
} from '../../domain/broker'
import { MAX_PROVIDER_LABEL_LENGTH } from '../../domain/instrument'
import {
  JsonArraySchema,
  jsonNumber,
  jsonObject,
  jsonText,
  type JsonObject,
  type JsonValue,
} from '../../domain/json-payload'
import { MAX_HISTORY_ITEMS, MAX_HISTORY_ORDER_LEGS } from '../brokerage-read-contracts'
import {
  finiteNumber,
  invalidResponse,
  itemEnvelope,
  optionalDate,
  optionalNumber,
  optionalText,
  optionalTimestamp,
  requiredIdentifier,
  requiredText,
  requiredTimestamp,
} from '../brokerage-read-normalization'
import { brokerAccountKey } from '../broker-account-key'
import { type BrokerCredential } from '../broker-credential'
import { errorName, failureCode, toError } from '../../domain/failure'
import { type AppEnv } from '../env'
import { replacementOrderPayload } from '../order-payload'
import { brokerApi } from '../tastytrade'
import {
  BrokerageSubmissionUnknownError,
  BrokerCancellationAmbiguousError,
  BrokerOrderProviderRefusalError,
  BrokerSnapshotError,
  type BrokerAdapter,
  type BrokerHistoryQuery,
  type BrokerMutationLease,
  type BrokerOrderDispatch,
  type BrokerOrderDryRunResult,
  type BrokerOrderPlacementAdapter,
  type BrokerOrderSubmitResult,
  type BrokerSnapshotPart,
} from './contract'
import {
  accountBalancesFromPayload,
  BROKER_ACCOUNT_PAGE_SIZE,
  parseAccountPage,
  tastytradeOrderRecord,
  workingOrderRecords,
} from './tastytrade-payload'
import {
  readBuyingPowerSummary,
  rejectDryRunWarnings,
  validateOrderResponse,
  validatePlacedOrderResponse,
  validateReplacementReceipt,
} from './tastytrade-order-response'
import { CallerVisibleError } from '../caller-visible-error'

export { tastytradeOrderRecord }

// Per-page size for paginated reconciliation order-history reads. `readOrderHistory` loops over
// `page-offset` until every page in the bounded date window is read while still failing closed on
// malformed, inconsistent, or repeating pagination.
const RECONCILIATION_HISTORY_PAGE_SIZE = 100

/** One account's REST path; the account number is encoded once, here. */
function accountPath(ref: BrokerAccountRef, suffix: string): string {
  return `/accounts/${encodeURIComponent(ref.accountNumber)}/${suffix}`
}

/**
 * What of a record-parsing failure may reach the caller. Only this repository's own codes pass;
 * anything else -- a TypeError or ZodError from a parser, whose message can quote the payload --
 * is reported by its name alone.
 */
function detail(cause: unknown): string {
  const error = toError(cause)
  return failureCode(error) ?? errorName(error)
}

type AccountCollectionOutcome =
  | { error: BrokerSnapshotError }
  | { rows: JsonObject[] }

/**
 * Fetch every page of one account collection (`positions`, `orders/live`, `complex-orders/live`).
 * Transport failures propagate untouched; page-shape and completeness errors are returned so
 * `loadAccountSnapshot` can report them in a deterministic order across concurrent reads.
 */
async function loadAccountCollection(
  env: AppEnv,
  ref: BrokerAccountRef,
  endpoint: string,
  part: Exclude<BrokerSnapshotPart, 'balances'>,
  credential: BrokerCredential | undefined,
): Promise<AccountCollectionOutcome> {
  const incomplete = (): AccountCollectionOutcome => ({
    error: new BrokerSnapshotError(part, 'page', `TastytradeAccount:incomplete-${part}`),
  })
  const rows: JsonObject[] = []
  const seenPages = new Set<string>()
  let expectedTotal: number | undefined
  for (let pageOffset = 0; ; pageOffset += 1) {
    const payload = await brokerApi().tastyRequest(
      env,
      accountPath(ref, `${endpoint}?per-page=${BROKER_ACCOUNT_PAGE_SIZE}&page-offset=${pageOffset}`),
      {},
      credential,
    )
    let page: { rows: JsonObject[]; total?: number }
    try {
      page = parseAccountPage(payload, part)
    } catch (cause) {
      return { error: new BrokerSnapshotError(part, 'page', detail(cause)) }
    }
    if (pageOffset === 0) expectedTotal = page.total
    else if (page.total !== expectedTotal) return incomplete()
    if (!page.rows.length) {
      return expectedTotal !== undefined && rows.length !== expectedTotal ? incomplete() : { rows }
    }
    const signature = JSON.stringify(page.rows)
    if (seenPages.has(signature)) return incomplete()
    seenPages.add(signature)
    rows.push(...page.rows)
    if (expectedTotal !== undefined) {
      if (rows.length > expectedTotal) return incomplete()
      if (rows.length === expectedTotal) return { rows }
    } else if (page.rows.length < BROKER_ACCOUNT_PAGE_SIZE) {
      return { rows }
    }
  }
}

function unwrapCollection(outcome: AccountCollectionOutcome): JsonObject[] {
  if ('error' in outcome) throw outcome.error
  return outcome.rows
}

function positionFromRecord(row: JsonObject): BrokerPosition | undefined {
  const symbol = jsonText(row.symbol)
  const underlying = jsonText(row['underlying-symbol'])?.toUpperCase()
  const quantity = jsonNumber(row.quantity)
  const direction = jsonText(row['quantity-direction'])
  const instrumentType = jsonText(row['instrument-type'])
  if (!symbol || !underlying || quantity === undefined || quantity < 0 || !instrumentType) {
    throw new Error('TastytradeAccount:invalid-position')
  }
  // A flat row holds nothing, and tastytrade labels its direction `Zero`, so it is skipped
  // before the direction check an open position must pass. Any other word is still refused.
  if (quantity === 0 && (direction === 'Zero' || direction === 'Long' || direction === 'Short')) return undefined
  if (quantity === 0 || (direction !== 'Long' && direction !== 'Short')) {
    throw new Error('TastytradeAccount:invalid-position')
  }
  const averageOpenPrice = jsonNumber(row['average-open-price'])
  if (row['average-open-price'] !== undefined && row['average-open-price'] !== null
    && averageOpenPrice === undefined) throw new Error('TastytradeAccount:invalid-position-average-open-price')
  const rawExpiry = jsonText(row['expires-at'])
  if (row['expires-at'] !== undefined && row['expires-at'] !== null
    && (!rawExpiry || !Number.isFinite(Date.parse(rawExpiry)))) {
    throw new Error('TastytradeAccount:invalid-position-expiry')
  }
  const position: BrokerPosition = { direction, instrumentType, quantity, symbol, underlying }
  if (averageOpenPrice !== undefined) position.averageOpenPrice = averageOpenPrice
  if (rawExpiry) position.expiresAt = rawExpiry
  return position
}

function normalizedPositions(rows: readonly JsonObject[]): BrokerPosition[] {
  try {
    return rows.flatMap((row) => {
      const position = positionFromRecord(row)
      return position ? [position] : []
    })
  } catch (cause) {
    throw new BrokerSnapshotError('positions', 'record', detail(cause))
  }
}

function expandedOrders(rows: readonly JsonObject[], part: BrokerSnapshotPart): BrokerWorkingOrder[] {
  try {
    return rows.flatMap(workingOrderRecords)
  } catch (cause) {
    throw new BrokerSnapshotError(part, 'record', detail(cause))
  }
}

function normalizedOrders(
  ordinaryRows: readonly JsonObject[],
  complexRows: readonly JsonObject[],
): BrokerWorkingOrder[] {
  const expanded = [
    ...expandedOrders(ordinaryRows, 'orders'),
    ...expandedOrders(complexRows, 'complex-orders'),
  ]
  return [...new Map(expanded.map((order) => [order.id, order])).values()]
}

async function listAccounts(
  env: AppEnv,
  credential: BrokerCredential | undefined,
): Promise<BrokerAccountListing[]> {
  const accounts = await brokerApi().listCustomerAccounts(env, credential)
  return accounts.map((account) => {
    const listing: BrokerAccountListing = {
      accountNumber: account.accountNumber,
      broker: 'tastytrade',
    }
    if (account.accountType) listing.accountType = account.accountType
    if (account.marginOrCash) listing.marginOrCash = account.marginOrCash
    return listing
  })
}

async function resolveAccountRef(
  env: AppEnv,
  credential: BrokerCredential | undefined,
  accountHandle?: string,
): Promise<BrokerAccountRef> {
  if (accountHandle !== undefined) {
    if (!BROKER_ACCOUNT_HANDLE_REGEX.test(accountHandle)) {
      throw new CallerVisibleError('BrokerAccount:invalid-handle')
    }
    const accounts = await listAccounts(env, credential)
    for (const account of accounts) {
      if (await brokerAccountKey(env, 'tastytrade', account.accountNumber) === accountHandle) {
        return { accountNumber: account.accountNumber, broker: 'tastytrade' }
      }
    }
    throw new CallerVisibleError('BrokerAccount:not-found')
  }
  // Account discovery is transport -- the customer-accounts read beside `tastyRequest` on the
  // `brokerApi()` seam. The adapter owns the ref shape every account reader above it uses,
  // placement and cancellation included.
  return { accountNumber: await brokerApi().resolveAccountNumber(env, credential), broker: 'tastytrade' }
}

async function loadAccountSnapshot(
  env: AppEnv,
  ref: BrokerAccountRef,
  credential: BrokerCredential | undefined,
): Promise<BrokerAccountSnapshot> {
  // Transport failures propagate untouched. "The broker would not answer" is a different
  // fact from "the broker answered something we refuse to believe", and only the second
  // arrives as a BrokerSnapshotError; callers report them differently.
  const [positionOutcome, balancePayload, orderOutcome, complexOrderOutcome] = await Promise.all([
    loadAccountCollection(env, ref, 'positions', 'positions', credential),
    brokerApi().tastyRequest(env, accountPath(ref, 'balances'), {}, credential),
    loadAccountCollection(env, ref, 'orders/live', 'orders', credential),
    loadAccountCollection(env, ref, 'complex-orders/live', 'complex-orders', credential),
  ])
  // Positions are parsed first, then balances, then orders, so the failure a caller sees is the
  // same whichever of the other pages is also malformed.
  const positions = normalizedPositions(unwrapCollection(positionOutcome))
  let balances
  try {
    balances = accountBalancesFromPayload(balancePayload, ref.accountNumber)
  } catch (cause) {
    throw new BrokerSnapshotError('balances', 'record', detail(cause))
  }
  return {
    asOf: new Date().toISOString(),
    balances,
    positions,
    orders: normalizedOrders(unwrapCollection(orderOutcome), unwrapCollection(complexOrderOutcome)),
  }
}

function historyOrderLeg(value: JsonValue): BrokerHistoryOrderLeg {
  const label = 'Tastytrade order history'
  const row = jsonObject(value) ?? invalidResponse(label)
  return {
    action: requiredText(row, ['action'], label, MAX_PROVIDER_LABEL_LENGTH),
    instrumentType: requiredText(row, ['instrument-type'], label, MAX_PROVIDER_LABEL_LENGTH),
    quantity: finiteNumber(row.quantity, label),
    remainingQuantity: optionalNumber(row, ['remaining-quantity'], label),
    symbol: requiredText(row, ['symbol'], label, BROKER_SYMBOL_MAX_LENGTH),
  }
}

function historyOrder(row: JsonObject): BrokerHistoryOrder {
  const label = 'Tastytrade order history'
  if (!Array.isArray(row.legs) || row.legs.length < 1 || row.legs.length > MAX_HISTORY_ORDER_LEGS) return invalidResponse(label)
  return {
    id: requiredIdentifier(row, 'id', label),
    legs: row.legs.map(historyOrderLeg),
    orderType: requiredText(row, ['order-type'], label, MAX_PROVIDER_LABEL_LENGTH),
    price: optionalNumber(row, ['price'], label),
    priceEffect: optionalText(row, ['price-effect'], label, MAX_PROVIDER_LABEL_LENGTH),
    receivedAt: optionalTimestamp(row, ['received-at'], label),
    // Broker rejection prose (margin, buying power, regulatory rules) can exceed short label widths
    // and is read-only display text, never stored in D1; keep it intact rather than failing the page.
    rejectReason: optionalText(row, ['reject-reason'], label),
    size: optionalNumber(row, ['size'], label),
    status: requiredText(row, ['status'], label, MAX_PROVIDER_LABEL_LENGTH),
    timeInForce: requiredText(row, ['time-in-force'], label, MAX_PROVIDER_LABEL_LENGTH),
    underlyingInstrumentType: requiredText(row, ['underlying-instrument-type'], label, MAX_PROVIDER_LABEL_LENGTH),
    underlyingSymbol: requiredText(row, ['underlying-symbol'], label, BROKER_SYMBOL_MAX_LENGTH),
    updatedAt: requiredTimestamp(row, ['updated-at'], label),
  }
}

function historyTransaction(row: JsonObject): BrokerHistoryTransaction {
  const label = 'Tastytrade transaction history'
  const transactionType = requiredText(row, ['transaction-type'], label, MAX_PROVIDER_LABEL_LENGTH)
  const occurredAt = optionalTimestamp(row, ['executed-at'], label)
    ?? optionalDate(row, ['transaction-date'], label)
    ?? invalidResponse(label)
  const orderId = row['order-id'] === undefined || row['order-id'] === null
    ? undefined
    : requiredIdentifier(row, 'order-id', label)
  const signedMoney = (valueKey: string, effectKey: string) => {
    const value = optionalNumber(row, [valueKey], label)
    if (value === undefined) return undefined
    const effect = requiredText(row, [effectKey], label, MAX_PROVIDER_LABEL_LENGTH)
    // tastytrade marks a zero-value row (an expiration, a receive/deliver) with effect `None`.
    // That is only coherent with a zero amount; `None` beside money that moved is refused.
    if (effect === 'None') return value === 0 ? 0 : invalidResponse(label)
    if (effect !== 'Debit' && effect !== 'Credit') return invalidResponse(label)
    return effect === 'Debit' ? -Math.abs(value) : Math.abs(value)
  }
  return {
    action: optionalText(row, ['action'], label, MAX_PROVIDER_LABEL_LENGTH),
    id: requiredIdentifier(row, 'id', label),
    instrumentType: optionalText(row, ['instrument-type'], label, MAX_PROVIDER_LABEL_LENGTH),
    netValue: signedMoney('net-value', 'net-value-effect'),
    occurredAt,
    orderId,
    price: optionalNumber(row, ['price'], label),
    quantity: optionalNumber(row, ['quantity'], label),
    symbol: optionalText(row, ['symbol'], label, BROKER_SYMBOL_MAX_LENGTH),
    transactionSubType: optionalText(row, ['transaction-sub-type'], label, MAX_PROVIDER_LABEL_LENGTH),
    transactionType,
    underlyingSymbol: optionalText(row, ['underlying-symbol'], label, BROKER_SYMBOL_MAX_LENGTH),
    value: signedMoney('value', 'value-effect'),
  }
}

async function readAccountHistory(
  env: AppEnv,
  ref: BrokerAccountRef,
  request: BrokerHistoryQuery,
  credential: BrokerCredential | undefined,
): Promise<BrokerAccountHistoryPage> {
  const query = new URLSearchParams({
    'page-offset': String(request.pageOffset),
    'per-page': String(request.limit),
    sort: 'Desc',
    'start-date': request.startDate,
  })
  if (request.underlyingSymbol) query.set('underlying-symbol', request.underlyingSymbol)
  if (request.transactionType) query.set('type', request.transactionType)
  let payload: JsonValue
  try {
    payload = await brokerApi().tastyRequest(
      env,
      accountPath(ref, `${request.type}?${query.toString()}`),
      {},
      credential,
    )
  } catch {
    throw new CallerVisibleError(`Tastytrade ${request.type} are unavailable.`)
  }
  const label = request.type === 'transactions' ? 'Tastytrade transaction history' : 'Tastytrade order history'
  // The envelope ceiling is deliberately wider than the model-context budget: it rejects an
  // anomalous upstream fan-out before normalization walks arbitrarily many rows.
  const envelope = itemEnvelope(payload, label, MAX_HISTORY_ITEMS * 2)
  const items = request.type === 'transactions'
    ? envelope.rows.map(historyTransaction)
    : envelope.rows.map(historyOrder)
  if (request.transactionType && items.some((item) => (
    'transactionType' in item && item.transactionType !== request.transactionType
  ))) return invalidResponse(label)
  const page: BrokerAccountHistoryPage = { items, rowCount: envelope.rows.length }
  if (envelope.totalItems !== undefined) page.totalItemCount = envelope.totalItems
  return page
}

/** Unwrap the single-order envelope. Exported so the replacement echo check can be
 *  exercised against a real broker body rather than a hand-built record. */
export function tastytradeOrderFromPayload(payload: JsonValue): BrokerOrderRecord {
  const body = jsonObject(payload)
  const data = jsonObject(body?.data ?? payload)
  // A collection where one order was asked for is ambiguous, never the first row.
  // The failure name is preserved verbatim: it is the existing caller-visible one.
  if (!data || JsonArraySchema.safeParse(data.items).success) throw new CallerVisibleError('OrderReplacement:invalid-order')
  return tastytradeOrderRecord(data)
}

async function readOrder(
  env: AppEnv,
  ref: BrokerAccountRef,
  orderId: string,
  credential: BrokerCredential | undefined,
): Promise<BrokerOrderRecord> {
  return tastytradeOrderFromPayload(await brokerApi().tastyRequest(
    env,
    accountPath(ref, `orders/${encodeURIComponent(orderId)}`),
    {},
    credential,
  ))
}

async function cancelOrder(
  env: AppEnv,
  ref: BrokerAccountRef,
  orderId: string,
  credential: BrokerCredential | undefined,
): Promise<void> {
  try {
    await brokerApi().tastyRequest(
      env,
      accountPath(ref, `orders/${encodeURIComponent(orderId)}`),
      { method: 'DELETE' },
      credential,
    )
  } catch (error) {
    // A provider 4xx proves the cancellation was rejected. A network loss, timeout, 5xx, or
    // unreadable success response after DELETE means the broker may have received it, so it
    // must never become an automatic retry.
    if (error instanceof Error && error.name === 'TastytradeApiError') throw error
    throw new BrokerCancellationAmbiguousError()
  }
}

async function readOrderHistory(
  env: AppEnv,
  ref: BrokerAccountRef,
  options: { endDate?: string; startDate: string },
  credential: BrokerCredential | undefined,
): Promise<BrokerOrderHistoryPage> {
  const orders: BrokerOrderRecord[] = []
  const seenIds = new Set<string>()
  const seenPages = new Set<string>()
  let expectedTotal: number | undefined
  for (let pageOffset = 0; ; pageOffset += 1) {
    const query = new URLSearchParams({
      'page-offset': String(pageOffset),
      'per-page': String(RECONCILIATION_HISTORY_PAGE_SIZE),
      sort: 'Desc',
      'start-date': options.startDate,
    })
    if (options.endDate) query.set('end-date', options.endDate)
    const payload = await brokerApi().tastyRequest(
      env,
      accountPath(ref, `orders?${query.toString()}`),
      {},
      credential,
    )
    const { rows, totalItems } = itemEnvelope(payload, 'Tastytrade order history', RECONCILIATION_HISTORY_PAGE_SIZE)
    if (totalItems !== undefined && totalItems < rows.length) return invalidResponse('Tastytrade order history')
    if (totalItems !== undefined) expectedTotal = Math.max(expectedTotal ?? 0, totalItems)
    if (!rows.length) {
      // An empty page ends pagination; if the broker declared more rows than we collected, keep
      // `complete: false` so an ambiguous submission stays quarantined rather than concluding absence.
      const complete = expectedTotal === undefined || orders.length >= expectedTotal
      return { complete, orders }
    }
    const signature = JSON.stringify(rows)
    if (seenPages.has(signature)) return { complete: false, orders }
    seenPages.add(signature)
    let added = 0
    for (const row of rows) {
      const record = tastytradeOrderRecord(row)
      if (record.id !== undefined) {
        if (seenIds.has(record.id)) continue
        seenIds.add(record.id)
      }
      orders.push(record)
      added += 1
    }
    if (pageOffset > 0 && added === 0) return { complete: false, orders }
    if (expectedTotal !== undefined) {
      if (orders.length >= expectedTotal) return { complete: true, orders }
    } else if (rows.length < RECONCILIATION_HISTORY_PAGE_SIZE) {
      return { complete: true, orders }
    }
  }
}

function withMutationLease<T>(
  env: AppEnv,
  ref: BrokerAccountRef,
  operation: (lease: BrokerMutationLease) => Promise<T>,
): Promise<T> {
  return brokerApi().withBrokerMutationLease(env, ref.accountNumber, operation)
}

function orderPathFor(ref: BrokerAccountRef, replaceOrderId?: string): string {
  return replaceOrderId
    ? accountPath(ref, `orders/${encodeURIComponent(replaceOrderId)}`)
    : accountPath(ref, 'orders')
}

const tastytradePlacement: BrokerOrderPlacementAdapter = {
  async dryRunOrder(
    env: AppEnv,
    ref: BrokerAccountRef,
    dispatch: BrokerOrderDispatch,
    credential: BrokerCredential | undefined,
  ): Promise<BrokerOrderDryRunResult> {
    const orderPath = orderPathFor(ref, dispatch.replaceOrderId)
    const body = dispatch.replaceOrderId ? replacementOrderPayload(dispatch.payload) : dispatch.payload
    const dryRun = await brokerApi().tastyRequest(
      env,
      `${orderPath}/dry-run`,
      { method: 'POST', body },
      credential,
    )
    const validated = validateOrderResponse(dryRun, dispatch.payload)
    rejectDryRunWarnings(validated.warnings, 'Tastytrade')
    const buyingPower = readBuyingPowerSummary(dryRun)
    return { ...buyingPower, warnings: validated.warnings }
  },

  async submitOrder(
    env: AppEnv,
    ref: BrokerAccountRef,
    dispatch: BrokerOrderDispatch,
    options: { signal: AbortSignal },
    credential: BrokerCredential | undefined,
  ): Promise<BrokerOrderSubmitResult> {
    const orderPath = orderPathFor(ref, dispatch.replaceOrderId)
    const body = dispatch.replaceOrderId ? replacementOrderPayload(dispatch.payload) : dispatch.payload
    let placed: JsonValue
    try {
      placed = await brokerApi().tastyRequest(env, orderPath, {
        method: dispatch.replaceOrderId ? 'PUT' : 'POST',
        body,
        signal: options.signal,
      }, credential)
    } catch (error) {
      // A provider 4xx: the broker positively refused the request, so nothing was placed.
      if (error instanceof Error && error.name === 'TastytradeApiError') {
        throw new BrokerOrderProviderRefusalError('Tastytrade', 'TastytradeApiError', error)
      }
      // Ambiguous: the claimed row stays `unresolved`, which is the quarantine.
      throw new BrokerageSubmissionUnknownError('Tastytrade')
    }
    if (dispatch.replaceOrderId) {
      const replaced = validateReplacementReceipt(placed, dispatch.replaceOrderId, dispatch.payload)
      return { id: replaced.id, warnings: [] }
    }
    const accepted = validatePlacedOrderResponse(placed, dispatch.payload)
    return { id: accepted.id, warnings: accepted.warnings }
  },
}

export const tastytradeAdapter: BrokerAdapter = {
  cancelOrder,
  id: 'tastytrade',
  isValidOrderId: (orderId: string) => TASTYTRADE_ORDER_ID.test(orderId),
  listAccounts,
  loadAccountSnapshot,
  placement: tastytradePlacement,
  readAccountHistory,
  readOrder,
  readOrderHistory,
  resolveAccountRef,
  withMutationLease,
}
