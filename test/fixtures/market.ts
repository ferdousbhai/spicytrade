import { type Catalyst } from '../../src/domain/catalyst'
import { type DailyBrief } from '../../src/domain/brief'
import { type MarketSnapshot, type Ticker, type Watchlist } from '../../src/domain/market'

const UPDATED_AT = '2026-08-13T13:31:00.000Z'

export const marketTickersFixture: Ticker[] = [
  { symbol: 'SPY', name: 'SPDR S&P 500 ETF', assetType: 'etf', lendability: 'Easy To Borrow', price: 691.24, yearLow: 481.8, yearHigh: 698.44, change: 3.82, changePercent: 0.56, ivRank: 18, ivPercentile: 23, ivIndex: 14.8, ivIndex5DayChange: -0.7, historicalVolatility30Day: 12.9, ivHistoricalVolatility30DayDifference: 1.9, ivTermStructure: { frontExpiration: '2026-09-04', frontIv: 14.1, backExpiration: '2026-09-11', backIv: 14.8 }, liquidity: 5, earningsDate: null, updatedAt: UPDATED_AT },
  { symbol: 'NVDA', name: 'NVIDIA', assetType: 'stock', lendability: 'Easy To Borrow', marketCap: 4_730_000_000_000, volume: 128_400_000, price: 191.68, yearLow: 86.62, yearHigh: 195.95, change: 4.91, changePercent: 2.63, ivRank: 72, ivPercentile: 81, ivIndex: 48.2, ivIndex5DayChange: 3.4, historicalVolatility30Day: 42.1, ivHistoricalVolatility30DayDifference: 6.1, ivTermStructure: { frontExpiration: '2026-09-04', frontIv: 55.4, backExpiration: '2026-09-11', backIv: 48.8 }, liquidity: 5, earningsDate: '2026-08-26', updatedAt: UPDATED_AT },
  { symbol: 'SPCX', name: 'SpaceX Corporation', price: 24.83, change: -0.11, changePercent: -0.44, ivRank: 26, ivPercentile: 31, ivIndex: 22.6, liquidity: 2, earningsDate: null, updatedAt: UPDATED_AT },
  { symbol: 'BE', name: 'Bloom Energy', price: 43.16, change: 1.27, changePercent: 3.03, ivRank: 68, ivPercentile: 77, ivIndex: 63.4, liquidity: 3, earningsDate: '2026-11-05', updatedAt: UPDATED_AT },
  { symbol: 'INTC', name: 'Intel', assetType: 'stock', lendability: 'Easy To Borrow', price: 31.72, yearLow: 17.67, yearHigh: 32.85, change: -0.38, changePercent: -1.18, ivRank: 21, ivPercentile: 28, ivIndex: 34.7, ivIndex5DayChange: -2.1, historicalVolatility30Day: 37.4, ivHistoricalVolatility30DayDifference: -2.7, ivTermStructure: { frontExpiration: '2026-09-04', frontIv: 33.1, backExpiration: '2026-09-11', backIv: 35.7 }, liquidity: 5, earningsDate: '2026-10-22', updatedAt: UPDATED_AT },
  { symbol: 'AAPL', name: 'Apple', price: 236.41, change: -1.84, changePercent: -0.77, ivRank: 46, ivPercentile: 52, ivIndex: 27.4, liquidity: 5, earningsDate: '2026-10-29', updatedAt: UPDATED_AT },
  { symbol: 'TSLA', name: 'Tesla', price: 338.12, change: -9.77, changePercent: -2.81, ivRank: 84, ivPercentile: 89, ivIndex: 61.6, liquidity: 5, earningsDate: '2026-10-21', updatedAt: UPDATED_AT },
  { symbol: 'QQQ', name: 'Invesco QQQ', price: 618.73, change: 5.02, changePercent: 0.82, ivRank: 24, ivPercentile: 31, ivIndex: 18.6, liquidity: 5, earningsDate: null, updatedAt: UPDATED_AT },
  { symbol: 'AMD', name: 'Advanced Micro Devices', price: 176.22, change: 2.08, changePercent: 1.19, ivRank: 57, ivPercentile: 64, ivIndex: 43.5, liquidity: 4, earningsDate: '2026-11-03', updatedAt: UPDATED_AT },
  { symbol: 'IWM', name: 'iShares Russell 2000 ETF', price: 243.86, change: 1.37, changePercent: 0.57, ivRank: 66, ivPercentile: 72, ivIndex: 25.9, liquidity: 5, earningsDate: null, updatedAt: UPDATED_AT },
  { symbol: 'META', name: 'Meta Platforms', assetType: 'stock', lendability: 'Easy To Borrow', price: 782.17, yearLow: 479.8, yearHigh: 796.25, change: 8.31, changePercent: 1.07, ivRank: 35, ivPercentile: 44, ivIndex: 32.8, ivIndex5DayChange: 1.1, historicalVolatility30Day: 29.2, ivHistoricalVolatility30DayDifference: 3.6, ivTermStructure: { frontExpiration: '2026-09-04', frontIv: 34.5, backExpiration: '2026-09-11', backIv: 31.9 }, liquidity: 4, earningsDate: '2026-10-28', updatedAt: UPDATED_AT },
]

const marketWatchlistsFixture: Watchlist[] = [
  {
    id: 'watchlist', kind: 'private', name: 'Watchlist',
    symbols: ['NVDA', 'SPCX', 'META', 'BE', 'INTC', 'SPY', 'QQQ', 'IWM', 'TSLA', 'AAPL', 'AMD'],
  },
]

const catalysts: Catalyst[] = [
  { id: 'tastytrade:NVDA:earnings', symbol: 'NVDA', kind: 'earnings', title: 'NVDA earnings', date: '2026-08-26', timing: 'after-hours', confidence: 'estimated', source: 'tastytrade market metrics', sourceUrl: 'https://developer.tastytrade.com/open-api-spec/market-metrics/', updatedAt: UPDATED_AT },
  { id: 'tastytrade:TSLA:earnings', symbol: 'TSLA', kind: 'earnings', title: 'TSLA earnings', date: '2026-10-21', timing: 'after-hours', confidence: 'estimated', source: 'tastytrade market metrics', sourceUrl: 'https://developer.tastytrade.com/open-api-spec/market-metrics/', updatedAt: UPDATED_AT },
  { id: 'tastytrade:AAPL:earnings', symbol: 'AAPL', kind: 'earnings', title: 'AAPL earnings', date: '2026-10-29', timing: 'after-hours', confidence: 'estimated', source: 'tastytrade market metrics', sourceUrl: 'https://developer.tastytrade.com/open-api-spec/market-metrics/', updatedAt: UPDATED_AT },
]

export const dailyBriefFixture: DailyBrief = {
  id: 'brief-2026-08-13',
  marketDate: '2026-08-13',
  publishedAt: '2026-08-13T13:35:00.000Z',
  model: '@cf/zai-org/glm-5.3',
  links: [{ url: 'https://www.reuters.com/markets/us/capex-2026' }],
  recommendations: [{
    symbol: 'NVDA',
    direction: 'bullish',
    trade: 'Buy NVDA 205c 10/16/26',
    thesis: '**Catalyst:** demand checks keep the AI capex case alive.\n\n- IV rank 22, options are cheap.\n- Risk: a guide-down or capex pause would break the demand case.',
  }],
}

export function marketSnapshotFixture(): MarketSnapshot {
  return structuredClone({
    source: 'tastytrade',
    syncedAt: UPDATED_AT,
    marketState: 'open',
    watchlists: marketWatchlistsFixture,
    tickers: marketTickersFixture,
    catalysts,
    brief: dailyBriefFixture,
  })
}
