import type { Catalyst } from './catalyst'
import { sourceHost } from './citable-url'
import type { MarketState } from './market'

/**
 * Pure display formatters shared by server-rendered public pages and the live app shell.
 * Kept free of Zod so public pages never pull schema code into their client chunks.
 */

export const MARKET_STATE_LABELS = {
  open: 'Market open',
  closed: 'Market closed',
  pre: 'Pre-market',
  after: 'After hours',
  unknown: 'Market status unknown',
} as const satisfies Record<MarketState, string>

const marketMetricFormatter = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 })
const compactNumberFormatter = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1, notation: 'compact' })

export function formatMarketMetric(value: number): string {
  const rounded = Math.round(value * 10) / 10
  if (rounded === 0) return '0'
  return `${rounded < 0 ? '−' : ''}${marketMetricFormatter.format(Math.abs(rounded))}`
}

/**
 * Signed metric rounded at the displayed 1-decimal precision first so tiny values never print
 * as `+0%` or `−0%` in green/red.
 */
export function formatSignedMarketMetric(value: number, suffix: string, minus = '−'): string {
  const rounded = Math.round(value * 10) / 10
  if (rounded === 0) return `0${suffix}`
  return `${rounded > 0 ? '+' : minus}${marketMetricFormatter.format(Math.abs(rounded))}${suffix}`
}

export function signedMetricTone(value: number): 'up' | 'down' | 'flat' {
  const rounded = Math.round(value * 10) / 10
  return rounded > 0 ? 'up' : rounded < 0 ? 'down' : 'flat'
}

/** Compact USD with sign before `$` (`−$5M`, never `$-5M`) and unsigned `$0` at zero. */
export function formatSignedCompactUsd(value: number, showPlus = false): string {
  const formatted = compactNumberFormatter.format(Math.abs(value))
  if (formatted === '0') return '$0'
  if (value < 0) return `−$${formatted}`
  return `${showPlus ? '+' : ''}$${formatted}`
}

const marketPriceFormatter = new Intl.NumberFormat('en-US', {
  currency: 'USD',
  maximumFractionDigits: 2,
  minimumFractionDigits: 2,
  style: 'currency',
})

export function formatMarketPrice(value: number): string {
  const rounded = Math.round(value * 100) / 100
  return marketPriceFormatter.format(rounded === 0 ? 0 : rounded)
}

const CATALYST_KIND_DISPLAY_NAMES = {
  earnings: 'earnings',
  regulatory: 'regulatory',
  clinical: 'clinical',
  'investor-event': 'investor day',
  'product-event': 'product launch',
  conference: 'conference',
  shareholder: 'shareholder vote',
} as const satisfies Record<Catalyst['kind'], string>

/** A row from the broker's earnings feed, which reports earnings and nothing else. */
function isBrokerCatalyst(catalyst: Pick<Catalyst, 'id'>): boolean {
  return catalyst.id.startsWith('tastytrade:')
}

/**
 * What a reader can open, if anything. A row's id names the producer that wrote it, and the
 * broker's earnings feed cites the API specification that documents the field (a page no
 * reader has any use for), so those rows carry no link at all.
 */
export function catalystSourceLink(catalyst: Catalyst): { host: string; url: string } | undefined {
  if (!catalyst.sourceUrl || isBrokerCatalyst(catalyst)) return undefined
  return { host: sourceHost(catalyst.sourceUrl), url: catalyst.sourceUrl }
}

export function catalystKindName(kind: Catalyst['kind']): string {
  return CATALYST_KIND_DISPLAY_NAMES[kind]
}

export function catalystTimingLabel(timing: Catalyst['timing']): string | undefined {
  return ({
    'pre-market': 'Pre-market', intraday: 'Intraday', 'after-hours': 'After hours', unknown: undefined,
  } satisfies Record<Catalyst['timing'], string | undefined>)[timing]
}
