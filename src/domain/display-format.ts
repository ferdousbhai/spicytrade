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

export function formatMarketMetric(value: number): string {
  return marketMetricFormatter.format(value)
}

const marketPriceFormatter = new Intl.NumberFormat('en-US', {
  currency: 'USD',
  maximumFractionDigits: 2,
  minimumFractionDigits: 2,
  style: 'currency',
})

export function formatMarketPrice(value: number): string {
  return marketPriceFormatter.format(value)
}

export const CATALYST_KIND_DISPLAY_NAMES = {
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
