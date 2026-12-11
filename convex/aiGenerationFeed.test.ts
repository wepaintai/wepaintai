import { convexTest } from 'convex-test'
import { describe, expect, test, vi } from 'vitest'
import { api, internal } from './_generated/api'
import schema from './schema'
import { modules } from './test.setup'

describe('getSessionGenerations', () => {
  test('reads past a run of freed outputs to find older usable results', async () => {
    const t = convexTest(schema, modules)
    const { sessionId, liveBlob } = await t.run(async (ctx) => {
      const sessionId = await ctx.db.insert('paintingSessions', {
        isPublic: true,
        canvasWidth: 800,
        canvasHeight: 600,
        strokeCounter: 0,
      })
      const liveBlob = await ctx.storage.store(new Blob(['png']))
      // Oldest: one result whose blob still lives
      await ctx.db.insert('aiGenerations', {
        sessionId,
        status: 'completed',
        provider: 'replicate',
        prompt: 'kept',
        generatedImageId: liveBlob,
        createdAt: 1,
      })
      // Newer: 30 completed rows whose outputs were freed
      for (let i = 0; i < 30; i++) {
        await ctx.db.insert('aiGenerations', {
          sessionId,
          status: 'completed',
          provider: 'replicate',
          prompt: `freed ${i}`,
          createdAt: 2 + i,
        })
      }
      return { sessionId, liveBlob }
    })

    const feed = await t.query(api.aiGeneration.getSessionGenerations, { sessionId })
    expect(feed.map((g) => g.generatedImageId)).toEqual([liveBlob])
  })
})

describe('cleanup batching', () => {
  test('stale webrtc signal cleanup reschedules itself until the backlog is drained', async () => {
    vi.useFakeTimers()
    const t = convexTest(schema, modules)
    await t.run(async (ctx) => {
      const sessionId = await ctx.db.insert('paintingSessions', {
        isPublic: true,
        canvasWidth: 800,
        canvasHeight: 600,
        strokeCounter: 0,
      })
      for (let i = 0; i < 450; i++) {
        await ctx.db.insert('webrtcSignals', {
          sessionId,
          fromPeerId: 'a',
          toPeerId: 'b',
          type: 'ice-candidate',
          data: {},
          timestamp: 0,
        })
      }
    })

    await t.mutation(internal.webrtc.cleanupOldSignals, {})
    await t.finishAllScheduledFunctions(vi.runAllTimers)
    vi.useRealTimers()

    const remaining = await t.run((ctx) => ctx.db.query('webrtcSignals').collect())
    expect(remaining).toHaveLength(0)
  })
})
