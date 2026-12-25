import {
  BROKER_ACCOUNT_HANDLE_REGEX,
  type BrokerAccountRef,
  type BrokerAccountSnapshot,
  type BrokerId,
} from '../domain/broker'
import { PRICING_URL } from '../domain/site'
import { brokerAccountKey } from './broker-account-key'
import { type BrokerCredential } from './broker-credential'
import { brokerAdapterFor, resolveBrokerAccount, type BrokerAdapter } from './brokers'
import { CallerVisibleError } from './caller-visible-error'
import { type AppEnv } from './env'
import {
  credentialBagFrom,
  selectCredential,
  type BrokerCredentialSet,
  type BrokerCredentialSource,
} from './multi-broker-credentials'
import { PRO_MAX_ACCOUNTS } from './stripe-billing'

/** Plan limits enforced on Free-tier member account reads; omitted for Pro and Owner callers. */
export type AccountAccessLimits = {
  maxAccounts: number
  multiBroker: boolean
}

/**
 * One broker account as the rest of the server sees it: the provider-neutral snapshot and the
 * broker that answered. The account number stays behind the adapter: nothing above this line
 * reads it, and a field no reader needs is one more place it could leak from.
 */
type BrokerageContext = BrokerAccountSnapshot & {
  source: BrokerId
}

export function enforceBrokerCountLimit(
  bag: BrokerCredentialSet,
  limits?: AccountAccessLimits,
): void {
  if (limits && !limits.multiBroker && bag.size > 1) {
    throw new CallerVisibleError(
      `Multiple brokerages are attached, which requires SpicyTrade Pro. Upgrade at ${PRICING_URL} (14-day free trial) for multi-broker MCP, multi-account access, and guarded trade execution.`,
    )
  }
}

/**
 * Resolve one target account under optional Free-tier account limits.
 *
 * Pro/Owner callers (or callers without limits) delegate straight to `resolveBrokerAccount`.
 * On Free (`maxAccounts === 1`), a member with multiple open accounts may read only the primary
 * account handle or upgrade to Pro at `/pricing`; omitting `account` when >1 open accounts exist
 * or targeting a 2nd+ account explains the Pro upgrade path.
 */
export async function resolveBrokerAccountForAccess(
  adapter: BrokerAdapter,
  env: AppEnv,
  credential: BrokerCredential,
  accountHandle?: string,
  limits?: AccountAccessLimits,
): Promise<BrokerAccountRef> {
  if (!limits || limits.maxAccounts >= PRO_MAX_ACCOUNTS) {
    return resolveBrokerAccount(adapter, env, credential, accountHandle)
  }
  if (accountHandle !== undefined && !BROKER_ACCOUNT_HANDLE_REGEX.test(accountHandle)) {
    throw new CallerVisibleError('BrokerAccount:invalid-handle')
  }
  const openAccounts = await adapter.listAccounts(env, credential)
  if (openAccounts.length === 0) {
    return resolveBrokerAccount(adapter, env, credential, accountHandle)
  }
  if (accountHandle === undefined) {
    if (openAccounts.length > limits.maxAccounts) {
      throw new CallerVisibleError(
        `Your brokerage has ${openAccounts.length} open accounts. SpicyTrade Free covers ${limits.maxAccounts} account in read-only mode — pass your primary account handle from read_account (include: ["accounts"]), or upgrade to SpicyTrade Pro at ${PRICING_URL} (14-day free trial) for multi-account access and guarded trade execution.`,
      )
    }
    return { accountNumber: openAccounts[0]!.accountNumber, broker: openAccounts[0]!.broker }
  }
  for (let index = 0; index < openAccounts.length; index += 1) {
    const item = openAccounts[index]!
    if (await brokerAccountKey(env, item.broker, item.accountNumber) === accountHandle) {
      if (index >= limits.maxAccounts) {
        throw new CallerVisibleError(
          `SpicyTrade Free supports ${limits.maxAccounts} brokerage account. Upgrade to SpicyTrade Pro at ${PRICING_URL} (14-day free trial) for multi-account and multi-broker access plus guarded trade execution.`,
        )
      }
      return { accountNumber: item.accountNumber, broker: item.broker }
    }
  }
  throw new CallerVisibleError('BrokerAccount:not-found')
}

export async function loadBrokerageContext(
  env: AppEnv,
  credentials: BrokerCredentialSource,
  accountHandle?: string,
  broker?: BrokerId,
  limits?: AccountAccessLimits,
): Promise<BrokerageContext> {
  const bag = credentialBagFrom(credentials)
  enforceBrokerCountLimit(bag, limits)
  const credential = selectCredential(bag, broker)
  const adapter = brokerAdapterFor(credential)
  const ref = await resolveBrokerAccountForAccess(adapter, env, credential, accountHandle, limits)
  const snapshot = await adapter.loadAccountSnapshot(env, ref, credential)
  return { ...snapshot, source: ref.broker }
}
