import { convexTest } from 'convex-test'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { api, internal } from './_generated/api'
import type { Id } from './_generated/dataModel'
import {
  DELETED_SESSION_GRACE_MS,
  EVICT_BATCH,
  MAX_CANVAS_DIMENSION,
  MAX_GUEST_KEY_LENGTH,
  MAX_SESSION_NAME_LENGTH,
  MAX_SESSION_PROMPTS,
  MAX_THUMBNAIL_URL_LENGTH,
  MIN_CANVAS_DIMENSION,
  MIN_GUEST_KEY_LENGTH,
  PURGE_STORAGE_DOCS_PER_RUN,
} from './paintingSessions'
import schema from './schema'
import { keysMatch } from './sessionAuth'
import { MAX_PROMPT_LENGTH } from './tokenPolicy'
import { modules } from './test.setup'
import { MAX_USER_PROMPTS } from './userPrompts'
import { createUserWithWelcomeTokens } from './users'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function createTestBackend() {
  return convexTest(schema, modules)
}

async function seedSession(options: {
  ownerAuthId?: string
  guestOwnerKey?: string
  editKey?: string
  isPublic?: boolean
}) {
  const t = createTestBackend()
  let ownerId: Id<'users'> | undefined

  const sessionId = await t.run(async (ctx) => {
    if (options.ownerAuthId) {
      ownerId = await ctx.db.insert('users', {
        authId: options.ownerAuthId,
        email: `${options.ownerAuthId}@example.com`,
      })
    }

    return await ctx.db.insert('paintingSessions', {
      createdBy: ownerId,
      guestOwnerKey: options.guestOwnerKey,
      editKey: options.editKey,
      isPublic: options.isPublic ?? false,
      canvasWidth: 800,
      canvasHeight: 600,
      strokeCounter: 0,
    })
  })

  return { t, sessionId }
}

describe('painting session thumbnails', () => {
  test('allows the signed-in owner to update a private session thumbnail', async () => {
    const ownerAuthId = 'thumbnail-owner'
    const { t, sessionId } = await seedSession({ ownerAuthId })

    await t.withIdentity({ subject: ownerAuthId }).mutation(
      api.paintingSessions.updateSessionThumbnail,
      { sessionId, thumbnailUrl: 'data:image/jpeg;base64,owner' },
    )

    const session = await t.run(async (ctx) => await ctx.db.get(sessionId))
    expect(session?.thumbnailUrl).toBe('data:image/jpeg;base64,owner')
  })

  test('rejects anonymous and non-owner writes to a private session thumbnail', async () => {
    const { t, sessionId } = await seedSession({ ownerAuthId: 'thumbnail-owner' })
    const args = { sessionId, thumbnailUrl: 'data:image/jpeg;base64,attacker' }

    await expect(
      t.mutation(api.paintingSessions.updateSessionThumbnail, args),
    ).rejects.toThrow('Unauthorized')

    await expect(
      t.withIdentity({ subject: 'thumbnail-outsider' }).mutation(
        api.paintingSessions.updateSessionThumbnail,
        args,
      ),
    ).rejects.toThrow('Unauthorized')

    const session = await t.run(async (ctx) => await ctx.db.get(sessionId))
    expect(session?.thumbnailUrl).toBeUndefined()
  })

  test('requires the matching key for a guest-owned private session', async () => {
    const guestOwnerKey = 'guest-thumbnail-key'
    const { t, sessionId } = await seedSession({ guestOwnerKey })
    const args = { sessionId, thumbnailUrl: 'data:image/jpeg;base64,guest' }

    await expect(
      t.mutation(api.paintingSessions.updateSessionThumbnail, {
        ...args,
        guestKey: 'wrong-key',
      }),
    ).rejects.toThrow('Unauthorized')

    await t.mutation(api.paintingSessions.updateSessionThumbnail, {
      ...args,
      guestKey: guestOwnerKey,
    })

    const session = await t.run(async (ctx) => await ctx.db.get(sessionId))
    expect(session?.thumbnailUrl).toBe('data:image/jpeg;base64,guest')
  })

  test('rejects anonymous thumbnail updates on public read-only sessions and allows valid editKey', async () => {
    const editKey = 'collab-thumbnail-key'
    const { t, sessionId } = await seedSession({ isPublic: true, editKey })

    await expect(
      t.mutation(api.paintingSessions.updateSessionThumbnail, {
        sessionId,
        thumbnailUrl: 'data:image/jpeg;base64,public-vandal',
      }),
    ).rejects.toThrow('Unauthorized')

    await t.mutation(api.paintingSessions.updateSessionThumbnail, {
      sessionId,
      thumbnailUrl: 'data:image/jpeg;base64,collaborator',
      editKey,
    })

    const session = await t.run(async (ctx) => await ctx.db.get(sessionId))
    expect(session?.thumbnailUrl).toBe('data:image/jpeg;base64,collaborator')
  })
})

describe('getUserSessions', () => {
  test('returns only owned sessions and excludes every contribution source', async () => {
    const t = createTestBackend()
    const authId = 'library-owner'

    await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        authId,
        email: `${authId}@example.com`,
      })
      const otherUserId = await ctx.db.insert('users', {
        authId: 'other-owner',
        email: 'other-owner@example.com',
      })

      await ctx.db.insert('paintingSessions', {
        name: 'Owned canvas',
        createdBy: userId,
        isPublic: false,
        canvasWidth: 800,
        canvasHeight: 600,
        strokeCounter: 0,
        lastModified: 100,
      })
      const publicStrokeSessionId = await ctx.db.insert('paintingSessions', {
        name: 'Contributed public stroke canvas',
        createdBy: otherUserId,
        isPublic: true,
        canvasWidth: 800,
        canvasHeight: 600,
        strokeCounter: 1,
      })
      const privateUploadSessionId = await ctx.db.insert('paintingSessions', {
        name: 'Contributed private upload canvas',
        createdBy: otherUserId,
        isPublic: false,
        canvasWidth: 800,
        canvasHeight: 600,
        strokeCounter: 0,
      })
      const publicLayerSessionId = await ctx.db.insert('paintingSessions', {
        name: 'Contributed public layer canvas',
        createdBy: otherUserId,
        isPublic: true,
        canvasWidth: 800,
        canvasHeight: 600,
        strokeCounter: 0,
      })

      await ctx.db.insert('strokes', {
        sessionId: publicStrokeSessionId,
        userId,
        userColor: '#000000',
        points: [{ x: 0, y: 0 }],
        brushColor: '#000000',
        brushSize: 5,
        opacity: 1,
        strokeOrder: 1,
      })

      const storageId = await ctx.storage.store(new Blob(['image']))
      await ctx.db.insert('uploadedImages', {
        sessionId: privateUploadSessionId,
        userId,
        storageId,
        filename: 'contribution.png',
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

      await ctx.db.insert('paintLayers', {
        sessionId: publicLayerSessionId,
        name: 'Contributed layer',
        layerOrder: 0,
        visible: true,
        opacity: 1,
        createdBy: userId,
        createdAt: Date.now(),
      })
    })

    const sessions = await t.withIdentity({ subject: authId }).query(
      api.paintingSessions.getUserSessions,
      {},
    )

    expect(sessions.map((session) => session.name)).toEqual(['Owned canvas'])
  })

  test('sorts owned sessions by lastModified descending', async () => {
    const t = createTestBackend()
    const authId = 'sorted-library-owner'

    await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        authId,
        email: `${authId}@example.com`,
      })

      for (const [name, lastModified] of [
        ['Old canvas', 100],
        ['Newest canvas', 300],
        ['Middle canvas', 200],
      ] as const) {
        await ctx.db.insert('paintingSessions', {
          name,
          createdBy: userId,
          isPublic: false,
          canvasWidth: 800,
          canvasHeight: 600,
          strokeCounter: 0,
          lastModified,
        })
      }

      await ctx.db.insert('paintingSessions', {
        name: 'Deleted canvas',
        createdBy: userId,
        isPublic: false,
        canvasWidth: 800,
        canvasHeight: 600,
        strokeCounter: 0,
        lastModified: 400,
        deletedAt: Date.now(),
      })
    })

    const sessions = await t.withIdentity({ subject: authId }).query(
      api.paintingSessions.getUserSessions,
      {},
    )

    expect(sessions.map((session) => session.name)).toEqual([
      'Newest canvas',
      'Middle canvas',
      'Old canvas',
    ])
  })
})

describe('session document size guards', () => {
  test('thumbnails are limited to bounded base64 PNG/JPEG/WebP data URLs and reject external HTTPS URLs', async () => {
    const editKey = 'thumb-edit-key'
    const { t, sessionId } = await seedSession({ isPublic: true, editKey })
    const update = (thumbnailUrl: string) =>
      t.mutation(api.paintingSessions.updateSessionThumbnail, { sessionId, thumbnailUrl, editKey })

    const oversized = 'data:image/jpeg;base64,' + 'A'.repeat(MAX_THUMBNAIL_URL_LENGTH)
    await expect(update(oversized)).rejects.toThrow('too large')
    await expect(update('javascript:alert(1)')).rejects.toThrow('base64 PNG, JPEG, or WebP data URL')
    await expect(update('http://example.com/t.png')).rejects.toThrow('base64 PNG, JPEG, or WebP data URL')
    await expect(update('https://cdn.example.com/thumb.webp')).rejects.toThrow(
      'base64 PNG, JPEG, or WebP data URL',
    )
    await expect(update('data:text/html;base64,PHNjcmlwdD4=')).rejects.toThrow()
    await expect(update('x'.repeat(10))).rejects.toThrow()

    const atLimit = 'data:image/jpeg;base64,' + 'A'.repeat(MAX_THUMBNAIL_URL_LENGTH - 23)
    expect(atLimit.length).toBe(MAX_THUMBNAIL_URL_LENGTH)
    await update(atLimit)
    await update('data:image/webp;base64,AAAA')
    const session = await t.run(async (ctx) => await ctx.db.get(sessionId))
    expect(session?.thumbnailUrl).toBe('data:image/webp;base64,AAAA')
  })

  test('aiPrompts keeps only the most recent prompts and rejects oversized prompts', async () => {
    const editKey = 'prompt-edit-key'
    const { t, sessionId } = await seedSession({ isPublic: true, editKey })

    for (let i = 0; i < MAX_SESSION_PROMPTS + 5; i++) {
      await t.mutation(api.paintingSessions.addAIPrompt, { sessionId, prompt: `prompt ${i}`, editKey })
    }
    const prompts = await t.query(api.paintingSessions.getAIPrompts, { sessionId })
    expect(prompts).toHaveLength(MAX_SESSION_PROMPTS)
    expect(prompts[0]).toBe('prompt 5')
    expect(prompts[prompts.length - 1]).toBe(`prompt ${MAX_SESSION_PROMPTS + 4}`)

    await expect(
      t.mutation(api.paintingSessions.addAIPrompt, {
        sessionId,
        prompt: 'p'.repeat(MAX_PROMPT_LENGTH + 1),
        editKey,
      }),
    ).rejects.toThrow('too long')

    // A legacy oversized list is trimmed on the next write
    await t.run(async (ctx) =>
      ctx.db.patch(sessionId, { aiPrompts: Array.from({ length: 80 }, (_, i) => `old ${i}`) }),
    )
    await t.mutation(api.paintingSessions.addAIPrompt, { sessionId, prompt: 'fresh', editKey })
    const trimmed = await t.query(api.paintingSessions.getAIPrompts, { sessionId })
    expect(trimmed).toHaveLength(MAX_SESSION_PROMPTS)
    expect(trimmed[trimmed.length - 1]).toBe('fresh')
  })
})

describe('guest key comparisons', () => {
  test('keysMatch accepts only the exact key', () => {
    const key = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
    expect(keysMatch(key, key)).toBe(true)
    expect(keysMatch(key, key.slice(0, -1) + '1')).toBe(false) // same length, last char differs
    expect(keysMatch(key, '0' + key.slice(1))).toBe(false) // same length, first char differs
    expect(keysMatch(key, key.slice(0, 8))).toBe(false) // prefix
    expect(keysMatch(key, key + 'x')).toBe(false) // extension
    expect(keysMatch(key, '')).toBe(false)
  })

  test('getSession and claimGuestSession use the constant-time comparison', async () => {
    const guestOwnerKey = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
    const { t, sessionId } = await seedSession({ guestOwnerKey })
    await t.run(async (ctx) => {
      await ctx.db.insert('users', { authId: 'claimer', email: 'claimer@example.com' })
    })

    const nearMisses = [
      guestOwnerKey.slice(0, -1) + '1',
      guestOwnerKey.slice(0, 8),
      guestOwnerKey + '0',
    ]
    for (const guestKey of nearMisses) {
      expect(await t.query(api.paintingSessions.getSession, { sessionId, guestKey })).toEqual({
        status: 'unauthorized',
      })
      expect(
        await t
          .withIdentity({ subject: 'claimer' })
          .mutation(api.paintingSessions.claimGuestSession, { sessionId, guestKey }),
      ).toBe('invalid')
    }

    const ok = await t.query(api.paintingSessions.getSession, { sessionId, guestKey: guestOwnerKey })
    expect(ok.status).toBe('ok')
    expect(
      await t
        .withIdentity({ subject: 'claimer' })
        .mutation(api.paintingSessions.claimGuestSession, { sessionId, guestKey: guestOwnerKey }),
    ).toBe('claimed')
  })

  test('claimGuestSession with optional guestId removes the caller old guest presence and live stroke rows', async () => {
    const guestOwnerKey = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
    const myGuestId = 'claiming-browser-guest-id'
    const otherGuestId = 'other-collab-guest-id'
    const { t, sessionId } = await seedSession({ guestOwnerKey })

    await t.run(async (ctx) => {
      await ctx.db.insert('users', { authId: 'claimer-clean', email: 'c@example.com' })
      for (const gid of [myGuestId, otherGuestId]) {
        await ctx.db.insert('userPresence', {
          sessionId,
          guestId: gid,
          userColor: '#000',
          userName: gid,
          cursorX: 1,
          cursorY: 2,
          isDrawing: false,
          currentTool: 'brush',
          lastSeen: Date.now(),
        })
        await ctx.db.insert('liveStrokes', {
          sessionId,
          guestId: gid,
          userColor: '#000',
          userName: gid,
          points: [{ x: 1, y: 2 }],
          brushColor: '#000',
          brushSize: 4,
          opacity: 1,
          lastUpdated: Date.now(),
        })
      }
    })

    expect(
      await t.withIdentity({ subject: 'claimer-clean' }).mutation(
        api.paintingSessions.claimGuestSession,
        { sessionId, guestKey: guestOwnerKey, guestId: myGuestId },
      ),
    ).toBe('claimed')

    const remaining = await t.run(async (ctx) => ({
      presence: await ctx.db
        .query('userPresence')
        .withIndex('by_session', (q) => q.eq('sessionId', sessionId))
        .collect(),
      live: await ctx.db
        .query('liveStrokes')
        .withIndex('by_session', (q) => q.eq('sessionId', sessionId))
        .collect(),
    }))
    expect(remaining.presence.map((r) => r.guestId)).toEqual([otherGuestId])
    expect(remaining.live.map((r) => r.guestId)).toEqual([otherGuestId])
  })
})

describe('session creation validation, PII suppression, eviction, purge fairness, and user prompts', () => {
  test('createSession validates dimensions, name, guestKey and avoids logging PII', async () => {
    const t = createTestBackend()
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const validGuestKey = 'g'.repeat(MIN_GUEST_KEY_LENGTH)

    // Invalid dimensions
    for (const [w, h] of [
      [MIN_CANVAS_DIMENSION - 1, 600],
      [800, MAX_CANVAS_DIMENSION + 1],
      [800.5, 600],
      [Number.NaN, 600],
    ]) {
      await expect(
        t.mutation(api.paintingSessions.createSession, {
          canvasWidth: w,
          canvasHeight: h,
          guestKey: validGuestKey,
        }),
      ).rejects.toThrow('Canvas dimensions')
    }

    // Oversized name
    await expect(
      t.mutation(api.paintingSessions.createSession, {
        name: 'n'.repeat(MAX_SESSION_NAME_LENGTH + 1),
        canvasWidth: 800,
        canvasHeight: 600,
        guestKey: validGuestKey,
      }),
    ).rejects.toThrow('too long')

    // Missing / weak / oversized guestKey for unauthenticated sessions
    for (const badGuestKey of [undefined, '', 'short-key', ' '.repeat(20), 'k'.repeat(MAX_GUEST_KEY_LENGTH + 1)]) {
      await expect(
        t.mutation(api.paintingSessions.createSession, {
          canvasWidth: 800,
          canvasHeight: 600,
          guestKey: badGuestKey,
        }),
      ).rejects.toThrow('valid guestKey')
    }

    // Valid guest session creation succeeds
    const guestSessionId = await t.mutation(api.paintingSessions.createSession, {
      name: 'Guest Painting',
      canvasWidth: 800,
      canvasHeight: 600,
      guestKey: validGuestKey,
    })
    expect((await t.run((ctx) => ctx.db.get(guestSessionId)))?.guestOwnerKey).toBe(validGuestKey)

    // Valid authenticated session creation does not log PII (email or subject)
    const authSessionId = await t
      .withIdentity({ subject: 'secret-auth-sub', email: 'private-user@example.com' })
      .mutation(api.paintingSessions.createSession, {
        name: 'Auth Painting',
        canvasWidth: 1024,
        canvasHeight: 768,
      })
    expect(authSessionId).toBeTruthy()
    const logged = JSON.stringify(logSpy.mock.calls)
    expect(logged).not.toContain('private-user@example.com')
    expect(logged).not.toContain('secret-auth-sub')

    // updateSessionName validates length and rejects blank names
    const asOwner = t.withIdentity({ subject: 'secret-auth-sub' })
    await expect(
      asOwner.mutation(api.paintingSessions.updateSessionName, {
        sessionId: authSessionId,
        name: '   ',
      }),
    ).rejects.toThrow('cannot be empty')
    await expect(
      asOwner.mutation(api.paintingSessions.updateSessionName, {
        sessionId: authSessionId,
        name: 'x'.repeat(MAX_SESSION_NAME_LENGTH + 1),
      }),
    ).rejects.toThrow('too long')
  })

  test('createUserWithWelcomeTokens is idempotent by authId', async () => {
    const t = createTestBackend()
    const result = await t.run(async (ctx) => {
      const firstId = await createUserWithWelcomeTokens(ctx, {
        authId: 'idempotent-auth',
        email: 'idem@example.com',
        name: 'Idem',
      })
      const secondId = await createUserWithWelcomeTokens(ctx, {
        authId: 'idempotent-auth',
        email: 'idem@example.com',
        name: 'Idem',
      })
      const users = await ctx.db
        .query('users')
        .withIndex('by_auth_id', (q) => q.eq('authId', 'idempotent-auth'))
        .collect()
      const txs = await ctx.db
        .query('tokenTransactions')
        .withIndex('by_user', (q) => q.eq('userId', firstId))
        .collect()
      return { firstId, secondId, userCount: users.length, txCount: txs.length }
    })
    expect(result.secondId).toBe(result.firstId)
    expect(result.userCount).toBe(1)
    expect(result.txCount).toBe(1)
  })

  test('purgeDeletedSessions breaks when storageBudget is exhausted so later sessions are not starved', async () => {
    vi.useFakeTimers()
    const t = createTestBackend()
    const expiredAt = Date.now() - DELETED_SESSION_GRACE_MS - 60_000

    const { heavyId, lightId } = await t.run(async (ctx) => {
      const heavyId = await ctx.db.insert('paintingSessions', {
        name: 'Heavy storage',
        isPublic: false,
        canvasWidth: 800,
        canvasHeight: 600,
        strokeCounter: 0,
        deletedAt: expiredAt - 1_000,
      })
      const lightId = await ctx.db.insert('paintingSessions', {
        name: 'Light storage',
        isPublic: false,
        canvasWidth: 800,
        canvasHeight: 600,
        strokeCounter: 0,
        deletedAt: expiredAt,
      })
      for (let i = 0; i < PURGE_STORAGE_DOCS_PER_RUN + 5; i++) {
        await ctx.db.insert('aiGeneratedImages', {
          sessionId: heavyId,
          imageUrl: `https://example.com/h-${i}.png`,
          width: 10,
          height: 10,
          x: 0,
          y: 0,
          scale: 1,
          rotation: 0,
          opacity: 1,
          layerOrder: i,
          createdAt: expiredAt,
        })
      }
      await ctx.db.insert('aiGeneratedImages', {
        sessionId: lightId,
        imageUrl: 'https://example.com/light.png',
        width: 10,
        height: 10,
        x: 0,
        y: 0,
        scale: 1,
        rotation: 0,
        opacity: 1,
        layerOrder: 0,
        createdAt: expiredAt,
      })
      return { heavyId, lightId }
    })

    // Run 1 exhausts storageBudget on heavyId and MUST break before bumping lightId's purgeTurn
    const run1 = await t.mutation(internal.paintingSessions.purgeDeletedSessions, {})
    expect(run1.rescheduled).toBe(true)
    const turns = await t.run(async (ctx) => ({
      heavyTurn: (await ctx.db.get(heavyId))?.purgeTurn,
      lightTurn: (await ctx.db.get(lightId))?.purgeTurn,
    }))
    expect(turns.lightTurn).toBeDefined()
    expect(turns.heavyTurn!).toBeGreaterThan(turns.lightTurn!)

    // Scheduled Run 2 serves lightId first and drains both
    await t.finishAllScheduledFunctions(vi.runAllTimers)
    expect(await t.run((ctx) => ctx.db.get(lightId))).toBeNull()
    expect(await t.run((ctx) => ctx.db.get(heavyId))).toBeNull()
  })

  test('deleteSession and restoreSession evict collaborators and reschedule when batch is full', async () => {
    vi.useFakeTimers()
    const ownerAuthId = 'evict-delete-owner'
    const { t, sessionId } = await seedSession({ ownerAuthId, editKey: 'evict-edit-key' })
    const asOwner = t.withIdentity({ subject: ownerAuthId })

    const ownerId = await t.run(async (ctx) =>
      (await ctx.db.query('users').withIndex('by_auth_id', (q) => q.eq('authId', ownerAuthId)).first())!._id,
    )

    // Seed owner presence + EVICT_BATCH + 15 collaborator presence rows + signal
    await t.run(async (ctx) => {
      const now = Date.now()
      await ctx.db.insert('userPresence', {
        sessionId,
        userId: ownerId,
        userColor: '#0f0',
        userName: 'Owner',
        cursorX: 0,
        cursorY: 0,
        isDrawing: false,
        currentTool: 'brush',
        lastSeen: now,
      })
      for (let i = 0; i < EVICT_BATCH + 15; i++) {
        await ctx.db.insert('userPresence', {
          sessionId,
          guestId: `collab-${i}`,
          userColor: '#f00',
          userName: `Collab ${i}`,
          cursorX: 0,
          cursorY: 0,
          isDrawing: false,
          currentTool: 'brush',
          lastSeen: now,
        })
      }
      await ctx.db.insert('webrtcSignals', {
        sessionId,
        fromPeerId: 'a',
        toPeerId: 'b',
        type: 'offer',
        data: { type: 'offer', sdp: 'v=0' },
        timestamp: now,
      })
    })

    await asOwner.mutation(api.paintingSessions.deleteSession, { sessionId })
    await t.finishAllScheduledFunctions(vi.runAllTimers)

    const afterDelete = await t.run(async (ctx) => ({
      presence: await ctx.db
        .query('userPresence')
        .withIndex('by_session', (q) => q.eq('sessionId', sessionId))
        .collect(),
      signals: await ctx.db
        .query('webrtcSignals')
        .withIndex('by_session_to', (q) => q.eq('sessionId', sessionId))
        .collect(),
    }))
    expect(afterDelete.presence.map((p) => p.userId)).toEqual([ownerId])
    expect(afterDelete.signals).toHaveLength(0)

    // Seed a stray collaborator row while deleted, then restore -> also evicted!
    await t.run(async (ctx) => {
      await ctx.db.insert('userPresence', {
        sessionId,
        guestId: 'stray-collab',
        userColor: '#f00',
        userName: 'Stray',
        cursorX: 0,
        cursorY: 0,
        isDrawing: false,
        currentTool: 'brush',
        lastSeen: Date.now(),
      })
    })
    expect(await asOwner.mutation(api.paintingSessions.restoreSession, { sessionId })).toBe('restored')
    const afterRestore = await t.run((ctx) =>
      ctx.db
        .query('userPresence')
        .withIndex('by_session', (q) => q.eq('sessionId', sessionId))
        .collect(),
    )
    expect(afterRestore.map((p) => p.userId)).toEqual([ownerId])
  })

  test('userPrompts trims/rejects blank prompts, caps at 200, clamps limit to [1, 100], and batches clearUserPrompts', async () => {
    vi.useFakeTimers()
    const t = createTestBackend()
    const authId = 'prompt-user'
    const userId = await t.run((ctx) =>
      ctx.db.insert('users', { authId, email: 'prompts@example.com' }),
    )
    const asUser = t.withIdentity({ subject: authId })

    await expect(asUser.mutation(api.userPrompts.addUserPrompt, { prompt: '   ' })).rejects.toThrow(
      'cannot be empty',
    )

    // Trimming deduplicates whitespace-padded prompts
    await asUser.mutation(api.userPrompts.addUserPrompt, { prompt: '  sunset sky  ' })
    await asUser.mutation(api.userPrompts.addUserPrompt, { prompt: 'sunset sky' })
    const single = await asUser.query(api.userPrompts.getUserPrompts, {})
    expect(single).toHaveLength(1)
    expect(single[0]).toMatchObject({ prompt: 'sunset sky', usageCount: 2 })

    // Seed MAX_USER_PROMPTS rows and add one more -> evicts oldest so count stays <= MAX_USER_PROMPTS
    await t.run(async (ctx) => {
      for (let i = 0; i < MAX_USER_PROMPTS; i++) {
        await ctx.db.insert('userPrompts', {
          userId,
          prompt: `seeded-${i}`,
          usageCount: 1,
          lastUsed: 1000 + i,
          createdAt: 1000 + i,
        })
      }
    })
    await asUser.mutation(api.userPrompts.addUserPrompt, { prompt: 'newest-prompt' })
    const allCount = await t.run(async (ctx) =>
      (await ctx.db.query('userPrompts').withIndex('by_user', (q) => q.eq('userId', userId)).collect()).length,
    )
    expect(allCount).toBe(MAX_USER_PROMPTS)

    // Clamping getUserPrompts limit to integer [1, 100]
    expect(await asUser.query(api.userPrompts.getUserPrompts, { limit: 0 })).toHaveLength(1)
    expect(await asUser.query(api.userPrompts.getUserPrompts, { limit: -10 })).toHaveLength(1)
    expect(await asUser.query(api.userPrompts.getUserPrompts, { limit: 500 })).toHaveLength(100)
    expect(await asUser.query(api.userPrompts.getUserPrompts, { limit: 5.9 })).toHaveLength(5)
    expect(await asUser.query(api.userPrompts.getUserPrompts, { limit: Number.NaN })).toHaveLength(20)

    // Seed 25 extra rows (225 total) and verify clearUserPrompts drains via scheduled batch
    await t.run(async (ctx) => {
      for (let i = 0; i < 25; i++) {
        await ctx.db.insert('userPrompts', {
          userId,
          prompt: `extra-${i}`,
          usageCount: 1,
          lastUsed: 5000 + i,
          createdAt: 5000 + i,
        })
      }
    })
    const cleared = await asUser.mutation(api.userPrompts.clearUserPrompts, {})
    expect(cleared).toEqual({ deleted: 200 })
    await t.finishAllScheduledFunctions(vi.runAllTimers)
    const afterClear = await t.run((ctx) =>
      ctx.db.query('userPrompts').withIndex('by_user', (q) => q.eq('userId', userId)).collect(),
    )
    expect(afterClear).toHaveLength(0)
  })
})
