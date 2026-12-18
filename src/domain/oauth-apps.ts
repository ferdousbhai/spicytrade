import { z } from 'zod'

/**
 * Connected OAuth 2.1 apps a member approved through `/authorize/consent`.
 *
 * A client id is opaque and self-registered; `name` is what the client announced at registration
 * and `destination` is where its registered redirect sends codes, derived from `redirectUris`.
 * No client secret, token, or digest ever crosses this schema.
 */
const OAuthAppSchema = z.strictObject({
  clientId: z.string().min(1),
  connectedAt: z.string(),
  destination: z.string().optional(),
  name: z.string().min(1),
})

export const OAuthAppListResponseSchema = z.strictObject({
  apps: z.array(OAuthAppSchema),
})

export const OAuthAppRevokeRequestSchema = z.strictObject({
  clientId: z.string().trim().min(1).max(256),
})

export type OAuthApp = z.infer<typeof OAuthAppSchema>
