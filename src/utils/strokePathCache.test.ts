import { Path } from 'konva/lib/shapes/Path.js'
import { getStroke } from 'perfect-freehand'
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

  it('keeps the stroke full width above the round tip after a one-pixel flick at release', () => {
    const points = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 48, 49, 50].map(y => ({
      x: 0, y, pressure: 0.5,
    }))
    points.push({ x: -1, y: 49, pressure: 0.5 }, { x: -1, y: 49, pressure: 0 })

    const path = new Path({ data: getCachedStrokePath(points, { ...baseOptions, size: 20 }) })
    // Sample both edges just above the cap, where the outline used to pinch inward.
    const edges: number[] = []
    for (let d = 0; d < path.getLength(); d += 0.5) {
      const point = path.getPointAtLength(d)
      if (point && point.y >= 34 && point.y <= 38) edges.push(point.x)
    }
    expect(edges.some(x => x < 0)).toBe(true)
    expect(edges.some(x => x > 0)).toBe(true)
    expect(Math.min(...edges.map(Math.abs))).toBeGreaterThan(8)
  })

  it('preserves taps and deliberate turns before a short final movement', () => {
    const tap = [{ x: 10, y: 10 }, { x: 10, y: 10 }]
    const turn = [{ x: 0, y: 0 }, { x: 0, y: 30 }, { x: 30, y: 30 }, { x: 31, y: 30 }]
    const options = { ...baseOptions, streamline: 0 }

    for (const points of [tap, turn]) {
      const original = getSvgPathFromStroke(getStroke(points, options))
      expect(getCachedStrokePath(points, options)).toBe(original)
    }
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
