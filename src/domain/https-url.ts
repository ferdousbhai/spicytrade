import { z } from 'zod'

import { isCitablePageAddress, isCitablePageUrl, sourceHost } from './citable-url'

export { isCitablePageAddress, isCitablePageUrl, sourceHost }

/**
 * The https rule stored catalyst rows were written under, kept for reading them. What a producer
 * may cite from here on is `CitedSourceUrlSchema`.
 */
export const HttpsSourceUrlSchema = z.string().url()
  .refine((url) => new URL(url).protocol === 'https:', 'Use an HTTPS source URL')

/**
 * The envelope a cited source arrives in, wherever it is cited: a page address and the page's
 * own title. Every surface that admits a citation (a recorded catalyst, an evidence card, a
 * brief's reading list) holds it to these, so a page one may cite is a page the others may
 * cite. The address bound is a rendering and storage envelope, not a URL-spec limit; the title
 * is held to one line at the card's measure.
 */
export const MAX_CITED_SOURCE_URL_LENGTH = 2_000
export const MAX_CITED_SOURCE_TITLE_LENGTH = 180

/** A cited page address as every surface admits it: citable, and inside the envelope. */
export const CitedSourceUrlSchema = HttpsSourceUrlSchema.pipe(z.string().max(MAX_CITED_SOURCE_URL_LENGTH))
  .refine(isCitablePageAddress, 'Cite a page by host name over default-port https, without credentials')
