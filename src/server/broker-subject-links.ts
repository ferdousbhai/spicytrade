import { z } from 'zod'

import { type BrokerId } from '../domain/broker'
import { errorName, toError } from '../domain/failure'
import { type AppEnv } from './env'
import { readBoundSecret } from './secrets'
import {
  FREE_MAX_ACCOUNTS,
  readMemberEntitlement,
  type MemberEntitlement,
} from './stripe-billing'

/*
 * Links an opaque, keyed HMAC-SHA256 digest of a brokerage OAuth subject (`sub`) to a spicytrade
 * member row so stateless direct-broker connectors (`/mcp/tastytrade`) can check Pro/Owner
 * standing without ever storing broker tokens, raw subjects, or account numbers in D1.
 */

const MIN_HMAC_SECRET_LENGTH = 32
const SUBJECT_HASH_DOMAIN = 'spicytrade:broker-subject:v1'

const JwtSubjectSchema = z.looseObject({
  sub: z.string().trim().min(1),
})

export const FREE_BROKER_ENTITLEMENT: MemberEntitlement = {
  canTrade: false,
  maxAccounts: FREE_MAX_ACCOUNTS,
  multiBroker: false,
  status: 'none',
  tier: 'free',
  trialEligible: true,
}

function toHex(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
}

function decodeBase64UrlString(segment: string): string | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return undefined
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (segment.length % 4)) % 4)
  try {
    return atob(padded)
  } catch {
    return undefined
  }
}

/**
 * Extracts `sub` from a broker JWT just received directly over TLS from the broker's token
 * endpoint. Never used to authenticate an inbound request (inbound requests always verify the
 * JWT cryptographically against the broker's JWKS first).
 */
export function extractJwtSubjectUnverified(jwt: string): string | undefined {
  const parts = jwt.split('.')
  if (parts.length !== 3) return undefined
  const decoded = decodeBase64UrlString(parts[1] ?? '')
  if (!decoded) return undefined
  try {
    const parsed: unknown = JSON.parse(decoded)
    return JwtSubjectSchema.safeParse(parsed).data?.sub
  } catch {
    return undefined
  }
}

/** Computes a keyed HMAC-SHA256 digest of `(broker, subject)` using `BETTER_AUTH_SECRET`. */
export async function brokerSubjectHash(
  env: AppEnv,
  broker: BrokerId,
  subject: string,
): Promise<string | undefined> {
  const trimmed = subject.trim()
  if (!trimmed) return undefined
  let secret: string
  try {
    secret = readBoundSecret(env.BETTER_AUTH_SECRET, 'BETTER_AUTH_SECRET')
  } catch {
    return undefined
  }
  if (secret.length < MIN_HMAC_SECRET_LENGTH) return undefined
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { hash: 'SHA-256', name: 'HMAC' },
    false,
    ['sign'],
  )
  const mac = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`${SUBJECT_HASH_DOMAIN}:${broker}:${trimmed}`),
  )
  return toHex(new Uint8Array(mac))
}

/** Best-effort upsert binding `(broker, HMAC(subject))` to `userId`. Never throws on store faults. */
export async function linkBrokerSubject(
  env: AppEnv,
  broker: BrokerId,
  subject: string,
  userId: string,
  now = new Date(),
): Promise<boolean> {
  if (!env.DB) return false
  const subjectHash = await brokerSubjectHash(env, broker, subject)
  if (!subjectHash) return false
  try {
    await env.DB.prepare(
      `INSERT INTO broker_subject_links (broker, subject_hash, user_id, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (broker, subject_hash) DO UPDATE SET
         user_id = excluded.user_id,
         updated_at = excluded.updated_at`,
    ).bind(broker, subjectHash, userId, now.toISOString()).run()
    return true
  } catch (error) {
    console.error('BrokerSubjectLinkFailed', errorName(toError(error)))
    return false
  }
}

/**
 * Resolves the spicytrade entitlement attached to a verified brokerage OAuth subject. Unlinked
 * subjects and store faults fail closed to Free (`1` account, read-only).
 */
export async function readBrokerSubjectEntitlement(
  env: AppEnv,
  broker: BrokerId,
  subject: string,
): Promise<MemberEntitlement> {
  if (!env.DB) return FREE_BROKER_ENTITLEMENT
  const subjectHash = await brokerSubjectHash(env, broker, subject)
  if (!subjectHash) return FREE_BROKER_ENTITLEMENT
  try {
    const row = await env.DB.prepare(
      `SELECT u.id AS user_id, u.email AS email
         FROM broker_subject_links l
         INNER JOIN "user" u ON u.id = l.user_id
        WHERE l.broker = ? AND l.subject_hash = ?
        LIMIT 1`,
    ).bind(broker, subjectHash).first<{ email: string; user_id: string }>()
    if (!row) return FREE_BROKER_ENTITLEMENT
    return await readMemberEntitlement(env, { email: row.email, userId: row.user_id })
  } catch (error) {
    console.error('BrokerSubjectEntitlementFailed', errorName(toError(error)))
    return FREE_BROKER_ENTITLEMENT
  }
}
