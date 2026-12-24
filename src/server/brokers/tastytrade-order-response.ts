import { TASTYTRADE_ORDER_ID } from '../../domain/broker'
import {
  JsonObjectArraySchema,
  jsonLooseText,
  jsonObjectOrEmpty,
  jsonText,
  type JsonObject,
  type JsonValue,
} from '../../domain/json-payload'
import { CallerVisibleError } from '../caller-visible-error'
import { echoesOrderPayload, type OrderPayload } from '../order-payload'
import {
  BrokerageSubmissionUnknownError,
  BrokerOrderRejectedError,
  BrokerOrderWarningError,
} from './contract'
import { tastytradeOrderRecord } from './tastytrade-payload'

export type OrderResponseReceipt = { id?: string; warnings: string[] }
export type PlacedOrderReceipt = { id: string; warnings: string[] }
export type ReplacementReceipt = { id: string }

/**
 * A broker response this repository refuses to believe. The code is our own vocabulary and
 * carries no response value, so it reaches the caller as it stands.
 */
class TastytradeOrderResponseError extends CallerVisibleError {
  constructor(code: 'echo-mismatch' | 'invalid-message' | 'invalid-messages' | 'missing-order-or-buying-power') {
    super(`TastytradeOrderResponse:${code}`)
    this.name = 'TastytradeOrderResponseError'
  }
}

// Broker messages are untrusted presentation text. Preserve a small diagnostic packet without
// allowing a rejection body to dominate logs, stored errors, or the agent response.
const MAX_BROKER_MESSAGE_LENGTH = 160
const MAX_BROKER_MESSAGES_PER_KIND = 5

function messageRows(value: JsonValue): JsonObject[] {
  if (value === undefined || value === null) return []
  const items = JsonObjectArraySchema.safeParse(value).data
  if (!items) throw new TastytradeOrderResponseError('invalid-messages')
  return items
}

function messageText(row: JsonObject): string {
  const value = jsonText(row.message ?? row.code)
  if (value === undefined) throw new TastytradeOrderResponseError('invalid-message')
  return value.length > MAX_BROKER_MESSAGE_LENGTH
    ? `${value.slice(0, MAX_BROKER_MESSAGE_LENGTH - 1)}…`
    : value
}

function messagePacket(value: JsonValue, kind: string): string[] {
  const messages = messageRows(value)
  const selected = messages.slice(0, MAX_BROKER_MESSAGES_PER_KIND).map(messageText)
  const omitted = messages.length - selected.length
  return omitted ? [...selected, `${omitted} more broker ${kind} omitted`] : selected
}

/**
 * The dry-run check. A dry-run whose exact echo says Rejected is a refusal even with no errors
 * array: counting it clean would claim the submission and send the real order. Nothing is
 * claimed yet at this point, so there is nothing to settle.
 */
export function validateOrderResponse(payload: JsonValue, intended: OrderPayload): OrderResponseReceipt {
  const { id, rejected, warnings } = readOrderResponse(payload, intended)
  if (rejected) throw new BrokerOrderRejectedError([], 'Tastytrade', undefined, 'TastytradeOrderRejected')
  return { id, warnings }
}

/** The receipt plus whether the echoed order itself says the broker rejected it. */
function readOrderResponse(payload: JsonValue, intended: OrderPayload): OrderResponseReceipt & { rejected: boolean } {
  const body = jsonObjectOrEmpty(payload)
  const data = jsonObjectOrEmpty(body.data ?? body)
  const errors = messagePacket(data.errors ?? body.errors, 'errors')
  if (errors.length) {
    throw new BrokerOrderRejectedError(errors, 'Tastytrade', undefined, 'TastytradeOrderRejected')
  }
  const warnings = messagePacket(data.warnings ?? body.warnings, 'warnings')
  const order = jsonObjectOrEmpty(data.order ?? body.order)
  const buyingPower = jsonObjectOrEmpty(data['buying-power-effect'] ?? body['buying-power-effect'])
  if (!Object.keys(order).length || !Object.keys(buyingPower).length) {
    throw new TastytradeOrderResponseError('missing-order-or-buying-power')
  }
  // Only the presence of a buying-power effect is required: it is a different fact from the
  // order's price effect. A Buy to Close debit on a short frees margin, so its buying-power
  // effect is a Credit, and requiring the two to agree refused exactly the risk-reducing orders.
  const record = tastytradeOrderRecord(order)
  if (!echoesOrderPayload(record, intended)) {
    throw new TastytradeOrderResponseError('echo-mismatch')
  }
  const id = order.id === undefined || order.id === null ? undefined : String(order.id)
  return { id: id && TASTYTRADE_ORDER_ID.test(id) ? id : undefined, rejected: record.rejected, warnings }
}

export function rejectDryRunWarnings(warnings: readonly string[], brokerLabel = 'Tastytrade'): void {
  if (warnings.length) throw new BrokerOrderWarningError(warnings, brokerLabel)
}

export function validateReplacementReceipt(
  payload: JsonValue,
  replacedOrderId: string,
  intended: OrderPayload,
): ReplacementReceipt {
  let receipt: ReplacementReceipt & { rejected: boolean }
  try {
    const body = jsonObjectOrEmpty(payload)
    const order = jsonObjectOrEmpty(body.data ?? body)
    const id = String(order.id ?? '')
    const record = tastytradeOrderRecord(order)
    const exact = TASTYTRADE_ORDER_ID.test(id)
      && record.replacesOrderId === replacedOrderId
      && echoesOrderPayload(record, intended)
    if (!exact) throw new Error('TastytradeReplacementResponse:echo-mismatch')
    receipt = { id, rejected: record.rejected }
  } catch {
    throw new BrokerageSubmissionUnknownError('Tastytrade')
  }
  // A 2xx whose exact echo says Rejected is a verified refusal, exactly as reconciliation reads
  // the same record in order history; reporting it replaced would be a false success.
  if (receipt.rejected) throw new BrokerOrderRejectedError([], 'Tastytrade', undefined, 'TastytradeOrderRejected')
  return { id: receipt.id }
}

/** Once placement returned 2xx, anything short of a verified rejection or exact receipt is ambiguous. */
export function validatePlacedOrderResponse(payload: JsonValue, intended: OrderPayload): PlacedOrderReceipt {
  let receipt: OrderResponseReceipt & { rejected: boolean }
  try {
    receipt = readOrderResponse(payload, intended)
  } catch (error) {
    if (error instanceof BrokerOrderRejectedError) throw error
    throw new BrokerageSubmissionUnknownError('Tastytrade')
  }
  // The echoed order is ours, and it says the broker rejected it: a verified refusal, settled
  // failed by the caller, never an accepted order.
  if (receipt.rejected) throw new BrokerOrderRejectedError([], 'Tastytrade', undefined, 'TastytradeOrderRejected')
  // A 2xx placement without a usable broker order id is ambiguous, never a success.
  if (!receipt.id) throw new BrokerageSubmissionUnknownError('Tastytrade')
  return { id: receipt.id, warnings: receipt.warnings }
}

export type BuyingPowerSummary = {
  buyingPowerChange?: string
  buyingPowerEffect?: string
}

export function readBuyingPowerSummary(payload: JsonValue): BuyingPowerSummary {
  const body = jsonObjectOrEmpty(payload)
  const data = jsonObjectOrEmpty(body.data ?? body)
  const effect = jsonObjectOrEmpty(data['buying-power-effect'] ?? body['buying-power-effect'])
  const buyingPowerChange = jsonLooseText(effect['change-in-buying-power'])
  const buyingPowerEffect = jsonText(effect['change-in-buying-power-effect'])
  const summary: BuyingPowerSummary = {}
  if (buyingPowerChange) summary.buyingPowerChange = buyingPowerChange
  if (buyingPowerEffect) summary.buyingPowerEffect = buyingPowerEffect
  return summary
}
