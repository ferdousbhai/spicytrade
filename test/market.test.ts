import { describe, expect, it } from 'vitest'

import { snapshotCatalyst } from '../src/domain/catalyst'
import {
  fiftyTwoWeekPosition,
  formatMarketMetric,
  isAfterCashClose,
  isPostCloseMinute,
  issuerName,
  MarketSnapshotSchema,
  slimPublicSnapshot,
  volatilityVerdict,
} from '../src/domain/market'
import { normalizeTastytradeMarketQuote } from '../src/server/tastytrade-market-normalization'
import { marketSnapshotFixture, marketTickersFixture } from './fixtures/market'

describe('ticker metric presentation', () => {
  it('formats market metrics with at most one decimal place', () => {
    expect(formatMarketMetric(26.9097222)).toBe('26.9')
    expect(formatMarketMetric(72)).toBe('72')
  })

  it('treats low rank and percentile as cheap', () => {
    expect(volatilityVerdict({ ivRank: 22, ivPercentile: 27 })).toBe('cheap')
  })

  it('treats high rank and percentile as rich', () => {
    expect(volatilityVerdict({ ivRank: 75, ivPercentile: 82 })).toBe('rich')
    expect(volatilityVerdict({ ivRank: 70, ivPercentile: 80 })).toBe('rich')
  })

  it('calls a split reading fair on either side', () => {
    expect(volatilityVerdict({ ivRank: 75, ivPercentile: 60 })).toBe('fair')
    expect(volatilityVerdict({ ivRank: 50, ivPercentile: 82 })).toBe('fair')
    expect(volatilityVerdict({ ivRank: 20, ivPercentile: 50 })).toBe('fair')
    expect(volatilityVerdict({ ivRank: 50, ivPercentile: 20 })).toBe('fair')
  })

  it('keeps missing premium observations explicit', () => {
    expect(volatilityVerdict({ ivRank: undefined, ivPercentile: 82 })).toBe('unavailable')
  })

  // Every string here is a description this catalog serves today.
  it('cuts the security class the provider appends, however it is written', () => {
    expect(issuerName('NVIDIA Corporation - Common Stock')).toBe('NVIDIA Corporation')
    expect(issuerName('Ford Motor Company Common Stock')).toBe('Ford Motor Company')
    expect(issuerName('Dell Technologies Inc. Class C Common Stock')).toBe('Dell Technologies Inc.')
    expect(issuerName('Alphabet Inc. - Class C Capital Stock')).toBe('Alphabet Inc.')
    expect(issuerName('Warner Bros. Discovery, Inc. - Series A Common Stock')).toBe('Warner Bros. Discovery, Inc.')
    expect(issuerName('Shopify Inc. - Class A Subordinate Voting Shares')).toBe('Shopify Inc.')
    expect(issuerName('XPLR Infrastructure, LP Common Units representing limited partner interests'))
      .toBe('XPLR Infrastructure, LP')
    expect(issuerName('Service Properties Trust - Common Shares of Beneficial Interest'))
      .toBe('Service Properties Trust')
    expect(issuerName('ASML Holding N.V. - New York Registry Shares')).toBe('ASML Holding N.V.')
  })

  it('reads an issuer the provider states twice once, and leaves a different name beside it whole', () => {
    expect(issuerName('Sunstone Hotel Investors, Inc. Sunstone Hotel Investors, Inc. Common Shares'))
      .toBe('Sunstone Hotel Investors, Inc.')
    expect(issuerName('Petroleo Brasileiro S.A. Petrobras ADS')).toBe('Petroleo Brasileiro S.A. Petrobras')
    expect(issuerName('Duos Technologies Group, Inc.')).toBe('Duos Technologies Group, Inc.')
  })

  it('cuts a depositary-share tail whether it is named or described', () => {
    expect(issuerName('Nokia Corporation Sponsored American Depositary Shares')).toBe('Nokia Corporation')
    expect(issuerName('NIO Inc. American depositary shares, each representing one Class A ordinary share'))
      .toBe('NIO Inc.')
    expect(issuerName('KE Holdings Inc American Depositary Shares (each representing three Class A Ordinary Shares)'))
      .toBe('KE Holdings Inc')
  })

  it('drops a trailing qualifier and the abbreviated name the tape carries', () => {
    expect(issuerName('Walt Disney Company (The) Common Stock')).toBe('Walt Disney Company')
    expect(issuerName('Merck & Company, Inc. Common Stock (new)')).toBe('Merck & Company, Inc.')
    expect(issuerName('Energy Fuels Inc Ordinary Shares (Canada)')).toBe('Energy Fuels Inc')
    expect(issuerName('CAREVIEW COMMUNS INC by Careview Communications, Inc.'))
      .toBe('Careview Communications, Inc.')
  })

  it('reads the abbreviated class a shouted tape string appends', () => {
    expect(issuerName('CATALENT INC COM')).toBe('CATALENT INC')
    expect(issuerName('GORES HLD XI CL A OS')).toBe('GORES HLD XI')
    expect(issuerName('SEALED AIR CORP NEW')).toBe('SEALED AIR CORP')
    expect(issuerName('ATENTO S A SHS')).toBe('ATENTO S A')
    expect(issuerName('MARSH & MCLENNAN COMPANIES INC')).toBe('MARSH & MCLENNAN COMPANIES INC')
  })

  it('leaves a name that carries no class tail whole', () => {
    expect(issuerName('iShares 20+ Year Treasury Bond ETF')).toBe('iShares 20+ Year Treasury Bond ETF')
    expect(issuerName('SPDR Gold Shares')).toBe('SPDR Gold Shares')
    expect(issuerName('iPath Series B S&P 500 VIX Short-Term Futures ETN'))
      .toBe('iPath Series B S&P 500 VIX Short-Term Futures ETN')
    expect(issuerName('Natural Grocers by Vitamin Cottage, Inc. Common Stock'))
      .toBe('Natural Grocers by Vitamin Cottage, Inc.')
    expect(issuerName('ADS-TEC ENERGY PLC - Ordinary Shares')).toBe('ADS-TEC ENERGY PLC')
    expect(issuerName('AT&T Inc.')).toBe('AT&T Inc.')
  })

  it('places the current price within a valid 52-week range', () => {
    expect(fiftyTwoWeekPosition({ price: 75, yearLow: 50, yearHigh: 100 })).toBe(50)
    expect(fiftyTwoWeekPosition({ price: 125, yearLow: 50, yearHigh: 100 })).toBe(100)
    expect(fiftyTwoWeekPosition({ price: 75, yearLow: 50 })).toBeUndefined()
  })
})

describe('snapshot contract', () => {
  it('admits Yahoo EOD closes while refusing tastytrade live volatility and broker fields', () => {
    const snapshot = marketSnapshotFixture()
    expect(MarketSnapshotSchema.parse(snapshot)).toEqual(snapshot)
    const withYahooEod = {
      ...snapshot,
      tickers: [{
        ...snapshot.tickers[0]!,
        change: 1.5,
        changePercent: 1.2,
        price: 126.5,
        priceAsOf: '2026-08-12',
        priceSource: 'yahoo-eod' as const,
        volume: 1_200_000,
        yearAgoClose: 95,
        yearHigh: 140,
        yearLow: 80,
      }],
    }
    expect(MarketSnapshotSchema.parse(withYahooEod)).toEqual(withYahooEod)
    // Live tastytrade quotes and volatility metrics never belong on the public snapshot wire.
    expect(() => MarketSnapshotSchema.parse({ ...snapshot, tickers: marketTickersFixture })).toThrow()
    for (const field of ['ivRank', 'ivPercentile', 'ivIndex', 'liquidity', 'marketCap', 'updatedAt']) {
      expect(() => MarketSnapshotSchema.parse({
        ...snapshot, tickers: [{ ...snapshot.tickers[0]!, [field]: 1 }],
      })).toThrow()
    }
    expect(() => MarketSnapshotSchema.parse({ ...snapshot, accountNumber: 'owner-only' })).toThrow()
  })
})

describe('tastytrade normalization', () => {
  it('preserves present optional volatility observations without plausibility caps', () => {
    const ticker = normalizeTastytradeMarketQuote('BE', {
      symbol: 'BE',
      'historical-volatility-30-day': '0',
      'implied-volatility-index': '0.18',
      'implied-volatility-index-5-day-change': '-99',
      'implied-volatility-index-rank': '0.25',
      'implied-volatility-percentile': '0.3',
      'iv-hv-30-day-difference': '2001',
      'liquidity-rating': '5',
    }, {
      symbol: 'BE', mark: '700', 'previous-close': '695',
      'updated-at': '2026-08-13T13:31:00.000Z',
    })

    expect(ticker).toMatchObject({ symbol: 'BE', ivRank: 25 })
    expect(ticker.historicalVolatility30Day).toBe(0)
    expect(ticker.ivIndex5DayChange).toBe(-9_900)
    expect(ticker.ivHistoricalVolatility30DayDifference).toBe(2_001)
  })

  it('keeps the provider term observation without an arbitrary volatility ceiling', () => {
    const ticker = normalizeTastytradeMarketQuote('BE', {
      symbol: 'BE', 'implied-volatility-index': '0.18',
      'implied-volatility-index-rank': '0.25', 'implied-volatility-percentile': '0.3',
      'liquidity-rating': '5',
      'option-expiration-implied-volatilities': [
        { 'expiration-date': '2026-09-04T20:00:00Z', 'implied-volatility': '0.21', 'option-chain-type': 'Standard' },
        { 'expiration-date': '2026-09-11T20:00:00Z', 'implied-volatility': '99', 'option-chain-type': 'Standard' },
      ],
    }, {
      symbol: 'BE', mark: '700', 'previous-close': '695',
      'updated-at': '2026-08-13T13:31:00.000Z',
    })

    expect(ticker.ivTermStructure?.backIv).toBe(9_900)
  })

  it('drops expired and same-day 0DTE expirations from term structure and yields undefined when fewer than two remain', () => {
    const quote = {
      symbol: 'NVDA', mark: '128.5', 'previous-close': '127.53',
      'updated-at': '2026-12-14T21:06:00.000Z',
    }
    const rolled = normalizeTastytradeMarketQuote('NVDA', {
      symbol: 'NVDA',
      'option-expiration-implied-volatilities': [
        { 'expiration-date': '2026-12-11T21:00:00Z', 'implied-volatility': '3.08', 'option-chain-type': 'Standard' },
        { 'expiration-date': '2026-12-14T21:00:00Z', 'implied-volatility': '2.285', 'option-chain-type': 'Standard' },
        { 'expiration-date': '2026-12-16T21:00:00Z', 'implied-volatility': '0.767', 'option-chain-type': 'Standard' },
        { 'expiration-date': '2026-12-18T21:00:00Z', 'implied-volatility': '0.684', 'option-chain-type': 'Standard' },
      ],
    }, quote)
    expect(rolled.ivTermStructure).toEqual({
      backExpiration: '2026-12-18',
      backIv: 68.4,
      frontExpiration: '2026-12-16',
      frontIv: 76.7,
    })

    const staleOnly = normalizeTastytradeMarketQuote('NVDA', {
      symbol: 'NVDA',
      'option-expiration-implied-volatilities': [
        { 'expiration-date': '2026-12-11T21:00:00Z', 'implied-volatility': '3.08', 'option-chain-type': 'Standard' },
        { 'expiration-date': '2026-12-14T21:00:00Z', 'implied-volatility': '2.285', 'option-chain-type': 'Standard' },
        { 'expiration-date': '2026-12-16T21:00:00Z', 'implied-volatility': '0.767', 'option-chain-type': 'Standard' },
      ],
    }, quote)
    expect(staleOnly.ivTermStructure).toBeUndefined()
  })

  it('rejects incomplete quote facts instead of filling estimates', () => {
    const quote = {
      symbol: 'SPY', mark: '700', 'previous-close': '695',
      volume: '12345678',
      'updated-at': '2026-08-13T13:31:00.000Z',
    }
    const metrics = {
      symbol: 'SPY', 'implied-volatility-index': '0.18',
      'implied-volatility-index-rank': '0.25', 'implied-volatility-percentile': '0.3',
      'liquidity-rating': '5', 'market-cap': '900000000000',
    }
    expect(normalizeTastytradeMarketQuote('SPY', metrics, quote)).toMatchObject({
      symbol: 'SPY', price: 700, ivIndex: 18, ivRank: 25, ivPercentile: 30,
      marketCap: 900_000_000_000, volume: 12_345_678,
      updatedAt: '2026-08-13T13:31:00.000Z',
      change: 5, changePercent: expect.closeTo(0.7194244604),
    })
    expect(normalizeTastytradeMarketQuote('SPY', { ...metrics, 'market-cap': '0' }, quote).marketCap)
      .toBeUndefined()
    expect(normalizeTastytradeMarketQuote('SPY', metrics, {
      symbol: 'SPY', mark: '700', prevDayClose: '695',
      updatedAt: '2026-08-13T13:31:00.000Z',
    }).change).toBe(5)
    expect(() => normalizeTastytradeMarketQuote('SPY', metrics, { ...quote, 'updated-at': undefined }))
      .toThrow('invalid-updated-at')
    expect(normalizeTastytradeMarketQuote('SPY', {
      symbol: 'SPY',
      'implied-volatility-index': null,
      'implied-volatility-percentile': null,
      'implied-volatility-rank': null,
      'liquidity-rating': null,
    }, quote)).toMatchObject({
      ivIndex: undefined,
      ivPercentile: undefined,
      ivRank: undefined,
      liquidity: undefined,
    })
    expect(() => normalizeTastytradeMarketQuote('SPY', metrics, { ...quote, volume: 'many' }))
      .toThrow('invalid-volume')
  })

  it('keeps a 52-week range whose high equals its low and refuses only an inverted one', () => {
    const quote = {
      symbol: 'FLAT', mark: '10', 'previous-close': '10',
      'updated-at': '2026-08-13T13:31:00.000Z',
      'year-high-price': '10', 'year-low-price': '10',
    }
    const ticker = normalizeTastytradeMarketQuote('FLAT', { symbol: 'FLAT' }, quote)
    expect(ticker).toMatchObject({ yearHigh: 10, yearLow: 10 })
    expect(fiftyTwoWeekPosition(ticker)).toBeUndefined()
    expect(() => normalizeTastytradeMarketQuote('FLAT', { symbol: 'FLAT' }, { ...quote, 'year-low-price': '11' }))
      .toThrow('invalid-year-range')
  })

  it('normalizes optional volatility and 52-week enrichment', () => {
    const ticker = normalizeTastytradeMarketQuote('SPY', {
      symbol: 'SPY',
      'historical-volatility-30-day': '14',
      'implied-volatility-index': '0.18',
      'implied-volatility-index-5-day-change': '-0.02',
      'implied-volatility-index-rank': '0.25',
      'implied-volatility-percentile': '0.3',
      'iv-hv-30-day-difference': '4',
      'liquidity-rating': '5',
      'option-expiration-implied-volatilities': [
        { 'expiration-date': null, 'implied-volatility': null },
        { 'expiration-date': '2026-09-11T20:00:00Z', 'implied-volatility': '0.19', 'option-chain-type': 'Standard' },
        { 'expiration-date': '2026-09-04T20:00:00Z', 'implied-volatility': '0.21', 'option-chain-type': 'Standard' },
      ],
    }, {
      symbol: 'SPY', mark: '700', 'previous-close': '695',
      'updated-at': '2026-08-13T13:31:00.000Z',
      'year-high-price': '710', 'year-low-price': '480',
    })

    expect(ticker).toMatchObject({
      historicalVolatility30Day: 14,
      ivHistoricalVolatility30DayDifference: 4,
      ivIndex5DayChange: -2,
      ivTermStructure: {
        frontExpiration: '2026-09-04', frontIv: 21,
        backExpiration: '2026-09-11', backIv: 19,
      },
      yearHigh: 710,
      yearLow: 480,
    })
  })
})

describe('the post-close refresh schedule', () => {
  it('is 16:30 America/New_York on a weekday, in either DST offset', () => {
    expect(isPostCloseMinute(new Date('2026-09-16T20:30:00.000Z'))).toBe(true)
    expect(isPostCloseMinute(new Date('2026-09-16T21:30:00.000Z'))).toBe(false)
    expect(isPostCloseMinute(new Date('2026-01-14T21:30:00.000Z'))).toBe(true)
    expect(isPostCloseMinute(new Date('2026-01-14T20:30:00.000Z'))).toBe(false)
  })

  it('does not treat a weekend 16:30 as a scheduled refresh', () => {
    expect(isPostCloseMinute(new Date('2026-09-19T20:30:00.000Z'))).toBe(false)
  })

  it('distinguishes pre-close from post-close eastern times', () => {
    expect(isAfterCashClose(new Date('2026-09-16T13:30:00.000Z'))).toBe(false)
    expect(isAfterCashClose(new Date('2026-09-16T19:59:00.000Z'))).toBe(false)
    expect(isAfterCashClose(new Date('2026-09-16T20:00:00.000Z'))).toBe(true)
    expect(isAfterCashClose(new Date('2026-01-14T21:30:00.000Z'))).toBe(true)
    expect(isAfterCashClose(new Date('2026-09-19T14:00:00.000Z'))).toBe(true)
  })

})

describe('public snapshot wire', () => {
  it('ships the catalyst calendar without description or source', () => {
    const snapshot = MarketSnapshotSchema.parse(slimPublicSnapshot(marketSnapshotFixture()))
    expect(snapshot.catalysts[0]).toEqual(snapshotCatalyst(marketSnapshotFixture().catalysts[0]!))
    expect(snapshot.catalysts[0]).not.toHaveProperty('description')
    expect(snapshot.catalysts[0]).not.toHaveProperty('source')
    expect(snapshot.catalysts[0]).not.toHaveProperty('sourceUrl')
  })
})
