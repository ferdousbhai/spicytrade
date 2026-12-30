import { quotesMarketData, statedPrices } from './market-data-prose'

/*
 * Briefs and theses written before December 30, 2026 state prices, volatility, and option quotes
 * the producer read on its own tastytrade login. The producer now refuses such prose; this keeps
 * the stored history, and any later slip, off every public read. The rows are left as published.
 *
 * Whole sentences go rather than the figures in them, because a sentence with its number cut out
 * can read as a claim nobody made.
 */

/** Shown in place of a text that was nothing but licensed figures. */
export const WITHHELD_TEXT = 'Withheld: this text quoted licensed market data.'

/** Sentence ends, leaving the abbreviations the briefs use inside a sentence alone. */
const SENTENCE_BREAK = /(?<!\b(?:Adj|Inc|Corp|Co|vs|approx|est|No|U\.S|Jan|Feb|Mar|Apr|Aug|Sept?|Oct|Nov|Dec)\.)(?<=[.!?]\**)\s+(?=[*"'$(]*[A-Z0-9])/

const HEADING = /^\*\*[^*]+\*\*:?$/

/** `text` without the sentences that quote licensed market data; empty when nothing else is left. */
function withoutLicensedPrices(text: string): string {
  const paragraphs = text.split('\n').map((line) => line.split(SENTENCE_BREAK))
  // A price stated once is often reasoned from later with no word that marks it as a price.
  const prices = new Set(paragraphs.flat().flatMap(statedPrices))
  const quotes = (sentence: string) => quotesMarketData(sentence)
    || [...sentence.matchAll(/\$(\d[\d,]*(?:\.\d+)?)(?!\s*[KMBT]\b)/g)].some((match) => prices.has(match[1]!))
  if (!paragraphs.flat().some(quotes)) return text
  const kept = paragraphs
    .map((sentences) => ({ blank: !sentences.join('').trim(), text: sentences.filter((sentence) => !quotes(sentence)).join(' ') }))
    .filter((paragraph) => paragraph.blank || paragraph.text)
    .map((paragraph) => paragraph.text)
    // A heading whose whole section went has only blank lines before the next heading.
    .filter((line, index, lines) => {
      if (!HEADING.test(line.trim())) return true
      const next = lines.slice(index + 1).find((candidate) => candidate.trim())
      return next !== undefined && !HEADING.test(next.trim())
    })
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** A required text for a public reader, saying so when all of it had to go. */
export function publicText(text: string): string {
  return withoutLicensedPrices(text) || WITHHELD_TEXT
}

/** An optional text for a public reader, null when it was absent or all of it had to go. */
export function optionalPublicText(text: string | null | undefined): string | null {
  return text ? withoutLicensedPrices(text) || null : null
}
