import { describe, expect, it } from 'vitest'
import {
  IDENTITY_EASING,
  getCachedRainbowSegments,
  getCachedStrokePath,
  type StrokeOptions,
  type StrokePoint,
} from './strokePathCache'

const baseOptions = (overrides: Partial<StrokeOptions> = {}): StrokeOptions => ({
  size: 16,
  smoothing: 0.5,
  thinning: 0.5,
  streamline: 0.5,
  easing: IDENTITY_EASING,
  startTaper: 0,
  startCap: true,
  endTaper: 0,
  endCap: true,
  last: true,
  ...overrides,
})

describe('getCachedStrokePath', () => {
  it('returns empty string for empty points', () => {
    expect(getCachedStrokePath([], baseOptions())).toBe('')
  })

  it('invalidates the cache when easing changes on the same points reference', () => {
    const points: StrokePoint[] = [
      { x: 0, y: 0, pressure: 0.1 },
      { x: 15, y: 5, pressure: 0.4 },
      { x: 35, y: 12, pressure: 0.8 },
      { x: 60, y: 20, pressure: 1.0 },
    ]
    const linear = getCachedStrokePath(
      points,
      baseOptions({ easing: IDENTITY_EASING, simulatePressure: false }),
    )
    const cubic = getCachedStrokePath(
      points,
      baseOptions({ easing: (t) => t * t * t, simulatePressure: false }),
    )

    expect(linear).not.toBe('')
    expect(cubic).not.toBe('')
    expect(cubic).not.toBe(linear)
  })

  it('invalidates the cache when simulatePressure toggles on the same points reference', () => {
    const points: StrokePoint[] = [
      { x: 0, y: 0, pressure: 0.05 },
      { x: 20, y: 0, pressure: 0.1 },
      { x: 40, y: 0, pressure: 0.95 },
      { x: 60, y: 0, pressure: 1.0 },
    ]
    const simulated = getCachedStrokePath(points, baseOptions({ simulatePressure: true }))
    const realPressure = getCachedStrokePath(points, baseOptions({ simulatePressure: false }))

    expect(simulated).not.toBe('')
    expect(realPressure).not.toBe('')
    expect(realPressure).not.toBe(simulated)
  })

  it('caches repeated calls with identical points reference and options', () => {
    const points: StrokePoint[] = [
      { x: 0, y: 0 },
      { x: 10, y: 10 },
      { x: 20, y: 20 },
    ]
    const opts = baseOptions()
    const first = getCachedStrokePath(points, opts)
    const second = getCachedStrokePath(points, opts)
    expect(second).toBe(first)
  })
})

describe('getCachedRainbowSegments', () => {
  it('assigns strictly unique keyOffset values even when consecutive early points trigger segments', () => {
    // Each step exceeds RAINBOW_SEGMENT_LENGTH - RAINBOW_SEGMENT_OVERLAP (10px),
    // so iterations i=1, 2, 3 all emit segments while Math.max(0, i - 2) would stay 0.
    const fastStroke: StrokePoint[] = [
      { x: 0, y: 0 },
      { x: 25, y: 0 },
      { x: 50, y: 0 },
      { x: 75, y: 0 },
      { x: 100, y: 0 },
    ]

    const segments = getCachedRainbowSegments(fastStroke, 12, false)
    expect(segments.length).toBeGreaterThanOrEqual(4)

    const offsets = segments.map((s) => s.keyOffset)
    expect(new Set(offsets).size).toBe(offsets.length)
  })

  it('caches segments when cacheable is true and separates entries by simulatePressure', () => {
    const points: StrokePoint[] = [
      { x: 0, y: 0, pressure: 0.1 },
      { x: 20, y: 5, pressure: 0.5 },
      { x: 40, y: 10, pressure: 0.9 },
    ]

    const cachedA = getCachedRainbowSegments(points, 16, true, true)
    const cachedB = getCachedRainbowSegments(points, 16, true, true)
    const penCached = getCachedRainbowSegments(points, 16, true, false)

    expect(cachedB).toBe(cachedA)
    expect(penCached).not.toBe(cachedA)
  })
})
