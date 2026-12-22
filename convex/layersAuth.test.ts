import { convexTest } from 'convex-test'
import { describe, expect, test } from 'vitest'
import { api } from './_generated/api'
import type { Id } from './_generated/dataModel'
import { MAX_LAYER_NAME_LENGTH, MAX_PAINT_LAYERS_PER_SESSION } from './paintLayers'
import schema from './schema'
import { modules } from './test.setup'

function createTestBackend() {
  return convexTest(schema, modules)
}

async function seedLayerSession(options: {
  ownerAuthId?: string
  guestOwnerKey?: string
  editKey?: string
  isPublic?: boolean
  layerCount?: number
}) {
  const t = createTestBackend()
  const result = await t.run(async (ctx) => {
    let ownerId: Id<'users'> | undefined
    if (options.ownerAuthId) {
      ownerId = await ctx.db.insert('users', {
        authId: options.ownerAuthId,
        email: `${options.ownerAuthId}@example.com`,
      })
    }

    const sessionId = await ctx.db.insert('paintingSessions', {
      createdBy: ownerId,
      guestOwnerKey: options.guestOwnerKey,
      editKey: options.editKey,
      isPublic: options.isPublic ?? false,
      canvasWidth: 800,
      canvasHeight: 600,
      strokeCounter: 0,
    })
    const layerIds: Id<'paintLayers'>[] = []
    for (let index = 0; index < (options.layerCount ?? 2); index += 1) {
      layerIds.push(await ctx.db.insert('paintLayers', {
        sessionId,
        name: `Layer ${index + 1}`,
        layerOrder: index,
        visible: true,
        opacity: 1,
        createdAt: Date.now() + index,
      }))
    }
    return { sessionId, layerIds }
  })

  return { t, ...result }
}

describe('paint layer authorization policy', () => {
  test('allows a signed-in owner on direct-session and record-derived mutations', async () => {
    const ownerAuthId = 'layer-owner'
    const { t, sessionId, layerIds } = await seedLayerSession({ ownerAuthId })
    const asOwner = t.withIdentity({ subject: ownerAuthId })

    await asOwner.mutation(api.paintLayers.createPaintLayer, {
      sessionId,
      name: 'Owner layer',
    })
    await asOwner.mutation(api.paintLayers.updatePaintLayer, {
      layerId: layerIds[0],
      opacity: 0.5,
    })

    const state = await t.run(async (ctx) => ({
      layers: await ctx.db
        .query('paintLayers')
        .withIndex('by_session', (q) => q.eq('sessionId', sessionId))
        .collect(),
      updatedLayer: await ctx.db.get(layerIds[0]),
    }))
    expect(state.layers).toHaveLength(3)
    expect(state.updatedLayer?.opacity).toBe(0.5)
  })

  test('allows a guest owner only with the matching key', async () => {
    const guestKey = 'matching-layer-key'
    const { t, sessionId, layerIds } = await seedLayerSession({ guestOwnerKey: guestKey })

    await expect(t.mutation(api.paintLayers.createPaintLayer, {
      sessionId,
      name: 'Wrong key layer',
      guestKey: 'wrong-key',
    })).rejects.toThrow('Unauthorized')
    await expect(t.mutation(api.paintLayers.updatePaintLayer, {
      layerId: layerIds[0],
      opacity: 0.25,
      guestKey: 'wrong-key',
    })).rejects.toThrow('Unauthorized')

    await t.mutation(api.paintLayers.createPaintLayer, {
      sessionId,
      name: 'Guest layer',
      guestKey,
    })
    await t.mutation(api.paintLayers.updatePaintLayer, {
      layerId: layerIds[0],
      opacity: 0.75,
      guestKey,
    })

    const layer = await t.run(async (ctx) => await ctx.db.get(layerIds[0]))
    expect(layer?.opacity).toBe(0.75)
  })

  test('keeps public sessions read-only without an editKey and editable with a valid editKey', async () => {
    const editKey = 'layer-collab-key'
    const { t, sessionId, layerIds } = await seedLayerSession({ isPublic: true, editKey })

    // Public viewer can read layers
    expect(await t.query(api.paintLayers.getPaintLayers, { sessionId })).toHaveLength(2)

    // Public viewer without editKey cannot mutate layers
    await expect(
      t.mutation(api.paintLayers.createPaintLayer, {
        sessionId,
        name: 'Public vandal layer',
      }),
    ).rejects.toThrow('Unauthorized')
    await expect(
      t.mutation(api.paintLayers.updatePaintLayer, {
        layerId: layerIds[0],
        visible: false,
      }),
    ).rejects.toThrow('Unauthorized')

    // Collaborator with valid editKey can mutate layers
    await t.mutation(api.paintLayers.createPaintLayer, {
      sessionId,
      name: 'Collab layer',
      editKey,
    })
    await t.mutation(api.paintLayers.updatePaintLayer, {
      layerId: layerIds[0],
      visible: false,
      editKey,
    })

    const layer = await t.run(async (ctx) => await ctx.db.get(layerIds[0]))
    expect(layer?.visible).toBe(false)
  })

  test('rejects private-session outsiders on every layer mutation', async () => {
    const { t, sessionId, layerIds } = await seedLayerSession({
      ownerAuthId: 'private-layer-owner',
      layerCount: 3,
    })
    const outsider = t.withIdentity({ subject: 'layer-outsider' })
    const expectUnauthorized = async (operation: Promise<unknown>) => {
      await expect(operation).rejects.toThrow('Unauthorized')
    }

    await expectUnauthorized(outsider.mutation(api.paintLayers.createPaintLayer, {
      sessionId,
      name: 'Injected layer',
    }))
    await expectUnauthorized(outsider.mutation(api.paintLayers.updatePaintLayer, {
      layerId: layerIds[0],
      name: 'Hijacked',
    }))
    await expectUnauthorized(outsider.mutation(api.paintLayers.updatePaintLayerTransform, {
      layerId: layerIds[0],
      x: 999,
    }))
    await expectUnauthorized(outsider.mutation(api.paintLayers.deletePaintLayer, {
      layerId: layerIds[0],
    }))
    await expectUnauthorized(outsider.mutation(api.paintLayers.reorderPaintLayer, {
      layerId: layerIds[0],
      newOrder: 2,
    }))
    await expectUnauthorized(outsider.mutation(api.paintLayers.mergePaintLayers, {
      sourceLayerId: layerIds[0],
      targetLayerId: layerIds[1],
    }))
    await expectUnauthorized(outsider.mutation(api.paintLayers.ensureDefaultPaintLayer, {
      sessionId,
    }))
    await expectUnauthorized(outsider.mutation(api.layers.reorderLayer, {
      sessionId,
      layerId: layerIds[0],
      newOrder: 2,
    }))

    const state = await t.run(async (ctx) => ({
      session: await ctx.db.get(sessionId),
      layers: await ctx.db
        .query('paintLayers')
        .withIndex('by_session', (q) => q.eq('sessionId', sessionId))
        .collect(),
    }))
    expect(state.session?.paintLayerOrder).toBeUndefined()
    expect(state.session?.paintLayerVisible).toBeUndefined()
    expect(state.layers.map((layer) => ({
      id: layer._id,
      name: layer.name,
      order: layer.layerOrder,
      x: layer.x,
    }))).toEqual(layerIds.map((id, index) => ({
      id,
      name: `Layer ${index + 1}`,
      order: index,
      x: undefined,
    })))
  })
})

describe('layer mutation session boundaries', () => {
  test('cross-session merge and unified reorder fail without changing either session', async () => {
    const t = createTestBackend()
    const editKeyA = 'session-a-edit-key'
    const editKeyB = 'session-b-edit-key'
    const seeded = await t.run(async (ctx) => {
      const sessionA = await ctx.db.insert('paintingSessions', {
        isPublic: true,
        editKey: editKeyA,
        canvasWidth: 800,
        canvasHeight: 600,
        strokeCounter: 0,
      })
      const sessionB = await ctx.db.insert('paintingSessions', {
        isPublic: true,
        editKey: editKeyB,
        canvasWidth: 800,
        canvasHeight: 600,
        strokeCounter: 0,
      })
      const layerA = await ctx.db.insert('paintLayers', {
        sessionId: sessionA,
        name: 'A',
        layerOrder: 0,
        visible: true,
        opacity: 1,
        createdAt: 1,
      })
      const layerB = await ctx.db.insert('paintLayers', {
        sessionId: sessionB,
        name: 'B',
        layerOrder: 0,
        visible: true,
        opacity: 1,
        createdAt: 2,
      })
      const strokeB = await ctx.db.insert('strokes', {
        sessionId: sessionB,
        layerId: layerB,
        userColor: '#000000',
        points: [{ x: 1, y: 1 }],
        brushColor: '#000000',
        brushSize: 2,
        opacity: 1,
        strokeOrder: 0,
      })
      return { sessionA, sessionB, layerA, layerB, strokeB }
    })

    await expect(t.mutation(api.paintLayers.mergePaintLayers, {
      sourceLayerId: seeded.layerB,
      targetLayerId: seeded.layerA,
      editKey: editKeyA,
    })).rejects.toThrow('Layers must belong to the same session')
    await expect(t.mutation(api.layers.reorderLayer, {
      sessionId: seeded.sessionA,
      layerId: seeded.layerB,
      newOrder: 0,
      editKey: editKeyA,
    })).rejects.toThrow('Layer not found')

    const state = await t.run(async (ctx) => ({
      layerA: await ctx.db.get(seeded.layerA),
      layerB: await ctx.db.get(seeded.layerB),
      strokeB: await ctx.db.get(seeded.strokeB),
    }))
    expect(state.layerA?.layerOrder).toBe(0)
    expect(state.layerB?.layerOrder).toBe(0)
    expect(state.strokeB?.layerId).toBe(seeded.layerB)
  })

  test('ensureDefaultPaintLayer cannot create a layer for a missing session', async () => {
    const t = createTestBackend()
    const missingSessionId = await t.run(async (ctx) => {
      const sessionId = await ctx.db.insert('paintingSessions', {
        isPublic: true,
        canvasWidth: 800,
        canvasHeight: 600,
        strokeCounter: 0,
      })
      await ctx.db.delete(sessionId)
      return sessionId
    })

    await expect(t.mutation(api.paintLayers.ensureDefaultPaintLayer, {
      sessionId: missingSessionId,
    })).rejects.toThrow('Session not found')

    const layers = await t.run(async (ctx) => await ctx.db
      .query('paintLayers')
      .withIndex('by_session', (q) => q.eq('sessionId', missingSessionId))
      .collect())
    expect(layers).toEqual([])
  })

  test('soft-deleted public sessions cannot be modified', async () => {
    const { t, sessionId, layerIds } = await seedLayerSession({ isPublic: true })
    await t.run(async (ctx) => {
      await ctx.db.patch(sessionId, { deletedAt: Date.now() })
    })

    await expect(t.mutation(api.paintLayers.createPaintLayer, {
      sessionId,
      name: 'Injected after deletion',
    })).rejects.toThrow('Session not found')
    await expect(t.mutation(api.paintLayers.updatePaintLayer, {
      layerId: layerIds[0],
      opacity: 0,
    })).rejects.toThrow('Session not found')
    await expect(t.mutation(api.layers.reorderLayer, {
      sessionId,
      layerId: layerIds[0],
      newOrder: 1,
    })).rejects.toThrow('Session not found')

    const state = await t.run(async (ctx) => ({
      layers: await ctx.db
        .query('paintLayers')
        .withIndex('by_session', (q) => q.eq('sessionId', sessionId))
        .collect(),
    }))
    expect(state.layers.map((layer) => ({
      name: layer.name,
      opacity: layer.opacity,
      order: layer.layerOrder,
    }))).toEqual([
      { name: 'Layer 1', opacity: 1, order: 0 },
      { name: 'Layer 2', opacity: 1, order: 1 },
    ])
  })
})

describe('unified layer ordering, validation, and deletedStrokes integrity', () => {
  test('reorderLayer rejects NaN, Infinity, and non-integer orders and assigns clean 0..n-1 across all 3 tables', async () => {
    const ownerAuthId = 'reorder-owner'
    const { t, sessionId, layerIds } = await seedLayerSession({ ownerAuthId, layerCount: 2 })
    const asOwner = t.withIdentity({ subject: ownerAuthId })

    const { uploadedId, aiId } = await t.run(async (ctx) => {
      const storageId = await ctx.storage.store(new Blob(['img']))
      const uploadedId = await ctx.db.insert('uploadedImages', {
        sessionId,
        storageId,
        filename: 'a.png',
        mimeType: 'image/png',
        width: 100,
        height: 100,
        x: 0,
        y: 0,
        scale: 1,
        rotation: 0,
        opacity: 1,
        layerOrder: 2,
      })
      const aiId = await ctx.db.insert('aiGeneratedImages', {
        sessionId,
        imageUrl: 'https://example.com/ai.png',
        width: 100,
        height: 100,
        x: 0,
        y: 0,
        scale: 1,
        rotation: 0,
        opacity: 1,
        layerOrder: 3,
        createdAt: Date.now(),
      })
      return { uploadedId, aiId }
    })

    for (const badOrder of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5]) {
      await expect(
        asOwner.mutation(api.layers.reorderLayer, { sessionId, layerId: layerIds[0], newOrder: badOrder }),
      ).rejects.toThrow('finite integer')
      await expect(
        asOwner.mutation(api.paintLayers.reorderPaintLayer, { layerId: layerIds[0], newOrder: badOrder }),
      ).rejects.toThrow('finite integer')
      await expect(
        asOwner.mutation(api.images.updateImageLayerOrder, { imageId: uploadedId, newLayerOrder: badOrder }),
      ).rejects.toThrow('finite integer')
      await expect(
        asOwner.mutation(api.images.updateAIImageLayerOrder, { imageId: aiId, newLayerOrder: badOrder }),
      ).rejects.toThrow('finite integer')
    }

    // Move AI image (order 3) to bottom (index 0)
    await asOwner.mutation(api.layers.reorderLayer, {
      sessionId,
      layerId: aiId,
      newOrder: 0,
    })

    const orders = await t.run(async (ctx) => ({
      ai: (await ctx.db.get(aiId))?.layerOrder,
      p0: (await ctx.db.get(layerIds[0]))?.layerOrder,
      p1: (await ctx.db.get(layerIds[1]))?.layerOrder,
      up: (await ctx.db.get(uploadedId))?.layerOrder,
    }))
    expect(orders).toEqual({ ai: 0, p0: 1, p1: 2, up: 3 })
  })

  test('deletePaintLayer and mergePaintLayers normalize all 3 tables without collisions and clean up/re-parent deletedStrokes', async () => {
    const ownerAuthId = 'unified-delete-owner'
    const { t, sessionId, layerIds } = await seedLayerSession({ ownerAuthId, layerCount: 3 })
    const asOwner = t.withIdentity({ subject: ownerAuthId })

    // Place an uploaded image at order 0, shifting paint layers to 1, 2, 3, and AI image at 4
    const { uploadedId, aiId, deletedOnLayer0, deletedOnLayer1 } = await t.run(async (ctx) => {
      await ctx.db.patch(layerIds[0], { layerOrder: 1 })
      await ctx.db.patch(layerIds[1], { layerOrder: 2 })
      await ctx.db.patch(layerIds[2], { layerOrder: 3 })
      const storageId = await ctx.storage.store(new Blob(['img']))
      const uploadedId = await ctx.db.insert('uploadedImages', {
        sessionId,
        storageId,
        filename: 'bg.png',
        mimeType: 'image/png',
        width: 100,
        height: 100,
        x: 0,
        y: 0,
        scale: 1,
        rotation: 0,
        opacity: 1,
        layerOrder: 0,
      })
      const aiId = await ctx.db.insert('aiGeneratedImages', {
        sessionId,
        imageUrl: 'https://example.com/top.png',
        width: 100,
        height: 100,
        x: 0,
        y: 0,
        scale: 1,
        rotation: 0,
        opacity: 1,
        layerOrder: 4,
        createdAt: Date.now(),
      })
      const deletedOnLayer0 = await ctx.db.insert('deletedStrokes', {
        sessionId,
        layerId: layerIds[0],
        userColor: '#000',
        points: [{ x: 1, y: 1 }],
        brushColor: '#f00',
        brushSize: 5,
        opacity: 1,
        strokeOrder: 1,
        deletedAt: Date.now(),
      })
      const deletedOnLayer1 = await ctx.db.insert('deletedStrokes', {
        sessionId,
        layerId: layerIds[1],
        userColor: '#000',
        points: [{ x: 2, y: 2 }],
        brushColor: '#0f0',
        brushSize: 5,
        opacity: 1,
        strokeOrder: 2,
        deletedAt: Date.now(),
      })
      return { uploadedId, aiId, deletedOnLayer0, deletedOnLayer1 }
    })

    // Deleting layerIds[0] removes its deletedStrokes and keeps uploadedId at 0 (no collision!)
    await asOwner.mutation(api.paintLayers.deletePaintLayer, { layerId: layerIds[0] })
    const afterDelete = await t.run(async (ctx) => ({
      deletedRow: await ctx.db.get(deletedOnLayer0),
      orders: [
        (await ctx.db.get(uploadedId))?.layerOrder,
        (await ctx.db.get(layerIds[1]))?.layerOrder,
        (await ctx.db.get(layerIds[2]))?.layerOrder,
        (await ctx.db.get(aiId))?.layerOrder,
      ],
    }))
    expect(afterDelete.deletedRow).toBeNull()
    expect(afterDelete.orders).toEqual([0, 1, 2, 3])

    // Merging layerIds[1] into layerIds[2] re-parents deletedOnLayer1 and normalizes 0..2
    await asOwner.mutation(api.paintLayers.mergePaintLayers, {
      sourceLayerId: layerIds[1],
      targetLayerId: layerIds[2],
    })
    const afterMerge = await t.run(async (ctx) => ({
      reparented: await ctx.db.get(deletedOnLayer1),
      orders: [
        (await ctx.db.get(uploadedId))?.layerOrder,
        (await ctx.db.get(layerIds[2]))?.layerOrder,
        (await ctx.db.get(aiId))?.layerOrder,
      ],
    }))
    expect(afterMerge.reparented?.layerId).toBe(layerIds[2])
    expect(afterMerge.orders).toEqual([0, 1, 2])
  })

  test('records createdBy and enforces name length, transform finiteness, and 50-layer cap', async () => {
    const ownerAuthId = 'layer-cap-owner'
    const { t, sessionId, layerIds } = await seedLayerSession({ ownerAuthId, layerCount: 0 })
    const asOwner = t.withIdentity({ subject: ownerAuthId })
    void layerIds

    const ownerId = await t.run(async (ctx) =>
      (await ctx.db.query('users').withIndex('by_auth_id', (q) => q.eq('authId', ownerAuthId)).first())!._id,
    )

    // ensureDefaultPaintLayer records createdBy
    const defaultId = await asOwner.mutation(api.paintLayers.ensureDefaultPaintLayer, { sessionId })
    expect((await t.run((ctx) => ctx.db.get(defaultId)))?.createdBy).toBe(ownerId)

    // createPaintLayer records createdBy and validates name
    await expect(
      asOwner.mutation(api.paintLayers.createPaintLayer, { sessionId, name: '   ' }),
    ).rejects.toThrow('cannot be empty')
    await expect(
      asOwner.mutation(api.paintLayers.createPaintLayer, {
        sessionId,
        name: 'n'.repeat(MAX_LAYER_NAME_LENGTH + 1),
      }),
    ).rejects.toThrow('too long')

    // Transform validation rejects NaN/Infinity and out-of-range opacity
    await expect(
      asOwner.mutation(api.paintLayers.updatePaintLayer, { layerId: defaultId, x: Number.NaN }),
    ).rejects.toThrow('finite number')
    await expect(
      asOwner.mutation(api.paintLayers.updatePaintLayerTransform, {
        layerId: defaultId,
        rotation: Number.POSITIVE_INFINITY,
      }),
    ).rejects.toThrow('finite number')
    await expect(
      asOwner.mutation(api.paintLayers.updatePaintLayer, { layerId: defaultId, opacity: 1.5 }),
    ).rejects.toThrow('opacity')

    // Max 50 paint layers per session (1 already exists)
    for (let i = 1; i < MAX_PAINT_LAYERS_PER_SESSION; i++) {
      const id = await asOwner.mutation(api.paintLayers.createPaintLayer, {
        sessionId,
        name: `Layer ${i + 1}`,
      })
      if (i === 1) {
        expect((await t.run((ctx) => ctx.db.get(id)))?.createdBy).toBe(ownerId)
      }
    }
    await expect(
      asOwner.mutation(api.paintLayers.createPaintLayer, { sessionId, name: 'Overflow' }),
    ).rejects.toThrow(`Maximum of ${MAX_PAINT_LAYERS_PER_SESSION}`)
  })
})
