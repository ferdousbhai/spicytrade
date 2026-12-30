import type { DailyBrief } from '../domain/brief'
import { BRIEF_DIRECTION_LABELS } from '../domain/brief'
import { issuerName } from '../domain/issuer-name'
import type { PublicTicker } from '../domain/market'
import { BRIEF_ARCHIVE_PATH, briefPagePath, publicPageHead, SITE_NAME, symbolPagePath, thesisPagePath } from '../domain/site'
import type { Thesis } from '../domain/thesis'
import { formatCalendarDay } from './ny-time'

export { publicPageHead }

export function symbolPageHead(ticker: Pick<PublicTicker, 'name' | 'symbol'>) {
  return publicPageHead({
    description: `${issuerName(ticker.name)} (${ticker.symbol}) options research: upcoming catalysts, SEC filings and financials, short interest, insider trades, and any ${SITE_NAME} thesis.`,
    path: symbolPagePath(ticker.symbol),
    title: `${ticker.symbol} options research: catalysts, filings and financials`,
  })
}

/** A brief's names as a phrase: `NVDA`, `NVDA and AAPL`, `NVDA, AAPL and TSLA`. */
function namesPhrase(symbols: readonly string[]): string {
  if (symbols.length <= 1) return symbols.join('')
  return `${symbols.slice(0, -1).join(', ')} and ${symbols[symbols.length - 1]}`
}

export function briefPageHead(brief: Pick<DailyBrief, 'marketDate' | 'recommendations' | 'reviewed' | 'watching'>) {
  const day = formatCalendarDay(brief.marketDate)
  const symbols = brief.recommendations.map((recommendation) => recommendation.symbol)
  const watching = [...new Set((brief.watching ?? []).map((entry) => entry.symbol))]
  const reviewed = [...new Set((brief.reviewed ?? []).map((review) => review.symbol))]
  const said = [
    symbols.length ? `a trade line and thesis for ${namesPhrase(symbols)}` : 'no trades',
    ...(watching.length ? [`${namesPhrase(watching)} on watch`] : []),
    ...(reviewed.length ? [`why ${namesPhrase(reviewed)} ${reviewed.length === 1 ? 'was' : 'were'} reviewed and left alone`] : []),
  ].join(', ')
  return publicPageHead({
    description: `The ${SITE_NAME} daily options DD for ${day}: ${said}, with the morning's links.`,
    path: briefPagePath(brief.marketDate),
    title: symbols.length ? `Options brief for ${day}: ${symbols.join(', ')}` : `Options brief for ${day}`,
  })
}

export function briefArchiveHead() {
  return publicPageHead({
    description: `Every ${SITE_NAME} daily options brief by market date, newest first, with the names each one traded and reviewed.`,
    path: BRIEF_ARCHIVE_PATH,
    title: 'Daily options briefs',
  })
}

export function thesisPageHead(thesis: Pick<Thesis, 'direction' | 'horizon' | 'id' | 'killSwitch' | 'openedDate' | 'symbol' | 'trade' | 'variant'>) {
  const opened = formatCalendarDay(thesis.openedDate)
  const summary = thesis.variant ?? thesis.trade
  const horizonPart = thesis.horizon ? ` (${thesis.horizon})` : ''
  return publicPageHead({
    description: `${thesis.symbol} ${BRIEF_DIRECTION_LABELS[thesis.direction]} DD${horizonPart}, opened ${opened}: ${summary}`,
    path: thesisPagePath(thesis.id),
    title: `${thesis.symbol} DD · ${thesis.trade}`,
  })
}
