import { z } from 'zod'

import {
  EQUITY_SYMBOL_PATTERN,
  EQUITY_SYMBOL_REGEX,
  equitySymbolFromModelText,
  equitySymbolsFromModelText,
  equitySymbolSql,
  MAX_EQUITY_SYMBOL_LENGTH,
  MODEL_TEXT_EQUITY_SYMBOL_PATTERN,
  parseEquitySymbol,
} from './equity-symbol'

export {
  EQUITY_SYMBOL_PATTERN,
  EQUITY_SYMBOL_REGEX,
  equitySymbolFromModelText,
  equitySymbolsFromModelText,
  equitySymbolSql,
  MAX_EQUITY_SYMBOL_LENGTH,
  MODEL_TEXT_EQUITY_SYMBOL_PATTERN,
  parseEquitySymbol,
}

export const ModelTextEquitySymbolType = z.string().regex(new RegExp(MODEL_TEXT_EQUITY_SYMBOL_PATTERN))

/**
 * The symbol a tool parameter declares: the pattern alone, so the schema an agent is shown is
 * exactly what the call must already be. `EquitySymbolSchema` is the reading one, which trims
 * and upper-cases what it is given before matching.
 */
export const EquitySymbolType = z.string().regex(EQUITY_SYMBOL_REGEX)
export const EquitySymbolSchema = z.string().trim().toUpperCase().regex(EQUITY_SYMBOL_REGEX)

const OptionalBoolean = z.boolean().nullable()

/**
 * The longest provider identifier or one-line label accepted: a country, a listed market, an
 * instrument sub-type, a streamer symbol. Real values are a few dozen characters at most; this only
 * refuses a runaway value. It is also the `length(...) <= 128` CHECK on the instrument catalog's
 * columns (migrations 0008 and 0014), so the two change together or not at all.
 */
export const MAX_PROVIDER_LABEL_LENGTH = 128
/**
 * The longest provider description accepted: a company's or fund's name line, far shorter in
 * practice. It is the `length(description) BETWEEN 1 AND 512` CHECK on the instrument catalog, so the two
 * change together.
 */
export const MAX_PROVIDER_DESCRIPTION_LENGTH = 512
/**
 * The longest provider short description accepted, the broker's abbreviated name line. It is the
 * `length(short_description) BETWEEN 1 AND 256` CHECK on the instrument catalog (migration 0014),
 * so the two change together.
 */
export const MAX_PROVIDER_SHORT_DESCRIPTION_LENGTH = 256

// Provider description fields are untrusted storage input. These generous text widths bound
// D1 rows and UI strings without classifying or shortening any valid symbol or trading field.
export const InstrumentCatalogItemSchema = z.object({
  /**
   * Whether the broker still trades it. False is a delisted or acquired name -- ANSS, ATVI and
   * a hundred others -- which quotes a stale last price forever and can never trade again. The
   * column was always stored and never read, so a dead ticker resolved like any other.
   */
  active: OptionalBoolean,
  borrowRate: z.number().finite().nullable(),
  countryOfIncorporation: z.string().trim().min(1).max(MAX_PROVIDER_LABEL_LENGTH).nullable(),
  description: z.string().trim().min(1).max(MAX_PROVIDER_DESCRIPTION_LENGTH).nullable(),
  isEtf: OptionalBoolean,
  isIndex: OptionalBoolean,
  lendability: z.string().trim().min(1).max(MAX_PROVIDER_LABEL_LENGTH).nullable(),
  listedMarket: z.string().trim().min(1).max(MAX_PROVIDER_LABEL_LENGTH).nullable(),
  resolutionStatus: z.enum(['resolved', 'unresolved']),
  shortDescription: z.string().trim().min(1).max(MAX_PROVIDER_SHORT_DESCRIPTION_LENGTH).nullable(),
  symbol: EquitySymbolSchema,
})

export type InstrumentCatalogItem = z.infer<typeof InstrumentCatalogItemSchema>

/**
 * Tradeable today. A catalog row exists for names the broker has stopped trading, and they are
 * kept rather than deleted -- a held position or an old citation still needs to resolve one --
 * but nothing may offer them as something to look at or act on.
 */
export function isTradeableInstrument(item: Pick<InstrumentCatalogItem, 'active' | 'resolutionStatus'>): boolean {
  return item.resolutionStatus === 'resolved' && item.active !== false
}

/**
 * Text as name search compares it: compatibility-decomposed, combining marks dropped, upper-cased.
 * `Société`, `societe` and a decomposed `Socie\u0301te\u0301` all read `SOCIETE`. SQLite's `upper()`
 * folds ASCII only, so the catalog stores names already folded (`search_name`) and the search
 * folds its query the same way here.
 */
export function searchFold(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toUpperCase()
}
