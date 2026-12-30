/*
 * How licensed market data reads in prose. tastytrade licenses its quotes and volatility to the
 * login that asks, so neither may be published. spicy-workflow refuses a draft that matches, and
 * spicytrade withholds the matching sentences of anything already stored; this file is kept
 * byte-identical in both, like `brief-envelope.ts`. Patterns name phrasings, so they cannot prove
 * a sentence free of a quote.
 */

/** A dollar amount that is not money at scale: $3.3B, $20 million, and $400 per patient are not prices. */
const AMOUNT = String.raw`\$(\d[\d,]*(?:\.\d+)?)(?![\d.,]*\d)(?!\+?\s*(?:[KMBT]\b|[mb]illion|trillion|per\b))`

/** What a company reports per share or per customer, which is written to the cent like a price is. */
const REPORTED_BEFORE = /(?:EPS|earnings|dividend|distribution|ARPPU|ARPU|VWAP|book value|consensus|guid\w+|per share)(?:[^.;]|\.\d){0,30}$/i
const REPORTED_AFTER = /^(?:-\$[\d.]+)?\+?\s*(?:[\w.-]+\s){0,3}(?:EPS|average|dividend|consensus|estimate|loss|versus|vs)\b/i

const MARKET_TERMS = [
  /\bIV\b|\b(?:implied|historical|multi-year) volatility\b|\bHV\d*\b/i,
  /\bbid\b.{0,20}\bask\b|\bopen interest\b|\bOI\b|\boption spreads?\b|\bspreads? (?:run|is) \d/i,
  /\bnet (?:debit|credit)\b|\bspread cap\b|\d% spread\b|\bmark \$/i,
  /\bbreakeven\b.{0,30}\$\d|\$[\d.,]+ (?:spread )?breakeven\b/i,
  /\bpre-?market\b|\bprior close\b|\bsince entry\b|\bfrom (?:\$[\d.,]+ )?entry\b/i,
  /\$\d+\.\d+\/\$\d+/,
]

const TO_THE_CENT = new RegExp(AMOUNT.replace(String.raw`(?:\.\d+)?`, String.raw`\.\d{2}`), 'g')
/** Round amounts are prices only where the words say so, since strikes and offerings are round too. */
const WORDED = [
  new RegExp(String.raw`\b(?:trad(?:es?|ing)|spot is|spot|quot(?:es|ed|ing)|closed|intact)(?: \w+)? (?:at |near |to )?${AMOUNT}`, 'gi'),
  new RegExp(String.raw`\b(?:shares|stock)\b[^.;$]{0,40}\b(?:to|at|near|below|above) ${AMOUNT}`, 'gi'),
  new RegExp(String.raw`\b(?:pullback|retest|rallied)\b[^.;$]{0,40}${AMOUNT}`, 'gi'),
]

/** Every share price a sentence states, as written. */
export function statedPrices(sentence: string): string[] {
  const toTheCent = [...sentence.matchAll(TO_THE_CENT)].filter((match) => (
    !REPORTED_BEFORE.test(sentence.slice(0, match.index)) && !REPORTED_AFTER.test(sentence.slice(match.index + match[0].length))
  ))
  return [...toTheCent, ...WORDED.flatMap((pattern) => [...sentence.matchAll(pattern)])].flatMap((match) => match[1] ?? [])
}

/** Whether a sentence states a share price, a volatility figure, or an option quote. */
export function quotesMarketData(sentence: string): boolean {
  return MARKET_TERMS.some((term) => term.test(sentence)) || statedPrices(sentence).length > 0
}
