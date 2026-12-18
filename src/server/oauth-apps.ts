import { z } from 'zod'

import { readConsentDestination } from '../domain/consent-destination'
import { type OAuthApp } from '../domain/oauth-apps'

const RedirectUrisSchema = z.array(z.string())

function describeRedirectDestination(rawRedirectUris: string | null): string | undefined {
  if (!rawRedirectUris) return undefined
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawRedirectUris)
  } catch {
    return undefined
  }
  const uris = RedirectUrisSchema.safeParse(parsedJson)
  if (!uris.success) return undefined
  for (const uri of uris.data) {
    const destination = readConsentDestination(`?redirect_uri=${encodeURIComponent(uri)}`)
    if (!destination) continue
    switch (destination.kind) {
      case 'this-computer':
        return 'this computer'
      case 'app':
        return `${destination.scheme}: app`
      case 'website':
        return destination.host
    }
  }
  return undefined
}

type OAuthConsentRow = {
  client_id: string
  client_name: string | null
  redirect_uris: string | null
  updated_at: string
}

/**
 * Lists every OAuth 2.1 app this member currently consents to.
 *
 * Only non-secret display fields (`clientId`, `name`, `destination`, `connectedAt`) are selected;
 * client secrets and token rows are never read here.
 */
export async function listOAuthApps(database: D1Database, userId: string): Promise<OAuthApp[]> {
  const result = await database.prepare(
    `SELECT c."clientId" AS client_id,
            c."updatedAt" AS updated_at,
            cl."name" AS client_name,
            cl."redirectUris" AS redirect_uris
       FROM "oauthConsent" c
       LEFT JOIN "oauthClient" cl ON cl."clientId" = c."clientId"
      WHERE c."userId" = ?
      ORDER BY c."updatedAt" DESC, c."clientId" ASC`,
  ).bind(userId).all<OAuthConsentRow>()

  const seen = new Set<string>()
  const apps: OAuthApp[] = []
  for (const row of result.results) {
    if (seen.has(row.client_id)) continue
    seen.add(row.client_id)
    const destination = describeRedirectDestination(row.redirect_uris)
    const trimmedName = row.client_name?.trim()
    const app: OAuthApp = {
      clientId: row.client_id,
      connectedAt: row.updated_at,
      name: trimmedName || destination || 'Connected app',
    }
    if (destination) app.destination = destination
    apps.push(app)
  }
  return apps
}

/**
 * Revokes one OAuth 2.1 app for `userId`: drops its consent, refresh tokens, and opaque access
 * tokens in one batch. Because `handleMcpRequest` verifies active consent for every JWT carrying
 * `azp`, dropping the consent row invalidates already-issued JWT access tokens immediately too.
 *
 * Scoped by `userId`: knowing another member's `clientId` never touches their grant.
 */
export async function revokeOAuthApp(
  database: D1Database,
  userId: string,
  clientId: string,
): Promise<boolean> {
  const results = await database.batch([
    database.prepare('DELETE FROM "oauthConsent" WHERE "userId" = ? AND "clientId" = ?').bind(userId, clientId),
    database.prepare('DELETE FROM "oauthRefreshToken" WHERE "userId" = ? AND "clientId" = ?').bind(userId, clientId),
    database.prepare('DELETE FROM "oauthAccessToken" WHERE "userId" = ? AND "clientId" = ?').bind(userId, clientId),
  ])
  return results.some((result) => (result.meta.changes ?? 0) > 0)
}
