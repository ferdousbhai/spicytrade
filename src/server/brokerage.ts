import { type AppEnv } from './env'
import { errorName, toError } from '../domain/failure'
import { type OrderPlacement } from './agent-contracts'
import { claimSubmission, settleSubmission, SUBMISSION_TRANSPORT_BUDGET_MS } from './brokerage-reconciliation'
import { resolveOrderIntent, type ResolvedOrderIntent } from './order-intent'
import {
  brokerAdapterFor,
  BrokerageSubmissionUnknownError,
  BrokerOrderProviderRefusalError,
  BrokerOrderRejectedError,
} from './brokers'
import {
  rejectDryRunWarnings,
  validateOrderResponse,
  validatePlacedOrderResponse,
  validateReplacementReceipt,
} from './brokers/tastytrade-order-response'
import { tradeGuards } from './trade-guards'
import { CallerVisibleError } from './caller-visible-error'
import { BrokerCredentialMissingError, type BrokerCredential } from './broker-credential'
import { PortfolioRiskError } from './portfolio-risk'

export {
  BrokerageSubmissionUnknownError,
  rejectDryRunWarnings,
  validateOrderResponse,
  validatePlacedOrderResponse,
  validateReplacementReceipt,
}

/**
 * Said beside any verified result whose settlement could not be written. The claimed row then
 * stays `unresolved`, which quarantines the account, so the caller must hear why the next
 * placement will be refused and what clears it.
 */
const UNRECORDED_RESULT = 'spicytrade could not record this result, so this account stays quarantined until reconcile_brokerage_action confirms it.'

/**
 * `detail` is this repository's wording. Warnings the broker attached to an accepted order are
 * its own text, so they travel beside it in a field named as untrusted rather than inside it.
 */
export type SubmissionReceipt = { detail: string; orderId: string; untrustedBrokerWarnings?: string[] }

export type OrderPreviewReceipt = {
  admissible: true
  buyingPowerChange?: string
  buyingPowerEffect?: string
  detail: string
  dryRun: true
  legs: Array<{ action: string; instrumentType: 'Equity' | 'Equity Option'; quantity: number; symbol: string }>
  limitPrice: number
  orderSubmitted: false
  priceEffect: 'Credit' | 'Debit'
}

/**
 * Run the exact placement guard chain and broker dry-run without claiming a submission, taking a
 * mutation lease, or sending any live order. Any guard or broker dry-run refusal throws the same
 * error `executeOrderPlacement` would throw, so a clean preview means the ticket clears today's
 * checks.
 */
export async function executeOrderPreview(
  env: AppEnv,
  action: OrderPlacement,
  credential: BrokerCredential | undefined,
  accountNumber: string,
): Promise<OrderPreviewReceipt> {
  if (!credential) throw new BrokerCredentialMissingError()
  const adapter = brokerAdapterFor(credential)
  const placement = adapter.placement
  if (!placement) {
    throw new PortfolioRiskError(`Order preview is not implemented for ${adapter.id}. Account reads work; previewing an order does not.`)
  }
  const ref = { accountNumber, broker: adapter.id }
  const intent = await resolveOrderIntent(env, action, accountNumber, credential)
  await tradeGuards().assertPortfolioActionAllowed(env, intent.effectiveAction, credential, {
    accountNumber,
    optionContracts: intent.optionContracts,
  })
  await tradeGuards().assertOrderMarketSafe(env, intent.effectiveAction, intent.optionContracts, credential)
  const dryRun = await placement.dryRunOrder(
    env,
    ref,
    { payload: intent.payload, replaceOrderId: intent.replaceOrderId },
    credential,
  )
  rejectDryRunWarnings(dryRun.warnings, adapter.id === 'tastytrade' ? 'Tastytrade' : adapter.id)
  const receipt: OrderPreviewReceipt = {
    admissible: true,
    detail: 'Dry-run passed; no order was submitted.',
    dryRun: true,
    legs: intent.payload.legs.map((leg) => ({
      action: leg.action,
      instrumentType: leg['instrument-type'],
      quantity: leg.quantity,
      symbol: leg.symbol,
    })),
    limitPrice: Number(intent.payload.price),
    orderSubmitted: false,
    priceEffect: intent.payload['price-effect'],
  }
  if (dryRun.buyingPowerChange) receipt.buyingPowerChange = dryRun.buyingPowerChange
  if (dryRun.buyingPowerEffect) receipt.buyingPowerEffect = dryRun.buyingPowerEffect
  return receipt
}

/** Bookkeeping for an accepted order, and the platform hook that keeps it alive past the reply. */
type AcceptedOrderFollowUp = {
  run: (intent: ResolvedOrderIntent) => Promise<void>
  waitUntil: (task: Promise<unknown>) => void
}

/**
 * Resolve, guard, dry-run, and submit one order under the account's mutation lease.
 *
 * The account number and the intent are resolved once, by the caller and inside the lease
 * respectively. `onAccepted` starts only once the broker has accepted the order, after the lease
 * is released, and it can never change the outcome: it is scheduled with `waitUntil` rather than
 * awaited, and a failure there is logged under a fixed event name. Running it any earlier let a
 * refused order earn the provenance it records, let a store hiccup refuse an order (a
 * risk-reducing close included), and held the lease across writes that have nothing to do
 * with the submission. Awaiting it let its latency push the reply past the member's `spicytrade mcp`
 * budget after the broker had accepted, losing the receipt and inviting a duplicate retry.
 */
export async function executeOrderPlacement(
  env: AppEnv,
  action: OrderPlacement,
  credential: BrokerCredential | undefined,
  accountNumber: string,
  onAccepted?: AcceptedOrderFollowUp,
): Promise<SubmissionReceipt> {
  if (!credential) throw new BrokerCredentialMissingError()
  const adapter = brokerAdapterFor(credential)
  const placement = adapter.placement
  if (!placement) {
    throw new PortfolioRiskError(`Order placement is not implemented for ${adapter.id}. Account reads work; placing an order does not.`)
  }
  const ref = { accountNumber, broker: adapter.id }
  const { intent, receipt } = await adapter.withMutationLease(env, ref, async (lease) => {
    const intent = await resolveOrderIntent(env, action, accountNumber, credential)
    await tradeGuards().assertPortfolioActionAllowed(env, intent.effectiveAction, credential, {
      accountNumber,
      optionContracts: intent.optionContracts,
    })
    await tradeGuards().assertOrderMarketSafe(env, intent.effectiveAction, intent.optionContracts, credential)
    await lease.renew()
    const dryRun = await placement.dryRunOrder(
      env,
      ref,
      { payload: intent.payload, replaceOrderId: intent.replaceOrderId },
      credential,
    )
    rejectDryRunWarnings(dryRun.warnings, adapter.id === 'tastytrade' ? 'Tastytrade' : adapter.id)
    // Everything that can fail without sending anything happens before the claim and the try
    // below: a lost lease here is a plain failure, never an ambiguous submission.
    await lease.renew()
    // Armed before the claim records `submitted_at`, so the broker can only have received this
    // request within the budget after that instant -- the upper edge reconciliation matches by.
    // A deadline that fires while the request waits on the account's gate aborts it unsent,
    // which is still treated as ambiguous below and so still quarantines.
    const submissionDeadline = AbortSignal.timeout(SUBMISSION_TRANSPORT_BUDGET_MS)
    const submissionId = await claimSubmission(env, {
      accountNumber,
      broker: adapter.id,
      resolvedPayload: intent.payload,
      storedAction: intent.storedAction,
    })
    let submitted
    try {
      submitted = await placement.submitOrder(
        env,
        ref,
        { payload: intent.payload, replaceOrderId: intent.replaceOrderId },
        { signal: submissionDeadline },
        credential,
      )
    } catch (error) {
      if (error instanceof BrokerOrderProviderRefusalError) {
        const settled = await settleSubmission(env, submissionId, { errorCode: error.errorCode, status: 'failed' })
        if (!settled) {
          throw new CallerVisibleError(`${error.brokerLabel} refused this order (${error.errorCode}), so it was not placed. ${UNRECORDED_RESULT}`)
        }
        throw error.causeError
      }
      if (error instanceof BrokerOrderRejectedError) {
        const settled = await settleSubmission(env, submissionId, { errorCode: error.errorCode, status: 'failed' })
        if (!settled) throw new BrokerOrderRejectedError(error.messages, error.brokerLabel, UNRECORDED_RESULT, error.errorCode)
        throw error
      }
      throw error
    }
    const receipt: SubmissionReceipt = intent.replaceOrderId
      ? { detail: `Order #${intent.replaceOrderId} replaced by order #${submitted.id}.`, orderId: submitted.id }
      : submitted.warnings.length
        ? {
          detail: `Order #${submitted.id} accepted by ${adapter.id} with broker warnings.`,
          orderId: submitted.id,
          untrustedBrokerWarnings: submitted.warnings,
        }
        : { detail: `Order #${submitted.id} accepted by ${adapter.id}.`, orderId: submitted.id }
    const settled = await settleSubmission(env, submissionId, { providerOrderId: receipt.orderId, status: 'executed' })
    // The order is placed and the caller must be told so. An unrecorded settlement only keeps
    // the account quarantined until reconciliation finds this order in broker history.
    const detail = settled
      ? receipt.detail
      : `${receipt.detail} ${UNRECORDED_RESULT}`
    return { intent, receipt: { ...receipt, detail } }
  })
  if (onAccepted) {
    const followUp = async () => {
      try {
        await onAccepted.run(intent)
      } catch (error) {
        // The order is already at the broker; bookkeeping after it must not read as a refusal.
        console.error('TradeIntentRememberFailed', errorName(toError(error)))
      }
    }
    onAccepted.waitUntil(followUp())
  }
  return receipt
}
