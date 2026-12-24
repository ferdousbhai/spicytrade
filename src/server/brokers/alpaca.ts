import {
  BROKER_ACCOUNT_HANDLE_REGEX,
  type BrokerAccountHistoryPage,
  type BrokerAccountListing,
  type BrokerAccountRef,
  type BrokerAccountSnapshot,
  type BrokerHistoryOrder,
  type BrokerHistoryTransaction,
  type BrokerOrderHistoryPage,
  type BrokerOrderRecord,
} from '../../domain/broker'
import { isValidIsoDate } from '../../domain/iso-date'
import { JsonArraySchema, jsonObject, jsonText, type JsonObject, type JsonValue } from '../../domain/json-payload'
import {
  ALPACA_BROKER_ID,
  AlpacaApiError,
  alpacaRequest,
  withAlpacaMutationLease,
} from '../alpaca-oauth'
import { brokerAccountKey } from '../broker-account-key'
import { type BrokerCredential } from '../broker-credential'
import { invalidResponse } from '../brokerage-read-normalization'
import { CallerVisibleError } from '../caller-visible-error'
import { type AppEnv } from '../env'
import {
  ALPACA_ACTIVITIES_PAGE_SIZE,
  ALPACA_OPTION_MULTIPLIER,
  ALPACA_ORDERS_PAGE_SIZE,
  alpacaAccountListingFromPayload,
  alpacaAccountPreflightFromPayload,
  alpacaAccountSnapshotFromPayloads,
  alpacaHistoryOrder,
  alpacaHistoryTransaction,
  alpacaOrderFromPayload,
  alpacaOrderRecord,
  buildAlpacaOrderBody,
  buildAlpacaReplaceBody,
  isAlpacaOrderId,
  requiredBuyingPowerForOrder,
  requiredOptionsTradingLevel,
  validateAlpacaPlacedOrder,
  validateAlpacaReplacedOrder,
} from './alpaca-payload'
import {
  BrokerageSubmissionUnknownError,
  BrokerCancellationAmbiguousError,
  BrokerOrderProviderRefusalError,
  BrokerOrderRejectedError,
  BrokerSnapshotError,
  type BrokerAdapter,
  type BrokerHistoryQuery,
  type BrokerMutationLease,
  type BrokerOrderDispatch,
  type BrokerOrderDryRunResult,
  type BrokerOrderPlacementAdapter,
  type BrokerOrderSubmitResult,
} from './contract'

function isoDateStart(isoDate: string): string {
  if (!isValidIsoDate(isoDate)) throw new CallerVisibleError('AlpacaHistory:invalid-date')
  return `${isoDate}T00:00:00Z`
}

function nextUtcIsoDate(isoDate: string): string {
  if (!isValidIsoDate(isoDate)) throw new CallerVisibleError('AlpacaHistory:invalid-date')
  const parsed = new Date(`${isoDate}T00:00:00Z`)
  parsed.setUTCDate(parsed.getUTCDate() + 1)
  return parsed.toISOString().slice(0, 10)
}

function orderArrayRows(payload: JsonValue, label: string, maxRows: number): JsonObject[] {
  const items = JsonArraySchema.safeParse(payload).data
  if (!items || items.length > maxRows) return invalidResponse(label)
  return items.map((item) => jsonObject(item) ?? invalidResponse(label))
}

function oldestOrderTimestampMs(rows: readonly JsonObject[]): number | undefined {
  let oldestMs: number | undefined
  for (const row of rows) {
    const raw = jsonText(row.created_at) ?? jsonText(row.submitted_at)
    if (!raw) return undefined
    const parsed = Date.parse(raw)
    if (!Number.isFinite(parsed)) return undefined
    if (oldestMs === undefined || parsed < oldestMs) {
      oldestMs = parsed
    }
  }
  return oldestMs
}

async function listAccounts(
  env: AppEnv,
  credential: BrokerCredential | undefined,
): Promise<BrokerAccountListing[]> {
  const payload = await alpacaRequest(env, '/v2/account', {}, credential)
  return alpacaAccountListingFromPayload(payload)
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
      if (await brokerAccountKey(env, ALPACA_BROKER_ID, account.accountNumber) === accountHandle) {
        return { accountNumber: account.accountNumber, broker: ALPACA_BROKER_ID }
      }
    }
    throw new CallerVisibleError('BrokerAccount:not-found')
  }
  const accounts = await listAccounts(env, credential)
  if (accounts.length === 0) throw new CallerVisibleError('AlpacaAccount:not-found')
  if (accounts.length !== 1) throw new CallerVisibleError('AlpacaAccount:explicit-account-required')
  return { accountNumber: accounts[0]!.accountNumber, broker: ALPACA_BROKER_ID }
}

type OpenOrdersOutcome =
  | { error: BrokerSnapshotError }
  | { rows: JsonObject[] }

async function loadAllOpenOrders(
  env: AppEnv,
  ref: BrokerAccountRef,
  credential: BrokerCredential | undefined,
): Promise<OpenOrdersOutcome> {
  const incomplete = (): OpenOrdersOutcome => ({
    error: new BrokerSnapshotError('orders', 'page', 'AlpacaAccount:incomplete-orders'),
  })
  const rows: JsonObject[] = []
  const seenIds = new Set<string>()
  const seenPages = new Set<string>()
  let cursorUntil: string | undefined
  let previousUntilMs: number | undefined

  for (;;) {
    const query = new URLSearchParams({
      direction: 'desc',
      limit: String(ALPACA_ORDERS_PAGE_SIZE),
      nested: 'true',
      status: 'open',
    })
    if (cursorUntil) query.set('until', cursorUntil)
    const payload = await alpacaRequest(
      env,
      `/v2/orders?${query.toString()}`,
      { accountId: ref.accountNumber },
      credential,
    )
    const items = JsonArraySchema.safeParse(payload).data
    if (!items || items.length > ALPACA_ORDERS_PAGE_SIZE) {
      return { error: new BrokerSnapshotError('orders', 'page', 'AlpacaAccount:invalid-orders-collection') }
    }
    const pageRows: JsonObject[] = []
    for (const item of items) {
      const row = jsonObject(item)
      if (!row) {
        return { error: new BrokerSnapshotError('orders', 'page', 'AlpacaAccount:invalid-orders-collection') }
      }
      pageRows.push(row)
    }
    if (!pageRows.length) return { rows }
    const signature = JSON.stringify(pageRows)
    if (seenPages.has(signature)) return incomplete()
    seenPages.add(signature)

    let added = 0
    for (const row of pageRows) {
      const id = jsonText(row.id)
      if (id) {
        if (seenIds.has(id)) continue
        seenIds.add(id)
      }
      rows.push(row)
      added += 1
    }
    if (pageRows.length < ALPACA_ORDERS_PAGE_SIZE) return { rows }
    if (added === 0) return incomplete()
    const oldestMs = oldestOrderTimestampMs(pageRows)
    if (oldestMs === undefined) return incomplete()
    // Alpaca `until` is exclusive and `Date.parse` truncates sub-millisecond precision, so step
    // to `oldestMs + 1` to overlap boundary-millisecond siblings and deduplicate via `seenIds`.
    const nextUntilMs = oldestMs + 1
    if (previousUntilMs !== undefined && nextUntilMs >= previousUntilMs) return incomplete()
    cursorUntil = new Date(nextUntilMs).toISOString()
    previousUntilMs = nextUntilMs
  }
}

async function loadAccountSnapshot(
  env: AppEnv,
  ref: BrokerAccountRef,
  credential: BrokerCredential | undefined,
): Promise<BrokerAccountSnapshot> {
  // Transport failures propagate untouched so callers distinguish unreachable brokers from
  // malformed responses (`BrokerSnapshotError`).
  const [accountPayload, positionsPayload, openOrdersOutcome] = await Promise.all([
    alpacaRequest(env, '/v2/account', { accountId: ref.accountNumber }, credential),
    alpacaRequest(env, '/v2/positions', { accountId: ref.accountNumber }, credential),
    loadAllOpenOrders(env, ref, credential),
  ])
  if ('error' in openOrdersOutcome) {
    // Still validate positions and balances first so the reported error order stays deterministic
    // even when multiple snapshot endpoints are malformed at once.
    alpacaAccountSnapshotFromPayloads(accountPayload, positionsPayload, [], ref.accountNumber)
    throw openOrdersOutcome.error
  }
  return alpacaAccountSnapshotFromPayloads(
    accountPayload,
    positionsPayload,
    openOrdersOutcome.rows,
    ref.accountNumber,
  )
}

async function readOrderHistoryPage(
  env: AppEnv,
  ref: BrokerAccountRef,
  request: BrokerHistoryQuery,
  credential: BrokerCredential | undefined,
): Promise<BrokerAccountHistoryPage> {
  const label = 'Alpaca order history'
  const startIso = isoDateStart(request.startDate)
  const startMs = Date.parse(startIso)
  const skip = request.pageOffset * request.limit
  const targetCount = skip + request.limit + 1
  const singleShot = request.pageOffset === 0 && !request.underlyingSymbol

  const matched: BrokerHistoryOrder[] = []
  const seenIds = new Set<string>()
  const seenPages = new Set<string>()
  let cursorUntil: string | undefined
  let previousUntilMs: number | undefined

  for (;;) {
    const pageLimit = singleShot
      ? request.limit
      : Math.min(ALPACA_ORDERS_PAGE_SIZE, Math.max(request.limit, 100))
    const query = new URLSearchParams({
      after: startIso,
      direction: 'desc',
      limit: String(pageLimit),
      nested: 'true',
      status: 'all',
    })
    if (cursorUntil) query.set('until', cursorUntil)

    let payload: JsonValue
    try {
      payload = await alpacaRequest(
        env,
        `/v2/orders?${query.toString()}`,
        { accountId: ref.accountNumber },
        credential,
      )
    } catch {
      throw new CallerVisibleError('Alpaca orders are unavailable.')
    }
    const rows = orderArrayRows(payload, label, pageLimit)
    if (!rows.length) break
    const signature = JSON.stringify(rows)
    if (seenPages.has(signature)) break
    seenPages.add(signature)

    let addedRaw = 0
    for (const row of rows) {
      const order = alpacaHistoryOrder(row)
      if (seenIds.has(order.id)) continue
      seenIds.add(order.id)
      addedRaw += 1
      if (request.underlyingSymbol && order.underlyingSymbol !== request.underlyingSymbol) continue
      matched.push(order)
      if (!singleShot && matched.length >= targetCount) break
    }
    if (singleShot) return { items: matched, rowCount: matched.length }
    if (matched.length >= targetCount || rows.length < pageLimit || addedRaw === 0) break

    const oldestMs = oldestOrderTimestampMs(rows)
    if (oldestMs === undefined) break
    const nextUntilMs = oldestMs + 1
    if (nextUntilMs <= startMs || (previousUntilMs !== undefined && nextUntilMs >= previousUntilMs)) break
    cursorUntil = new Date(nextUntilMs).toISOString()
    previousUntilMs = nextUntilMs
  }

  const pageItems = matched.slice(skip, skip + request.limit)
  const hasMore = matched.length > skip + request.limit
  return {
    items: pageItems,
    rowCount: hasMore ? request.limit + 1 : pageItems.length,
  }
}

async function readTransactionHistoryPage(
  env: AppEnv,
  ref: BrokerAccountRef,
  request: BrokerHistoryQuery,
  credential: BrokerCredential | undefined,
): Promise<BrokerAccountHistoryPage> {
  const label = 'Alpaca transaction history'
  const startIso = isoDateStart(request.startDate)
  const skip = request.pageOffset * request.limit
  const targetCount = skip + request.limit + 1
  const singleShot = request.pageOffset === 0
    && !request.underlyingSymbol
    && request.transactionType !== 'Money Movement'

  const matched: BrokerHistoryTransaction[] = []
  const seenIds = new Set<string>()
  const seenTokens = new Set<string>()
  let pageToken: string | undefined

  for (;;) {
    const pageSize = singleShot
      ? Math.min(ALPACA_ACTIVITIES_PAGE_SIZE, request.limit)
      : ALPACA_ACTIVITIES_PAGE_SIZE
    const query = new URLSearchParams({
      after: startIso,
      direction: 'desc',
      page_size: String(pageSize),
    })
    if (request.transactionType === 'Trade') query.set('activity_types', 'FILL,OPTRD')
    if (pageToken) query.set('page_token', pageToken)

    let payload: JsonValue
    try {
      payload = await alpacaRequest(
        env,
        `/v2/account/activities?${query.toString()}`,
        { accountId: ref.accountNumber },
        credential,
      )
    } catch {
      throw new CallerVisibleError('Alpaca transactions are unavailable.')
    }
    const rows = orderArrayRows(payload, label, pageSize)
    if (!rows.length) break

    let addedRaw = 0
    let lastId: string | undefined
    for (const row of rows) {
      const tx = alpacaHistoryTransaction(row)
      lastId = tx.id
      if (seenIds.has(tx.id)) continue
      seenIds.add(tx.id)
      addedRaw += 1
      if (request.transactionType && tx.transactionType !== request.transactionType) continue
      if (request.underlyingSymbol && tx.underlyingSymbol !== request.underlyingSymbol) continue
      matched.push(tx)
      if (!singleShot && matched.length >= targetCount) break
    }
    if (singleShot) return { items: matched, rowCount: matched.length }
    if (matched.length >= targetCount || rows.length < pageSize || addedRaw === 0 || !lastId) break
    if (seenTokens.has(lastId)) break
    seenTokens.add(lastId)
    pageToken = lastId
  }

  const pageItems = matched.slice(skip, skip + request.limit)
  const hasMore = matched.length > skip + request.limit
  return {
    items: pageItems,
    rowCount: hasMore ? request.limit + 1 : pageItems.length,
  }
}

async function readAccountHistory(
  env: AppEnv,
  ref: BrokerAccountRef,
  query: BrokerHistoryQuery,
  credential: BrokerCredential | undefined,
): Promise<BrokerAccountHistoryPage> {
  return query.type === 'transactions'
    ? readTransactionHistoryPage(env, ref, query, credential)
    : readOrderHistoryPage(env, ref, query, credential)
}

async function readOrder(
  env: AppEnv,
  ref: BrokerAccountRef,
  orderId: string,
  credential: BrokerCredential | undefined,
): Promise<BrokerOrderRecord> {
  // `nested=true` is required so Alpaca includes child `legs` on `mleg` orders.
  const payload = await alpacaRequest(
    env,
    `/v2/orders/${encodeURIComponent(orderId)}?nested=true`,
    { accountId: ref.accountNumber },
    credential,
  )
  return alpacaOrderFromPayload(payload)
}

async function readOrderHistory(
  env: AppEnv,
  ref: BrokerAccountRef,
  options: { endDate?: string; startDate: string },
  credential: BrokerCredential | undefined,
): Promise<BrokerOrderHistoryPage> {
  const startIso = isoDateStart(options.startDate)
  const startMs = Date.parse(startIso)
  // Alpaca's `until` is exclusive, so an inclusive `endDate` maps to the next UTC midnight.
  let cursorUntil = options.endDate ? `${nextUtcIsoDate(options.endDate)}T00:00:00Z` : undefined
  let previousUntilMs = cursorUntil ? Date.parse(cursorUntil) : undefined

  const orders: BrokerOrderRecord[] = []
  const seenIds = new Set<string>()
  const seenPages = new Set<string>()

  for (;;) {
    const query = new URLSearchParams({
      after: startIso,
      direction: 'desc',
      limit: String(ALPACA_ORDERS_PAGE_SIZE),
      nested: 'true',
      status: 'all',
    })
    if (cursorUntil) query.set('until', cursorUntil)

    const payload = await alpacaRequest(
      env,
      `/v2/orders?${query.toString()}`,
      { accountId: ref.accountNumber },
      credential,
    )
    const rows = orderArrayRows(payload, 'Alpaca order history', ALPACA_ORDERS_PAGE_SIZE)
    if (!rows.length) return { complete: true, orders }

    const signature = JSON.stringify(rows)
    if (seenPages.has(signature)) return { complete: false, orders }
    seenPages.add(signature)

    let added = 0
    for (const row of rows) {
      const record = alpacaOrderRecord(row)
      if (record.id !== undefined) {
        if (seenIds.has(record.id)) continue
        seenIds.add(record.id)
      }
      orders.push(record)
      added += 1
    }
    if (rows.length < ALPACA_ORDERS_PAGE_SIZE) return { complete: true, orders }
    if (added === 0) return { complete: false, orders }

    const oldestMs = oldestOrderTimestampMs(rows)
    if (oldestMs === undefined) return { complete: false, orders }
    // Overlap the boundary millisecond (`oldestMs + 1`) because `until` is exclusive and
    // `Date.parse` truncates sub-ms precision; `seenIds` deduplicates the overlapping row.
    const nextUntilMs = oldestMs + 1
    if (nextUntilMs <= startMs) return { complete: true, orders }
    if (previousUntilMs !== undefined && nextUntilMs >= previousUntilMs) {
      return { complete: false, orders }
    }
    cursorUntil = new Date(nextUntilMs).toISOString()
    previousUntilMs = nextUntilMs
  }
}

async function cancelOrder(
  env: AppEnv,
  ref: BrokerAccountRef,
  orderId: string,
  credential: BrokerCredential | undefined,
): Promise<void> {
  try {
    await alpacaRequest(
      env,
      `/v2/orders/${encodeURIComponent(orderId)}`,
      { accountId: ref.accountNumber, method: 'DELETE' },
      credential,
    )
  } catch (error) {
    // Definite HTTP 4xx refusal proves Alpaca rejected the cancellation. Anything else (5xx,
    // 408 timeout, network loss, or unreadable response) means the cancellation may have landed.
    if (error instanceof AlpacaApiError) throw error
    throw new BrokerCancellationAmbiguousError()
  }
}

function withMutationLease<T>(
  env: AppEnv,
  ref: BrokerAccountRef,
  operation: (lease: BrokerMutationLease) => Promise<T>,
): Promise<T> {
  return withAlpacaMutationLease(env, ref.accountNumber, operation)
}

function existingReservedDebit(record: BrokerOrderRecord): number {
  if (record.priceEffect !== 'Debit' || record.price === undefined || !record.legs?.length) return 0
  const firstLeg = record.legs[0]
  if (!firstLeg?.quantity || firstLeg.quantity <= 0) return 0
  const isOption = record.legs.some((leg) => leg?.instrumentType === 'Equity Option')
  const multiplier = isOption ? ALPACA_OPTION_MULTIPLIER : 1
  return Math.round(record.price * firstLeg.quantity * multiplier * 100) / 100
}

const alpacaPlacement: BrokerOrderPlacementAdapter = {
  async dryRunOrder(
    env: AppEnv,
    ref: BrokerAccountRef,
    dispatch: BrokerOrderDispatch,
    credential: BrokerCredential | undefined,
  ): Promise<BrokerOrderDryRunResult> {
    // Alpaca has no native dry-run endpoint, so preflight validates full payload translation,
    // live account eligibility, options approval tier, and buying power against live `/v2/account`.
    if (dispatch.replaceOrderId !== undefined) {
      if (!isAlpacaOrderId(dispatch.replaceOrderId)) {
        throw new CallerVisibleError('OrderPlacement:invalid-orderId: invalid_string')
      }
      buildAlpacaReplaceBody(dispatch.payload)
    } else {
      buildAlpacaOrderBody(dispatch.payload)
    }

    const accountPayload = await alpacaRequest(
      env,
      '/v2/account',
      { accountId: ref.accountNumber },
      credential,
    )
    const preflight = alpacaAccountPreflightFromPayload(accountPayload, ref.accountNumber)

    if (!preflight.active || preflight.accountBlocked || preflight.tradingBlocked || preflight.tradeSuspendedByUser) {
      throw new BrokerOrderRejectedError(
        ['Account is not eligible for trading.'],
        'Alpaca',
        undefined,
        'AlpacaOrderRejected',
      )
    }
    if (preflight.balances.netLiquidatingValue <= 0) {
      throw new BrokerOrderRejectedError(
        ['Account net liquidation value is not positive.'],
        'Alpaca',
        undefined,
        'AlpacaOrderRejected',
      )
    }

    const requiredOptionsLevel = requiredOptionsTradingLevel(dispatch.payload)
    if (requiredOptionsLevel !== undefined
      && (preflight.optionsTradingLevel === undefined || preflight.optionsTradingLevel < requiredOptionsLevel)) {
      throw new BrokerOrderRejectedError(
        ['Account options trading level does not allow this order.'],
        'Alpaca',
        undefined,
        'AlpacaOrderRejected',
      )
    }

    const requirement = requiredBuyingPowerForOrder(dispatch.payload)
    let reservedCredit = 0
    if (dispatch.replaceOrderId !== undefined) {
      const existing = await readOrder(env, ref, dispatch.replaceOrderId, credential)
      if (!existing.editable || existing.terminal) {
        throw new BrokerOrderRejectedError(
          ['Order is no longer editable for replacement.'],
          'Alpaca',
          undefined,
          'AlpacaOrderRejected',
        )
      }
      reservedCredit = existingReservedDebit(existing)
    }

    const incrementalDebit = Math.max(0, Math.round((requirement.amount - reservedCredit) * 100) / 100)
    if (requirement.bucket === 'equity' && incrementalDebit > preflight.balances.equityBuyingPower) {
      throw new BrokerOrderRejectedError(
        ['Insufficient equity buying power for this order.'],
        'Alpaca',
        undefined,
        'AlpacaOrderRejected',
      )
    }
    if (requirement.bucket === 'derivative' && incrementalDebit > preflight.balances.derivativeBuyingPower) {
      throw new BrokerOrderRejectedError(
        ['Insufficient options buying power for this order.'],
        'Alpaca',
        undefined,
        'AlpacaOrderRejected',
      )
    }

    const sign = requirement.effect === 'Debit' ? '-' : '+'
    return {
      buyingPowerChange: `${sign}${requirement.amount.toFixed(2)}`,
      buyingPowerEffect: requirement.effect,
      warnings: [],
    }
  },

  async submitOrder(
    env: AppEnv,
    ref: BrokerAccountRef,
    dispatch: BrokerOrderDispatch,
    options: { signal: AbortSignal },
    credential: BrokerCredential | undefined,
  ): Promise<BrokerOrderSubmitResult> {
    if (dispatch.replaceOrderId !== undefined && !isAlpacaOrderId(dispatch.replaceOrderId)) {
      throw new CallerVisibleError('OrderPlacement:invalid-orderId: invalid_string')
    }
    const isReplacement = dispatch.replaceOrderId !== undefined
    const path = isReplacement
      ? `/v2/orders/${encodeURIComponent(dispatch.replaceOrderId!)}`
      : '/v2/orders'
    const body = isReplacement
      ? buildAlpacaReplaceBody(dispatch.payload)
      : buildAlpacaOrderBody(dispatch.payload)

    let placed: JsonValue
    try {
      placed = await alpacaRequest(
        env,
        path,
        {
          accountId: ref.accountNumber,
          body,
          method: isReplacement ? 'PATCH' : 'POST',
          signal: options.signal,
        },
        credential,
      )
    } catch (error) {
      // Definite HTTP 4xx refusal: safe to settle the claimed row as failed.
      if (error instanceof AlpacaApiError) {
        throw new BrokerOrderProviderRefusalError('Alpaca', 'AlpacaApiError', error)
      }
      // 5xx, 408 timeout, network/abort loss, or unreadable 2xx: quarantine the account.
      throw new BrokerageSubmissionUnknownError('Alpaca')
    }

    if (isReplacement) {
      const replaced = validateAlpacaReplacedOrder(placed, dispatch.replaceOrderId!, dispatch.payload)
      return { id: replaced.id, warnings: [] }
    }
    const accepted = validateAlpacaPlacedOrder(placed, dispatch.payload)
    return { id: accepted.id, warnings: accepted.warnings }
  },
}

export const alpacaAdapter: BrokerAdapter = {
  cancelOrder,
  id: ALPACA_BROKER_ID,
  isValidOrderId: isAlpacaOrderId,
  listAccounts,
  loadAccountSnapshot,
  placement: alpacaPlacement,
  readAccountHistory,
  readOrder,
  readOrderHistory,
  resolveAccountRef,
  withMutationLease,
}
