import { describe, expect, it } from 'vitest'
import {
  IDENTITY_EASING,
  getCachedRainbowSegments,
  getCachedStrokePath,
  getSvgPathFromStroke,
  type StrokeOptions,
  type StrokePoint,
} from './strokePathCache'

const baseOptions: StrokeOptions = {
  size: 8,
  smoothing: 0.5,
  thinning: 0.5,
  streamline: 0.5,
  easing: IDENTITY_EASING,
  startTaper: 0,
  startCap: true,
  endTaper: 0,
  endCap: true,
  last: true,
}

const samplePoints: StrokePoint[] = [
  { x: 0, y: 0, pressure: 0.5 },
  { x: 10, y: 5, pressure: 0.6 },
  { x: 25, y: 15, pressure: 0.7 },
  { x: 45, y: 20, pressure: 0.6 },
  { x: 70, y: 30, pressure: 0.5 },
]

describe('strokePathCache', () => {
  it('returns empty string for empty points or short outlines', () => {
    expect(getSvgPathFromStroke([])).toBe('')
    expect(getSvgPathFromStroke([[0, 0], [1, 1], [2, 2]])).toBe('')
    expect(getCachedStrokePath([], baseOptions)).toBe('')
  })

  it('produces valid closed SVG path and caches identical points + options', () => {
    const first = getCachedStrokePath(samplePoints, baseOptions)
    const second = getCachedStrokePath(samplePoints, baseOptions)

    expect(first.startsWith('M')).toBe(true)
    expect(first.endsWith('Z')).toBe(true)
    expect(second).toBe(first)
  })

  it('invalidates cache key when stroke options change', () => {
    const small = getCachedStrokePath(samplePoints, { ...baseOptions, size: 4 })
    const large = getCachedStrokePath(samplePoints, { ...baseOptions, size: 24 })

    expect(small).not.toBe(large)
  })

  it('computes and caches rainbow segments by points reference and size', () => {
    const segsA = getCachedRainbowSegments(samplePoints, 10, true)
    const segsB = getCachedRainbowSegments(samplePoints, 10, true)
    const segsDifferentSize = getCachedRainbowSegments(samplePoints, 20, true)

    expect(segsA.length).toBeGreaterThan(0)
    expect(segsB).toBe(segsA)
    expect(segsDifferentSize).not.toBe(segsA)
    for (const seg of segsA) {
      expect(seg.color.startsWith('hsl(')).toBe(true)
      expect(seg.pathData.startsWith('M')).toBe(true)
    }
  })
})
