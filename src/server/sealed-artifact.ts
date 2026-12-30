import { z } from 'zod'

/*
 * State the browser or an MCP client carries for this Worker, sealed so that only the Worker can
 * read or alter it. Each purpose derives its own key, so an artifact minted for one can never be
 * opened as another.
 */

export const HKDF_SALT = 'spicytrade:tastytrade-oauth:v1'
const AES_GCM_IV_BYTES = 12
const SHORT_DIGEST_BYTES = 16

type ArtifactPurpose =
  | 'client' | 'cookie' | 'tx' | 'state' | 'code' | 'refresh'
  | 'web-state' | 'web-refresh' | 'web-access'

export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return undefined
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4)
  try {
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch {
    return undefined
  }
}

export async function shortDigest(value: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return encodeBase64Url(new Uint8Array(hash, 0, SHORT_DIGEST_BYTES))
}

async function deriveAesKey(masterSecret: string, purpose: ArtifactPurpose): Promise<CryptoKey> {
  const encoder = new TextEncoder()
  const baseKey = await crypto.subtle.importKey('raw', encoder.encode(masterSecret), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    {
      hash: 'SHA-256',
      info: encoder.encode(purpose),
      name: 'HKDF',
      salt: encoder.encode(HKDF_SALT),
    },
    baseKey,
    { length: 256, name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  )
}

export async function sealArtifact(
  masterSecret: string,
  purpose: ArtifactPurpose,
  prefix: string,
  payload: Record<string, string | number | string[] | undefined>,
): Promise<string> {
  const encoder = new TextEncoder()
  const key = await deriveAesKey(masterSecret, purpose)
  const iv = crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES))
  const encrypted = await crypto.subtle.encrypt(
    { additionalData: encoder.encode(purpose), iv, name: 'AES-GCM' },
    key,
    encoder.encode(JSON.stringify(payload)),
  )
  const packed = new Uint8Array(iv.length + encrypted.byteLength)
  packed.set(iv, 0)
  packed.set(new Uint8Array(encrypted), iv.length)
  return `${prefix}${encodeBase64Url(packed)}`
}

export async function openArtifact<T>(
  masterSecret: string,
  purpose: ArtifactPurpose,
  prefix: string,
  token: string,
  schema: z.ZodType<T>,
): Promise<T | undefined> {
  if (!token.startsWith(prefix)) return undefined
  const packed = decodeBase64Url(token.slice(prefix.length))
  if (!packed || packed.length <= AES_GCM_IV_BYTES + 16) return undefined
  const iv = packed.subarray(0, AES_GCM_IV_BYTES)
  const ciphertext = packed.subarray(AES_GCM_IV_BYTES)
  const encoder = new TextEncoder()
  try {
    const key = await deriveAesKey(masterSecret, purpose)
    const decrypted = await crypto.subtle.decrypt(
      { additionalData: encoder.encode(purpose), iv, name: 'AES-GCM' },
      key,
      ciphertext,
    )
    const parsedJson: unknown = JSON.parse(new TextDecoder().decode(decrypted))
    return schema.safeParse(parsedJson).data
  } catch {
    return undefined
  }
}

export function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get('cookie')
  if (!header) return undefined
  for (const part of header.split(';')) {
    const trimmed = part.trim()
    const eq = trimmed.indexOf('=')
    if (eq < 0) continue
    if (trimmed.slice(0, eq) === name) return trimmed.slice(eq + 1)
  }
  return undefined
}
