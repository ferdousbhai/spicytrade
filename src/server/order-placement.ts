import {
  parseOrderPlacement,
  type FreshOrderPlacement,
  type OrderPlacement,
} from './agent-contracts'
import {
  executeOrderPlacement,
  executeOrderPreview,
  type OrderPreviewReceipt,
  type SubmissionReceipt,
} from './brokerage'
import { type BrokerId } from '../domain/broker'
import { type JsonValue } from '../domain/json-payload'
import { type AppEnv } from './env'
import { CallerVisibleError } from './caller-visible-error'
import { PortfolioRiskError } from './portfolio-risk'
import { brokerAdapterFor, resolveBrokerAccount } from './brokers'
import { enforceBrokerCountLimit, resolveBrokerAccountForAccess, type AccountAccessLimits } from './brokerage-context'
import { internalWatchlistWriter } from './internal-watchlist'
import { BrokerCredentialMissingError } from './broker-credential'
import { credentialBagFrom, selectCredential, type BrokerCredentialSource } from './multi-broker-credentials'

async function rememberTradeIntentSymbol(env: AppEnv, action: FreshOrderPlacement): Promise<void> {
  const symbol = action.kind === 'place_equity_order' ? action.symbol : action.underlying
  await internalWatchlistWriter().ensureSymbols(env, [symbol], 'trade-intent')
}

/**
 * Place one order, guards first.
 *
 * There is no draft step any more. The agent runs on the member's own machine and its client
 * prompts before the tool executes, so the second channel a server-held confirmation token used
 * to buy no longer exists to be bought. What decides admissibility is unchanged and still runs
 * here: the contract is resolved from the live chain rather than taken from the model, the
 * portfolio and market guards run against fresh broker state, and the broker's own dry-run must
 * come back clean before anything is submitted.
 *
 * There is deliberately no placement rate limit, and one should not be added. Cadence is not
 * what bounds the damage here: the mutation lease serializes the submit, the limit is the
 * debit, and the broker dry-run is the buying-power check. How many tickets to work at once is
 * agent advice, not a server veto. A rate limit would add a bound with no policy behind it
 * and would refuse a legitimate correction — including a cancel-and-replace — at exactly the
 * moment it is most needed.
 */
export async function placeBrokerageOrder(
  env: AppEnv,
  untrustedAction: JsonValue,
  credentials: BrokerCredentialSource,
  waitUntil: (task: Promise<unknown>) => void,
  limits?: AccountAccessLimits,
): Promise<SubmissionReceipt> {
  const bag = credentialBagFrom(credentials)
  if (bag.size === 0) throw new BrokerCredentialMissingError()
  enforceBrokerCountLimit(bag, limits)
  if (!env.DB) throw new PortfolioRiskError('The brokerage submission store is unavailable.')
  const action: OrderPlacement = parseOrderPlacement(untrustedAction)
  const credential = selectCredential(bag, action.broker)
  const adapter = brokerAdapterFor(credential)
  if (!adapter.placement) {
    throw new PortfolioRiskError(`Order placement is not implemented for ${adapter.id}. Account reads work; placing an order does not.`)
  }
  if (action.kind === 'replace_order' && !adapter.isValidOrderId(action.orderId)) {
    throw new CallerVisibleError('OrderPlacement:invalid-orderId: invalid_string')
  }
  // Account discovery is an account read, so it goes through the adapter like cancellation's.
  const { accountNumber } = await resolveBrokerAccountForAccess(adapter, env, credential, action.account, limits)
  // The quarantine check is the write-ahead claim inside `executeOrderPlacement`, under the
  // mutation lease and atomic in D1; a check out here would race a concurrent placement.
  return executeOrderPlacement(
    env,
    action,
    credential,
    accountNumber,
    // An order the broker accepted is the deterministic point where a discussed trade becomes a
    // trusted ticker, including a price-only replacement. A refused order earns no provenance,
    // and a failed write here is logged by `executeOrderPlacement` rather than refusing the order.
    // Scheduled, never awaited: the receipt must not wait on a watchlist write.
    { run: (intent) => rememberTradeIntentSymbol(env, intent.effectiveAction), waitUntil },
  )
}

/**
 * Preview one order through the exact placement guard chain and broker dry-run without submitting
 * anything or writing a submission row.
 */
export async function previewBrokerageOrder(
  env: AppEnv,
  untrustedAction: JsonValue,
  credentials: BrokerCredentialSource,
  limits?: AccountAccessLimits,
): Promise<OrderPreviewReceipt> {
  const bag = credentialBagFrom(credentials)
  if (bag.size === 0) throw new BrokerCredentialMissingError()
  enforceBrokerCountLimit(bag, limits)
  const action: OrderPlacement = parseOrderPlacement(untrustedAction)
  const credential = selectCredential(bag, action.broker)
  const adapter = brokerAdapterFor(credential)
  if (!adapter.placement) {
    throw new PortfolioRiskError(`Order preview is not implemented for ${adapter.id}. Account reads work; previewing an order does not.`)
  }
  if (action.kind === 'replace_order' && !adapter.isValidOrderId(action.orderId)) {
    throw new CallerVisibleError('OrderPlacement:invalid-orderId: invalid_string')
  }
  const { accountNumber } = await resolveBrokerAccountForAccess(adapter, env, credential, action.account, limits)
  return executeOrderPreview(env, action, credential, accountNumber)
}

/**
 * Cancel one working order.
 *
 * There is deliberately no guard to run here: cancelling only ever reduces exposure, and the
 * thing that must not happen — an automatic retry after an ambiguous DELETE — is the adapter's
 * responsibility and it raises rather than retries. For the same reason no plan limit applies: a
 * member whose Pro lapsed can still cancel an order working in a second account.
 */
export async function cancelBrokerageOrder(
  env: AppEnv,
  orderId: string,
  credentials: BrokerCredentialSource,
  accountHandle?: string,
  broker?: BrokerId,
): Promise<{ cancelled: string; detail: string }> {
  const credential = selectCredential(credentialBagFrom(credentials), broker)
  const adapter = brokerAdapterFor(credential)
  if (!adapter.isValidOrderId(orderId)) {
    throw new CallerVisibleError('OrderCancellation:invalid-orderId')
  }
  const ref = await resolveBrokerAccount(adapter, env, credential, accountHandle)
  await adapter.cancelOrder(env, ref, orderId, credential)
  return { cancelled: orderId, detail: `Order #${orderId} cancelled.` }
}
