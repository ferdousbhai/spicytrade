import { describe, expect, it } from 'vitest'

import {
  formatMarketMetric,
  formatMarketPrice,
  formatSignedCompactUsd,
  formatSignedMarketMetric,
  signedMetricTone,
} from '../src/domain/display-format'

describe('display formatters', () => {
  it('never prints signed zero or colored zero when values round to 0 at displayed precision', () => {
    for (const tiny of [0, -0, 0.04, -0.04, 0.001, -0.001]) {
      expect(formatSignedMarketMetric(tiny, '%')).toBe('0%')
      expect(signedMetricTone(tiny)).toBe('flat')
      expect(formatMarketMetric(tiny)).toBe('0')
    }
    expect(formatMarketPrice(-0.004)).toBe('$0.00')
    expect(formatMarketPrice(0.004)).toBe('$0.00')
  })

  it('formats signed percents, points, metrics, and currency with the sign before the symbol', () => {
    expect(formatMarketMetric(-0.8)).toBe('−0.8')
    expect(formatMarketMetric(-1238)).toBe('−1,238')
    expect(formatMarketMetric(1238.44)).toBe('1,238.4')
    expect(formatSignedMarketMetric(2.46, '%')).toBe('+2.5%')
    expect(formatSignedMarketMetric(-2.46, '%')).toBe('−2.5%')
    expect(formatSignedMarketMetric(-4.8, ' pts')).toBe('−4.8 pts')
    expect(signedMetricTone(0.06)).toBe('up')
    expect(signedMetricTone(-0.06)).toBe('down')

    expect(formatMarketPrice(-5)).toBe('-$5.00')
    expect(formatSignedCompactUsd(-5_200_000)).toBe('−$5.2M')
    expect(formatSignedCompactUsd(5_200_000, true)).toBe('+$5.2M')
    expect(formatSignedCompactUsd(5_200_000, false)).toBe('$5.2M')
    expect(formatSignedCompactUsd(-0.01, true)).toBe('$0')
    expect(formatSignedCompactUsd(0.01, true)).toBe('$0')
  })
})
