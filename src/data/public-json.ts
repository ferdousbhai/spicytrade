import { type z } from 'zod'

/**
 * One fetch for every public JSON read: same failure, the caller's own schema. It sends no request
 * headers, so a read the document preloaded (`routes/_app.tsx`) reuses that preload instead of
 * fetching again; every public route answers JSON regardless.
 */
export async function loadPublicJson<Schema extends z.ZodType>(path: string, schema: Schema, signal?: AbortSignal): Promise<z.infer<Schema>> {
  const response = await fetch(path, { signal })
  if (!response.ok) throw new Error(`Request failed (${response.status}): ${path}`)
  return schema.parse(await response.json())
}
