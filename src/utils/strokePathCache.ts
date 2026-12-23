import {
  getStrokeOutlinePoints,
  getStrokePoints,
  type StrokeOptions as FreehandOptions,
} from 'perfect-freehand'

export interface StrokePoint {
  x: number
  y: number
  pressure?: number
}

export interface StrokeOptions {
  size: number
  smoothing: number
  thinning: number
  streamline: number
  easing: (t: number) => number
  startTaper: number
  startCap: boolean
  endTaper: number
  endCap: boolean
  last?: boolean
  simulatePressure?: boolean
}

export interface RainbowSegment {
  keyOffset: number
  pathData: string
  color: string
}

export const IDENTITY_EASING = (t: number): number => t

const average = (a: number, b: number): number => (a + b) / 2

/** Generate a rainbow color based on position along the stroke */
export function getRainbowColor(progress: number): string {
  const hue = progress * 360
  return `hsl(${hue}, 100%, 50%)`
}

/**
 * Convert perfect-freehand outline points into an SVG path string.
 * Uses an array buffer + join rather than O(N^2) string concatenation.
 */
export function getSvgPathFromStroke(points: number[][], closed: boolean = true): string {
  const len = points.length
  if (len < 4) {
    return ''
  }

  const a = points[0]
  const b = points[1]
  const c = points[2]
  const parts: string[] = new Array(len - 1)
  parts[0] = `M${a[0].toFixed(2)},${a[1].toFixed(2)} Q${b[0].toFixed(2)},${b[1].toFixed(2)} ${average(b[0], c[0]).toFixed(2)},${average(b[1], c[1]).toFixed(2)} T`

  let writeIdx = 1
  for (let i = 2, max = len - 1; i < max; i++) {
    const p0 = points[i]
    const p1 = points[i + 1]
    parts[writeIdx++] = `${average(p0[0], p1[0]).toFixed(2)},${average(p0[1], p1[1]).toFixed(2)} `
  }

  if (closed) {
    parts[writeIdx++] = 'Z'
  }

  parts.length = writeIdx
  return parts.join('')
}

// Match the distance perfect-freehand skips when filtering noise at the end of a stroke.
const END_NOISE_THRESHOLD = 3

function getBrushPath(points: readonly StrokePoint[], options: FreehandOptions): string {
  const samples = getStrokePoints(points as StrokePoint[], options)
  const end = samples.at(-1)
  const roundTip = options.end?.cap && !options.end.taper

  if (options.last && roundTip && end && end.distance < END_NOISE_THRESHOLD) {
    // Orient the cap along the segment entering the filtered tail. A tiny turn
    // at release can otherwise pinch the outline. Keep the actual endpoint.
    for (let i = samples.length - 2; i >= 0; i--) {
      if (end.runningLength - samples[i].runningLength < END_NOISE_THRESHOLD) continue
      end.vector = samples[i + 1].vector
      break
    }
  }

  return getSvgPathFromStroke(getStrokeOutlinePoints(samples, options))
}

const easingIds = new WeakMap<(t: number) => number, number>()
let nextEasingId = 1

function getEasingId(easing: (t: number) => number): number {
  let id = easingIds.get(easing)
  if (id === undefined) {
    id = nextEasingId++
    easingIds.set(easing, id)
  }
  return id
}

function buildOptionsKey(options: StrokeOptions): string {
  const easingId = getEasingId(options.easing)
  const simulatePressure = options.simulatePressure === false ? 0 : 1
  return `${options.size}|${options.smoothing}|${options.thinning}|${options.streamline}|${easingId}|${simulatePressure}|${options.startTaper}|${options.startCap ? 1 : 0}|${options.endTaper}|${options.endCap ? 1 : 0}|${options.last === false ? 0 : 1}`
}

// WeakMap keyed by the immutable `points` array reference so entries are
// automatically garbage-collected whenever strokes are removed or replaced.
const solidPathCache = new WeakMap<readonly StrokePoint[], Map<string, string>>()
const rainbowSegmentsCache = new WeakMap<readonly StrokePoint[], Map<string, RainbowSegment[]>>()

/**
 * Compute (and memoize by `points` reference + options) the SVG path string
 * for a solid stroke. Persisted Convex strokes keep stable `points` references
 * across renders, reducing per-frame cost from O(total points) to O(1).
 */
export function getCachedStrokePath(
  points: readonly StrokePoint[],
  options: StrokeOptions,
): string {
  if (points.length === 0) return ''

  // Only cache completed strokes (live strokes mutate/replace `points` every frame)
  const useCache = options.last !== false
  const key = useCache ? buildOptionsKey(options) : ''

  if (useCache) {
    const byOptions = solidPathCache.get(points)
    const hit = byOptions?.get(key)
    if (hit !== undefined) {
      return hit
    }
  }

  const pathData = getBrushPath(points, {
    size: options.size,
    smoothing: options.smoothing,
    thinning: options.thinning,
    streamline: options.streamline,
    easing: options.easing,
    simulatePressure: options.simulatePressure !== false,
    start: {
      taper: options.startTaper,
      cap: options.startCap,
    },
    end: {
      taper: options.endTaper,
      cap: options.endCap,
    },
    last: options.last !== false,
  })

  if (useCache) {
    let byOptions = solidPathCache.get(points)
    if (!byOptions) {
      byOptions = new Map()
      solidPathCache.set(points, byOptions)
    }
    // Bound cache size per points array in case a user drags brush sliders wildly
    if (byOptions.size > 16) {
      byOptions.clear()
    }
    byOptions.set(key, pathData)
  }

  return pathData
}

const RAINBOW_SEGMENT_LENGTH = 15
const RAINBOW_SEGMENT_OVERLAP = 5

/**
 * Compute (and memoize by `points` reference + size) rainbow segments for a stroke.
 */
export function getCachedRainbowSegments(
  points: readonly StrokePoint[],
  size: number,
  cacheable: boolean = true,
  simulatePressure?: boolean,
): RainbowSegment[] {
  if (points.length < 2) return []

  const cacheKey = `${size}|${simulatePressure === false ? 0 : 1}`

  if (cacheable) {
    const bySize = rainbowSegmentsCache.get(points)
    const hit = bySize?.get(cacheKey)
    if (hit !== undefined) {
      return hit
    }
  }

  const segments: RainbowSegment[] = []
  let totalDistanceTraveled = 0
  let currentSegmentDistance = 0
  let segmentStartIdx = 0

  for (let i = 1; i < points.length; i++) {
    const dx = points[i].x - points[i - 1].x
    const dy = points[i].y - points[i - 1].y
    const distance = Math.sqrt(dx * dx + dy * dy)
    currentSegmentDistance += distance
    totalDistanceTraveled += distance

    if (currentSegmentDistance >= RAINBOW_SEGMENT_LENGTH - RAINBOW_SEGMENT_OVERLAP || i === points.length - 1) {
      const segmentPoints = points.slice(segmentStartIdx, i + 1)
      if (segmentPoints.length >= 2) {
        const segmentMidDistance = totalDistanceTraveled - currentSegmentDistance / 2
        const colorProgress = (segmentMidDistance / 200) % 1
        const color = getRainbowColor(colorProgress)

        const pathData = getBrushPath(segmentPoints, {
          size,
          smoothing: 0.35,
          thinning: 0.2,
          streamline: 0.4,
          easing: IDENTITY_EASING,
          simulatePressure: simulatePressure !== false,
          start: { taper: 0, cap: true },
          end: { taper: 0, cap: true },
          last: i === points.length - 1,
        })
        if (pathData) {
          segments.push({
            keyOffset: segments.length,
            pathData,
            color,
          })
        }
      }

      segmentStartIdx = Math.max(0, i - 2)
      currentSegmentDistance = RAINBOW_SEGMENT_OVERLAP
    }
  }

  if (cacheable) {
    let bySize = rainbowSegmentsCache.get(points)
    if (!bySize) {
      bySize = new Map()
      rainbowSegmentsCache.set(points, bySize)
    }
    if (bySize.size > 8) {
      bySize.clear()
    }
    bySize.set(cacheKey, segments)
  }

  return segments
}
