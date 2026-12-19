import { createServerFn } from '@tanstack/react-start'

import { isValidIsoDate } from '../domain/calendar-date'
import { parseEquitySymbol } from '../domain/equity-symbol'
import { errorName, toError } from '../domain/failure'
import { thesisSlugFromPageAddress } from '../domain/thesis'
import { appEnv } from './worker-env'

const publicPages = () => import('./public-pages')

function requireSymbolInput(data: string): string {
  if (Object.prototype.toString.call(data) !== '[object String]') throw new Error('Invalid symbol')
  const symbol = parseEquitySymbol(data)
  if (!symbol) throw new Error('Invalid symbol')
  return symbol
}

function requireIsoDateInput(data: string): string {
  if (Object.prototype.toString.call(data) !== '[object String]' || !isValidIsoDate(data)) {
    throw new Error('Use a real YYYY-MM-DD date')
  }
  return data
}

function requireThesisSlugInput(data: string): string {
  if (Object.prototype.toString.call(data) !== '[object String]') throw new Error('Invalid thesis slug')
  const slug = thesisSlugFromPageAddress(data)
  if (!slug) throw new Error('Invalid thesis slug')
  return slug
}

/*
 * The server functions the public pages' loaders call. A loader runs on the server for a
 * document request and in the browser on a client navigation, so its store read has to be a
 * server function; in the browser each of these is an anonymous GET to this Worker.
 *
 * That makes every one a public endpoint of its own. The input is re-validated here against the
 * repository's symbol and date rules whatever the loader already checked, the bindings are read
 * inside the handler, and a failed read is logged by error name and rethrown as one fixed
 * message, so no stored payload or parse detail travels to the caller in an error body.
 */

async function publicPageRead<T>(event: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    console.error(event, errorName(toError(error)))
    throw new Error('Public page is temporarily unavailable')
  }
}

export const loadSymbolPage = createServerFn({ method: 'GET' })
  .validator(requireSymbolInput)
  .handler(({ data }) => publicPageRead('SymbolPageUnavailable', async () => (await publicPages()).readSymbolPage(appEnv, data)))

export const loadBriefPage = createServerFn({ method: 'GET' })
  .validator(requireIsoDateInput)
  .handler(({ data }) => publicPageRead('BriefPageUnavailable', async () => (await publicPages()).readBriefPage(appEnv, data)))

export const loadBriefArchive = createServerFn({ method: 'GET' })
  .handler(() => publicPageRead('BriefArchiveUnavailable', async () => (await publicPages()).readBriefArchive(appEnv)))

export const loadThesisPage = createServerFn({ method: 'GET' })
  .validator(requireThesisSlugInput)
  .handler(({ data }) => publicPageRead('ThesisPageUnavailable', async () => (await publicPages()).readThesisPage(appEnv, data)))
