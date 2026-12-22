import { describe, expect, it } from 'vitest'
import {
  createStableStrokeReuser,
  reuseStableStrokes,
  type StableStrokeLike,
} from './stableStrokes'

const stroke = (id: string, overrides: Partial<StableStrokeLike> = {}): StableStrokeLike => ({
  _id: id,
  points: [
    { x: 0, y: 0 },
    { x: 5, y: 5 },
  ],
  brushColor: '#000',
  brushSize: 4,
  opacity: 1,
  strokeOrder: 1,
  ...overrides,
})

describe('reuseStableStrokes', () => {
  it('reuses previous instances for unchanged strokes across fresh query objects', () => {
    const first = reuseStableStrokes(new Map(), [stroke('a'), stroke('b')])
    const second = reuseStableStrokes(first.byId, [
      stroke('a'),
      stroke('b'),
      stroke('c', { strokeOrder: 2 }),
    ])
    expect(second.strokes[0]).toBe(first.strokes[0])
    expect(second.strokes[1]).toBe(first.strokes[1])
    expect(second.strokes[0].points).toBe(first.strokes[0].points)
    expect(second.strokes).toHaveLength(3)
  })

  it('takes the new instance when a render-relevant field changes', () => {
    const first = reuseStableStrokes(new Map(), [stroke('a')])
    const moved = stroke('a', { layerId: 'layer2' })
    const second = reuseStableStrokes(first.byId, [moved])
    expect(second.strokes[0]).toBe(moved)
  })

  it('drops removed strokes from the id map', () => {
    const first = reuseStableStrokes(new Map(), [stroke('a'), stroke('b')])
    const second = reuseStableStrokes(first.byId, [stroke('b')])
    expect([...second.byId.keys()]).toEqual(['b'])
  })
})

describe('createStableStrokeReuser', () => {
  it('carries instances between calls and preserves identities across transient undefined gaps', () => {
    const reuse = createStableStrokeReuser<StableStrokeLike>()
    const a1 = reuse([stroke('a')])!
    const a2 = reuse([stroke('a')])!
    expect(a2[0]).toBe(a1[0])
    expect(reuse(undefined)).toBeUndefined()
    const a3 = reuse([stroke('a')])!
    expect(a3[0]).toBe(a1[0])
    // Switching to another session replaces the cached map cleanly
    const other = reuse([stroke('other')])!
    expect(other[0]._id).toBe('other')
    const a4 = reuse([stroke('a')])!
    expect(a4[0]).not.toBe(a1[0])
  })
})
