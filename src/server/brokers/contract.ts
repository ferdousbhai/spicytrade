import {
  type BrokerAccountHistoryPage,
  type BrokerAccountListing,
  type BrokerAccountRef,
  type BrokerAccountSnapshot,
  type BrokerId,
  type BrokerOrderHistoryPage,
  type BrokerOrderRecord,
} from '../../domain/broker'
import { type BrokerCredential } from '../broker-credential'
import { BrokerRefusalError, CallerVisibleError } from '../caller-visible-error'
import { type AppEnv } from '../env'
import { type OrderPayload } from '../order-payload'

/**
 * Which of the four account reads a snapshot failed on, and whether it failed reading the
 * page itself or one record inside it. The portfolio guard and the account snapshot tool turn
 * this into caller-visible wording through `describeSnapshotError`, so the distinction has to
 * survive the adapter boundary rather than collapsing into one opaque "the account could not
 * be read".
 */
export type BrokerSnapshotPart = 'balances' | 'complex-orders' | 'orders' | 'positions'
type BrokerSnapshotStage = 'page' | 'record'

/**
 * A broker account snapshot that could not be normalized. `message` is the adapter's own
 * failure name, which is what reaches a caller-visible message, so it must stay specific.
 * A transport failure is deliberately NOT wrapped in this: callers distinguish "the broker
 * would not answer" from "the broker answered something we refuse to believe".
 */
export class BrokerSnapshotError extends Error {
  constructor(
    readonly part: BrokerSnapshotPart,
    readonly stage: BrokerSnapshotStage,
    detail: string,
  ) {
    super(detail)
    this.name = 'BrokerSnapshotError'
  }
}

/**
 * How a caller names a snapshot it refuses to believe, in its own voice (`subject`). These
 * messages reach a member's agent and are how an incomplete account read is told apart from a
 * rejected trade, so each stays as specific as the part and stage allow.
 */
export function describeSnapshotError(error: BrokerSnapshotError, subject: string): string {
  if (error.part === 'positions') {
    return error.stage === 'record'
      ? `${subject} found an unsupported position record.`
      : `${subject} could not verify every open position: ${error.message}.`
  }
  if (error.part === 'balances') return `${subject} could not verify balances: ${error.message}.`
  const label = error.part === 'orders' ? 'every ordinary live order' : 'every complex live order'
  return `${subject} could not verify ${label}: ${error.message}.`
}

/**
 * A cancellation whose outcome the broker did not make knowable. The caller turns this into
 * its own caller-visible warning; what matters here is that an adapter must raise it rather
 * than retrying, because the broker may already have accepted the cancellation.
 */
export class BrokerCancellationAmbiguousError extends CallerVisibleError {
  constructor() {
    super('The broker may have received this cancellation, but the result could not be verified.')
    this.name = 'BrokerCancellationAmbiguousError'
  }
}

/** An unknown broker id. Never defaulted to a broker; account access fails closed. */
export class UnknownBrokerError extends CallerVisibleError {
  constructor(broker: string) {
    // The id is caller-supplied but already parsed against `BrokerIdSchema`, so it is one of
    // this repository's own ids, never a secret; naming it makes a misconfigured agent diagnosable.
    super(`No broker adapter is registered for '${broker}'.`)
    this.name = 'UnknownBrokerError'
  }
}

/** A bounded account-history request, in neutral terms; the adapter owns the query shape. */
export interface BrokerHistoryQuery {
  limit: number
  pageOffset: number
  /** Inclusive ISO date the history starts at. */
  startDate: string
  transactionType?: 'Money Movement' | 'Trade'
  type: 'orders' | 'transactions'
  underlyingSymbol?: string
}

/** Handle for renewing the durable per-account mutation lease before each broker write. */
export interface BrokerMutationLease {
  renew(): Promise<void>
}

/** Provider-neutral order dispatch passed to a broker's dry-run and submit methods. */
export interface BrokerOrderDispatch {
  payload: OrderPayload
  replaceOrderId?: string
}

export interface BrokerOrderDryRunResult {
  buyingPowerChange?: string
  buyingPowerEffect?: string
  warnings: string[]
}

export interface BrokerOrderSubmitResult {
  id: string
  warnings: string[]
}

export class BrokerageSubmissionUnknownError extends CallerVisibleError {
  constructor(brokerLabel = 'The broker') {
    super(`${brokerLabel} may have received this order, but spicytrade could not verify the result. Reconciliation is required before another trade.`)
    this.name = 'BrokerageSubmissionUnknownError'
  }
}

/** Definite broker-side rejection of a dry-run, placement, or replacement. */
export class BrokerOrderRejectedError extends BrokerRefusalError {
  constructor(
    readonly messages: readonly string[],
    readonly brokerLabel = 'The broker',
    addendum?: string,
    readonly errorCode = 'BrokerOrderRejected',
  ) {
    const refused = `${brokerLabel} rejected this order, so it was not placed.`
    super('broker-rejected', addendum ? `${refused} ${addendum}` : refused, { messages })
    this.name = 'BrokerOrderRejectedError'
  }
}

/** Preflight warning returned by a broker dry-run; blocks live submission. */
export class BrokerOrderWarningError extends BrokerRefusalError {
  constructor(warnings: readonly string[], brokerLabel = 'The broker') {
    super('broker-warning', `${brokerLabel} returned a preflight warning, so the order was not submitted.`, { messages: warnings })
    this.name = 'BrokerOrderWarningError'
  }
}

/** Definite HTTP 4xx refusal before the broker accepted an order; safe to settle failed. */
export class BrokerOrderProviderRefusalError extends Error {
  constructor(
    readonly brokerLabel: string,
    readonly errorCode: string,
    readonly causeError: Error,
  ) {
    super(causeError.message)
    this.name = 'BrokerOrderProviderRefusalError'
  }
}

/**
 * Optional order-execution capability for brokers supporting guarded dry-run and live placement.
 * Read-only adapters omit this property and fail closed with a clear broker-named refusal.
 */
export interface BrokerOrderPlacementAdapter {
  /** Run the broker's preflight/dry-run check without placing a live order. */
  dryRunOrder(
    env: AppEnv,
    ref: BrokerAccountRef,
    dispatch: BrokerOrderDispatch,
    credential: BrokerCredential | undefined,
  ): Promise<BrokerOrderDryRunResult>

  /** Submit a fresh or replacement order under `signal`. Throws `BrokerOrderProviderRefusalError` or `BrokerOrderRejectedError` on definite refusal, or `BrokerageSubmissionUnknownError` on ambiguity. */
  submitOrder(
    env: AppEnv,
    ref: BrokerAccountRef,
    dispatch: BrokerOrderDispatch,
    options: { signal: AbortSignal },
    credential: BrokerCredential | undefined,
  ): Promise<BrokerOrderSubmitResult>
}

/**
 * Every account read, lease, cancellation, and optional order placement spicytrade performs
 * against a brokerage.
 *
 * Each method takes the request-scoped credential explicitly. No adapter may hold, cache,
 * or persist one, and an adapter that cannot work without a stored long-lived credential
 * does not belong here at all.
 */
export interface BrokerAdapter {
  readonly id: BrokerId

  /** True when `orderId` matches this broker's strict order-id grammar. */
  isValidOrderId(orderId: string): boolean

  /** Cancel one order. Ambiguity must surface as ambiguity; never retry internally. */
  cancelOrder(
    env: AppEnv,
    ref: BrokerAccountRef,
    orderId: string,
    credential: BrokerCredential | undefined,
  ): Promise<void>

  /** Every active/open account the presented credential grants. */
  listAccounts(
    env: AppEnv,
    credential: BrokerCredential | undefined,
  ): Promise<BrokerAccountListing[]>

  /** Positions, balances, and live orders as one consistent, completeness-checked read. */
  loadAccountSnapshot(
    env: AppEnv,
    ref: BrokerAccountRef,
    credential: BrokerCredential | undefined,
  ): Promise<BrokerAccountSnapshot>

  /** Optional guarded order preview & submission capability. */
  readonly placement?: BrokerOrderPlacementAdapter

  /** One bounded page of order or transaction history for the agent read tool. */
  readAccountHistory(
    env: AppEnv,
    ref: BrokerAccountRef,
    query: BrokerHistoryQuery,
    credential: BrokerCredential | undefined,
  ): Promise<BrokerAccountHistoryPage>

  /** One order, read back for a replacement echo check. */
  readOrder(
    env: AppEnv,
    ref: BrokerAccountRef,
    orderId: string,
    credential: BrokerCredential | undefined,
  ): Promise<BrokerOrderRecord>

  /** Recent order history for reconciling an ambiguous submission. */
  readOrderHistory(
    env: AppEnv,
    ref: BrokerAccountRef,
    options: { endDate?: string; startDate: string },
    credential: BrokerCredential | undefined,
  ): Promise<BrokerOrderHistoryPage>

  /**
   * Resolve the target account. When `accountHandle` is omitted, returns the sole active account
   * and refuses when more than one exists. When `accountHandle` is provided, resolves it by
   * matching `brokerAccountKey` across the credential's open accounts and fails closed if absent.
   */
  resolveAccountRef(
    env: AppEnv,
    credential: BrokerCredential | undefined,
    accountHandle?: string,
  ): Promise<BrokerAccountRef>

  /** Serialize one read-modify-write sequence for `ref` across Worker isolates. */
  withMutationLease<T>(
    env: AppEnv,
    ref: BrokerAccountRef,
    operation: (lease: BrokerMutationLease) => Promise<T>,
  ): Promise<T>
}
