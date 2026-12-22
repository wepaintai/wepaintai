/**
 * Convex `useQuery` deserializes a fresh object for every row on each result
 * update. Stroke rendering memoizes on object identity (StrokePath memo and the
 * WeakMap path cache keyed by `points`), so without this every new stroke would
 * recompute every path in the session.
 *
 * Reuses the previous object for a stroke when its render-relevant fields are
 * unchanged. Strokes are append-only apart from `layerId` (moved between paint
 * layers), so a cheap fingerprint is enough.
 */
export interface StableStrokeLike {
  _id: string
  layerId?: string
  points: ReadonlyArray<{ x: number; y: number; pressure?: number }>
  brushColor: string
  brushSize: number
  opacity: number
  strokeOrder: number
  isEraser?: boolean
  colorMode?: string
  coordSpace?: string
}

function sameStroke(a: StableStrokeLike, b: StableStrokeLike): boolean {
  if (
    a.layerId !== b.layerId ||
    a.brushColor !== b.brushColor ||
    a.brushSize !== b.brushSize ||
    a.opacity !== b.opacity ||
    a.strokeOrder !== b.strokeOrder ||
    a.isEraser !== b.isEraser ||
    a.colorMode !== b.colorMode ||
    a.coordSpace !== b.coordSpace ||
    a.points.length !== b.points.length
  ) {
    return false
  }
  const n = a.points.length
  if (n === 0) return true
  const a0 = a.points[0],
    b0 = b.points[0]
  const aN = a.points[n - 1],
    bN = b.points[n - 1]
  return a0.x === b0.x && a0.y === b0.y && aN.x === bN.x && aN.y === bN.y
}

/**
 * Returns `next` with unchanged strokes swapped for their previous instances,
 * plus the id map to pass back on the following call.
 */
export function reuseStableStrokes<T extends StableStrokeLike>(
  previous: ReadonlyMap<string, T>,
  next: readonly T[]
): { strokes: T[]; byId: Map<string, T> } {
  const byId = new Map<string, T>()
  const strokes = next.map((stroke) => {
    const prev = previous.get(stroke._id)
    const stable = prev && sameStroke(prev, stroke) ? prev : stroke
    byId.set(stroke._id, stable)
    return stable
  })
  return { strokes, byId }
}

/**
 * Stateful wrapper around `reuseStableStrokes` (memoize-one style): each call
 * reuses instances from the previous call's result.
 *
 * Preserves the previous id map across transient `undefined` gaps (e.g. while
 * a Convex `useQuery` resubscribes after guest-key claim on sign-in) so
 * unchanged strokes keep their object identities and path cache entries.
 * Switching to another session naturally replaces the map on the first
 * resolved stroke array.
 */
export function createStableStrokeReuser<T extends StableStrokeLike>(): (
  next: readonly T[] | undefined
) => T[] | undefined {
  let previous = new Map<string, T>()
  return (next) => {
    if (!next) {
      return undefined
    }
    const { strokes, byId } = reuseStableStrokes(previous, next)
    previous = byId
    return strokes
  }
}
