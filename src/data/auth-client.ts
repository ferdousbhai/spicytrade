import { jsonObject, jsonText, type JsonValue } from '../domain/json-payload'

type AuthResult = { error: { message?: string } | null }

function isSafeRedirectUrl(value: string): boolean {
  if (value.startsWith('/') && !value.startsWith('//')) return true
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

async function readErrorMessage(response: Response): Promise<string | undefined> {
  try {
    const payload: JsonValue = await response.json()
    const body = jsonObject(payload)
    return jsonText(body?.message) ?? jsonText(body?.error)
  } catch {
    return undefined
  }
}

/**
 * Minimal browser client for the two Better Auth endpoints this UI triggers (social sign-in and
 * sign-out), replacing the full `better-auth/react` + `@better-fetch/fetch` + `nanostores` bundle.
 */
export const authClient = {
  signIn: {
    social: async (body: { callbackURL: string; provider: 'google' }): Promise<AuthResult> => {
      const response = await fetch('/api/auth/sign-in/social', {
        body: JSON.stringify(body),
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      })
      if (!response.ok) return { error: { message: await readErrorMessage(response) } }
      const payload: JsonValue = await response.json()
      const data = jsonObject(payload)
      const url = jsonText(data?.url)
      if (url && data?.redirect !== false && isSafeRedirectUrl(url)) {
        window.location.assign(url)
      }
      return { error: null }
    },
  },
  signOut: async (): Promise<AuthResult> => {
    const response = await fetch('/api/auth/sign-out', {
      body: '{}',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
    if (!response.ok) return { error: { message: await readErrorMessage(response) } }
    return { error: null }
  },
}
