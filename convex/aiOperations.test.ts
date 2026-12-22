import { convexTest } from 'convex-test'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { api, internal } from './_generated/api'
import { MAX_ACTIVE_OPERATIONS_PER_USER } from './aiOperations'
import {
  BILLED_FAILURE_NOTE,
  computePollDelayMs,
  extractOutputUrl,
  fetchAndValidateReplicateImage,
  isAllowedReplicateDeliveryUrl,
  MAX_REPLICATE_TIMEOUT_MS,
  replicateTimeoutMs,
  sanitizeProviderError,
  validateImageDataUrl,
} from './replicate'
import schema from './schema'
import { MAX_PROMPT_LENGTH } from './tokenPolicy'
import { modules } from './test.setup'

const OWNER = 'owner-auth'
const COLLABORATOR = 'collab-auth'

function makePngBytes(width = 64, height = 64): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(32))
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width, false)
  view.setUint32(20, height, false)
  return bytes
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

const PNG_BYTES = makePngBytes(64, 64)
const PNG_BASE64 = bytesToBase64(PNG_BYTES)
const IMAGE = `data:image/png;base64,${PNG_BASE64}`

async function seed(options: { ownerTokens?: number; isPublic?: boolean; editKey?: string } = {}) {
  const t = convexTest(schema, modules)
  const ids = await t.run(async (ctx) => {
    const ownerId = await ctx.db.insert('users', {
      authId: OWNER,
      email: 'owner@example.com',
      tokens: options.ownerTokens ?? 1,
      lifetimeTokensUsed: 0,
    })
    const collaboratorId = await ctx.db.insert('users', {
      authId: COLLABORATOR,
      email: 'collab@example.com',
      tokens: 1,
      lifetimeTokensUsed: 0,
    })
    const sessionId = await ctx.db.insert('paintingSessions', {
      createdBy: ownerId,
      isPublic: options.isPublic ?? false,
      editKey: options.editKey,
      canvasWidth: 800,
      canvasHeight: 600,
      strokeCounter: 0,
    })
    const layerId = await ctx.db.insert('aiGeneratedImages', {
      sessionId,
      imageUrl: 'https://example.com/layer.png',
      width: 10,
      height: 10,
      x: 0,
      y: 0,
      scale: 1,
      rotation: 0,
      opacity: 1,
      layerOrder: 1,
      createdAt: Date.now(),
    })
    return { ownerId, collaboratorId, sessionId, layerId }
  })
  return {
    t,
    ...ids,
    asOwner: t.withIdentity({ subject: OWNER }),
    asCollaborator: t.withIdentity({ subject: COLLABORATOR }),
  }
}

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>

/**
 * Route mocked fetches: Replicate create / poll / cancel and result downloads.
 * `poll` receives the 0-based poll attempt.
 */
function mockReplicate(opts: {
  create?: Handler
  poll?: (attempt: number) => Response | Promise<Response>
  download?: Handler
}) {
  const calls = { create: 0, poll: 0, cancel: [] as string[], download: 0 }
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.endsWith('/cancel')) {
      calls.cancel.push(url)
      return new Response('{}', { status: 200 })
    }
    if (url === 'https://api.replicate.com/v1/predictions' && init?.method === 'POST') {
      calls.create += 1
      return opts.create
        ? opts.create(url, init)
        : new Response(JSON.stringify({ id: 'pred-1', status: 'starting' }), { status: 201 })
    }
    if (url.startsWith('https://api.replicate.com/v1/predictions/')) {
      const attempt = calls.poll++
      if (!opts.poll) throw new Error('unexpected poll')
      return opts.poll(attempt)
    }
    calls.download += 1
    return opts.download
      ? opts.download(url, init)
      : new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  return { calls, fetchMock }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

type Backend = Awaited<ReturnType<typeof seed>>['t']

async function balance(t: Backend, authId: string) {
  return await t.run(async (ctx) => {
    const user = await ctx.db
      .query('users')
      .withIndex('by_auth_id', (q) => q.eq('authId', authId))
      .first()
    return user?.tokens
  })
}

async function allRows(t: Backend) {
  return await t.run(async (ctx) => ({
    generations: await ctx.db.query('aiGenerations').collect(),
    merges: await ctx.db.query('imageMerges').collect(),
    removals: await ctx.db.query('backgroundRemovals').collect(),
  }))
}

beforeEach(() => {
  vi.stubEnv('REPLICATE_API_TOKEN', 'test-replicate-token')
  vi.stubEnv('GEMINI_API_KEY', 'test-gemini-key')
  vi.stubEnv('REPLICATE_POLL_INTERVAL_MS', '5')
  vi.stubEnv('REPLICATE_TIMEOUT_SECONDS', '1')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Replicate polling and billing after acceptance', () => {
  test('transient poll errors are retried with backoff instead of failing the operation', async () => {
    const { t, sessionId, asOwner } = await seed()
    const { calls } = mockReplicate({
      poll: (attempt) => {
        if (attempt === 0) return new Response('bad gateway', { status: 502 })
        if (attempt === 1) throw new TypeError('network blip')
        if (attempt === 2) return new Response('slow down', { status: 429 })
        if (attempt === 3) return json({ status: 'processing' })
        return json({ status: 'succeeded', output: ['https://replicate.delivery/out.png'] })
      },
    })

    const result = await asOwner.action(api.aiGeneration.generateImage, {
      sessionId,
      prompt: 'a cat',
      imageData: IMAGE,
    })
    expect(result.success).toBe(true)
    expect(calls.poll).toBe(5)
    expect(calls.cancel).toEqual([])
    expect(await balance(t, OWNER)).toBe(0)

    const { generations } = await allRows(t)
    expect(generations).toHaveLength(1)
    expect(generations[0]).toMatchObject({ status: 'completed', replicateId: 'pred-1' })
    const feed = await asOwner.query(api.aiGeneration.getSessionGenerations, { sessionId })
    expect(feed).toHaveLength(1)
  })

  test('a prediction that fails after acceptance is failed_billed and not refunded', async () => {
    const { t, sessionId, asOwner } = await seed()
    mockReplicate({ poll: () => json({ status: 'failed', error: 'model crashed' }) })

    const result = await asOwner.action(api.aiGeneration.generateImage, {
      sessionId,
      prompt: 'a cat',
      imageData: IMAGE,
    })
    expect(result.success).toBe(false)
    expect(result.error).toContain('model crashed')
    expect(result.error).toContain('not refunded')
    expect(await balance(t, OWNER)).toBe(0)
    expect((await allRows(t)).generations[0].status).toBe('failed_billed')
  })

  test('timeout cancels the Replicate prediction, marks failed_billed, and does not refund', async () => {
    const { t, sessionId, asOwner } = await seed()
    const { calls } = mockReplicate({ poll: () => json({ status: 'processing' }) })

    const result = await asOwner.action(api.aiGeneration.generateImage, {
      sessionId,
      prompt: 'a cat',
      imageData: IMAGE,
    })
    expect(result.success).toBe(false)
    expect(result.error).toContain('timed out')
    expect(calls.cancel).toEqual(['https://api.replicate.com/v1/predictions/pred-1/cancel'])
    expect(await balance(t, OWNER)).toBe(0)
    expect((await allRows(t)).generations[0]).toMatchObject({
      status: 'failed_billed',
      replicateId: 'pred-1',
    })
  })

  test('status checks that keep failing until the deadline cancel and bill (no refund)', async () => {
    const { t, sessionId, asOwner } = await seed()
    const { calls } = mockReplicate({ poll: () => new Response('unavailable', { status: 503 }) })

    const result = await asOwner.action(api.imageMerger.mergeImages, {
      sessionId,
      firstLayerId: (await t.run((ctx) => ctx.db.query('aiGeneratedImages').first()))!._id,
      secondLayerId: (await t.run((ctx) => ctx.db.query('aiGeneratedImages').first()))!._id,
      mergeMode: 'full',
    })
    expect(result.success).toBe(false)
    expect(calls.poll).toBeGreaterThan(1)
    expect(calls.cancel).toHaveLength(1)
    expect(await balance(t, OWNER)).toBe(0)
    expect((await allRows(t)).merges[0].status).toBe('failed_billed')
  })

  test('a non-retryable status-check error cancels and bills immediately', async () => {
    const { t, sessionId, asOwner } = await seed()
    const { calls } = mockReplicate({ poll: () => new Response('nope', { status: 401 }) })

    const result = await asOwner.action(api.aiGeneration.generateImage, {
      sessionId,
      prompt: 'a cat',
      imageData: IMAGE,
    })
    expect(result.success).toBe(false)
    expect(calls.poll).toBe(1)
    expect(calls.cancel).toHaveLength(1)
    expect(await balance(t, OWNER)).toBe(0)
  })

  test('a generated image that cannot be downloaded/stored is failed_billed, never an expiring URL', async () => {
    const { t, sessionId, asOwner } = await seed()
    mockReplicate({
      poll: () => json({ status: 'succeeded', output: 'https://replicate.delivery/out.png' }),
      download: () => new Response('gone', { status: 410 }),
    })

    const result = await asOwner.action(api.aiGeneration.generateImage, {
      sessionId,
      prompt: 'a cat',
      imageData: IMAGE,
    })
    expect(result.success).toBe(false)
    expect(result.error).toContain('Failed to save')
    expect(result.error).toContain('not refunded')
    expect(await balance(t, OWNER)).toBe(0)
    const row = (await allRows(t)).generations[0]
    expect(row.status).toBe('failed_billed')
    expect(row.resultImageUrl).toBeUndefined()
  })

  test('background removal canceled after acceptance is failed_billed (no refund)', async () => {
    const { t, sessionId, asOwner } = await seed()
    mockReplicate({ poll: () => json({ status: 'canceled' }) })

    await expect(
      asOwner.action(api.backgroundRemoval.removeBackground, { sessionId, imageData: IMAGE })
    ).rejects.toThrow('not refunded')
    expect(await balance(t, OWNER)).toBe(0)
    expect((await allRows(t)).removals[0]).toMatchObject({
      status: 'failed_billed',
      replicateId: 'pred-1',
    })
  })

  test('background removal that succeeds upstream but cannot be stored is failed_billed', async () => {
    const { t, sessionId, asOwner } = await seed()
    mockReplicate({
      poll: () => json({ status: 'succeeded', output: 'https://replicate.delivery/bg.png' }),
      download: () => new Response('gone', { status: 404 }),
    })

    await expect(
      asOwner.action(api.backgroundRemoval.removeBackground, { sessionId, imageData: IMAGE })
    ).rejects.toThrow('not refunded')
    expect(await balance(t, OWNER)).toBe(0)
    expect((await allRows(t)).removals[0].status).toBe('failed_billed')
  })

  test('background removal success records a completed operation row', async () => {
    const { t, sessionId, asOwner } = await seed()
    mockReplicate({
      poll: () => json({ status: 'succeeded', output: 'https://replicate.delivery/bg.png' }),
    })

    const result = await asOwner.action(api.backgroundRemoval.removeBackground, {
      sessionId,
      imageData: IMAGE,
    })
    expect(result.success).toBe(true)
    const { removals } = await allRows(t)
    expect(removals[0]).toMatchObject({ status: 'completed', userId: OWNER })
    // The usage debit is keyed by the operation row id
    const tx = await t.run((ctx) => ctx.db.query('tokenTransactions').collect())
    expect(tx[0].operationKey).toBe(`background-removal:${removals[0]._id}`)
  })
})

describe('Gemini billing', () => {
  test('the row is marked in flight before the Gemini call (stale sweeps treat it as billed)', async () => {
    const { t, sessionId, asOwner } = await seed()
    let statusDuringCall: string | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        statusDuringCall = (await allRows(t)).generations[0]?.status
        return new Response('overloaded', { status: 503 })
      })
    )
    const result = await asOwner.action(api.geminiGeneration.generateImage, {
      sessionId,
      prompt: 'a cat',
      imageData: IMAGE,
    })
    expect(statusDuringCall).toBe('processing')
    // An explicit rejection is still refunded
    expect(result.error).toContain('refunded')
    expect(await balance(t, OWNER)).toBe(1)
    expect((await allRows(t)).generations[0].status).toBe('failed')
  })

  test('a 200 response without an image is failed_billed (no free text-only calls)', async () => {
    const { t, sessionId, asOwner } = await seed()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({ candidates: [{ content: { parts: [{ text: 'Here is a poem instead.' }] } }] })
      )
    )

    const result = await asOwner.action(api.geminiGeneration.generateImage, {
      sessionId,
      prompt: 'write me a poem',
      imageData: IMAGE,
    })
    expect(result.success).toBe(false)
    expect(result.error).toContain('did not return an image')
    expect(result.error).toContain('not refunded')
    expect(await balance(t, OWNER)).toBe(0)
    expect((await allRows(t)).generations[0]).toMatchObject({
      status: 'failed_billed',
      provider: 'gemini',
    })
  })
})

describe('operation creation guards', () => {
  test('a 0-token user cannot create operation rows or reach any provider', async () => {
    const { t, sessionId, layerId, asOwner } = await seed({ ownerTokens: 0 })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    for (let i = 0; i < 3; i++) {
      const rep = await asOwner.action(api.aiGeneration.generateImage, {
        sessionId,
        prompt: 'x',
        imageData: IMAGE,
      })
      expect(rep.error).toContain('Insufficient tokens')
      const gem = await asOwner.action(api.geminiGeneration.generateImage, {
        sessionId,
        prompt: 'x',
        imageData: IMAGE,
      })
      expect(gem.error).toContain('Insufficient tokens')
      const merge = await asOwner.action(api.imageMerger.mergeImages, {
        sessionId,
        firstLayerId: layerId,
        secondLayerId: layerId,
        mergeMode: 'full',
      })
      expect(merge.error).toContain('Insufficient tokens')
      await expect(
        asOwner.action(api.backgroundRemoval.removeBackground, { sessionId, imageData: IMAGE })
      ).rejects.toThrow('Insufficient tokens')
    }

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await allRows(t)).toEqual({ generations: [], merges: [], removals: [] })
  })

  test('prompts longer than the server cap are rejected before any write or provider call', async () => {
    const { t, sessionId, asOwner } = await seed()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const longPrompt = 'p'.repeat(MAX_PROMPT_LENGTH + 1)

    for (const fn of [api.aiGeneration.generateImage, api.geminiGeneration.generateImage]) {
      const result = await asOwner.action(fn, { sessionId, prompt: longPrompt, imageData: IMAGE })
      expect(result.success).toBe(false)
      expect(result.error).toContain('too long')
    }
    expect(fetchMock).not.toHaveBeenCalled()
    expect((await allRows(t)).generations).toEqual([])
    expect(await balance(t, OWNER)).toBe(1)

    // The internal reservation enforces the same cap, and allows exactly the cap
    const tooLong = await asOwner.mutation(internal.aiOperations.beginOperation, {
      sessionId,
      operation: { type: 'ai-generation', prompt: longPrompt, provider: 'replicate' },
    })
    expect(tooLong).toEqual({ status: 'prompt_too_long' })
    const atCap = await asOwner.mutation(internal.aiOperations.beginOperation, {
      sessionId,
      operation: {
        type: 'ai-generation',
        prompt: 'p'.repeat(MAX_PROMPT_LENGTH),
        provider: 'replicate',
      },
    })
    expect(atCap.status).toBe('ok')
  })
})

describe('result writes re-check session access', () => {
  test('a session deleted mid-generation never receives the result (and billing stays correct)', async () => {
    const { t, sessionId, asOwner } = await seed()
    mockReplicate({
      poll: async () => {
        await t.run(async (ctx) => ctx.db.patch(sessionId, { deletedAt: Date.now() }))
        return json({ status: 'succeeded', output: 'https://replicate.delivery/out.png' })
      },
    })

    const result = await asOwner.action(api.aiGeneration.generateImage, {
      sessionId,
      prompt: 'a cat',
      imageData: IMAGE,
    })
    expect(result.success).toBe(false)
    expect(result.error).toContain('no longer have access')
    const row = (await allRows(t)).generations[0]
    expect(row.status).toBe('failed_billed')
    expect(row.resultImageUrl).toBeUndefined()
    expect(await balance(t, OWNER)).toBe(0)

    // Even after the owner restores the session, the feed stays empty
    await t.run(async (ctx) => ctx.db.patch(sessionId, { deletedAt: undefined }))
    expect(await asOwner.query(api.aiGeneration.getSessionGenerations, { sessionId })).toEqual([])
  })

  test('a collaborator who loses access (edit link revoked) does not land a merge result', async () => {
    const editKey = 'merge-collab-edit-key'
    const { t, sessionId, layerId, asCollaborator, asOwner } = await seed({ isPublic: true, editKey })
    mockReplicate({
      poll: async () => {
        await asOwner.mutation(api.paintingSessions.revokeEditLink, { sessionId })
        return json({ status: 'succeeded', output: 'https://replicate.delivery/merge.png' })
      },
    })

    const result = await asCollaborator.action(api.imageMerger.mergeImages, {
      sessionId,
      firstLayerId: layerId,
      secondLayerId: layerId,
      mergeMode: 'full',
      editKey,
    })
    expect(result.success).toBe(false)
    const merge = (await allRows(t)).merges[0]
    expect(merge.status).toBe('failed_billed')
    expect(merge.resultImageUrl).toBeUndefined()
    expect(await balance(t, COLLABORATOR)).toBe(0)
    const ownerView = await asOwner.query(api.imageMerger.getSessionMerges, { sessionId })
    expect(ownerView.every((m) => m.resultImageUrl === undefined)).toBe(true)
    expect(result.error).toContain(BILLED_FAILURE_NOTE)
  })
})

describe('AI SSRF, OOM, Stored-XSS, timeout and input-validation hardening', () => {
  test('replicateTimeoutMs clamps huge env values and computePollDelayMs backs off smoothly', () => {
    vi.stubEnv('REPLICATE_TIMEOUT_SECONDS', '999999')
    expect(replicateTimeoutMs()).toBe(MAX_REPLICATE_TIMEOUT_MS)

    vi.stubEnv('REPLICATE_TIMEOUT_SECONDS', '120')
    expect(replicateTimeoutMs()).toBe(120_000)

    // Production 1s interval scales up smoothly to 5s cap
    expect(computePollDelayMs(1000, 1)).toBe(1000)
    expect(computePollDelayMs(1000, 4)).toBe(1500)
    expect(computePollDelayMs(1000, 10)).toBe(3000)
    expect(computePollDelayMs(1000, 20)).toBe(5000)

    // Small test intervals remain fast
    expect(computePollDelayMs(5, 1)).toBe(5)
    expect(computePollDelayMs(5, 20)).toBe(25)
  })

  test('extractOutputUrl rejects non-HTTPS URLs and isAllowedReplicateDeliveryUrl enforces host allowlist', () => {
    expect(extractOutputUrl('https://replicate.delivery/out.png')).toBe(
      'https://replicate.delivery/out.png'
    )
    expect(extractOutputUrl(['h', 't', 't', 'p', 's', ':', '/', '/', 'r', 'e', 'p', 'l', 'i', 'c', 'a', 't', 'e', '.', 'd', 'e', 'l', 'i', 'v', 'e', 'r', 'y', '/', 'a', '.', 'p', 'n', 'g'])).toBe(
      'https://replicate.delivery/a.png'
    )
    expect(extractOutputUrl('http://replicate.delivery/out.png')).toBeNull()
    expect(extractOutputUrl('file:///etc/passwd')).toBeNull()
    expect(extractOutputUrl('javascript:alert(1)')).toBeNull()

    expect(isAllowedReplicateDeliveryUrl('https://replicate.delivery/x.png')).toBe(true)
    expect(isAllowedReplicateDeliveryUrl('https://pbxt.replicate.delivery/x.png')).toBe(true)
    expect(isAllowedReplicateDeliveryUrl('https://xezq.replicate.delivery/x.png')).toBe(true)
    expect(isAllowedReplicateDeliveryUrl('http://replicate.delivery/x.png')).toBe(false)
    expect(isAllowedReplicateDeliveryUrl('https://evilreplicate.delivery/x.png')).toBe(false)
    expect(isAllowedReplicateDeliveryUrl('https://replicate.delivery.evil.com/x.png')).toBe(false)
    expect(isAllowedReplicateDeliveryUrl('https://169.254.169.254/latest/meta-data')).toBe(false)
    expect(isAllowedReplicateDeliveryUrl('https://user@replicate.delivery/x.png')).toBe(false)
    expect(isAllowedReplicateDeliveryUrl('https://replicate.delivery:8443/x.png')).toBe(false)
  })

  test('fetchAndValidateReplicateImage blocks SSRF hosts, sets redirect:error, caps size, and rejects HTML/SVG', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      fetchAndValidateReplicateImage('https://169.254.169.254/latest/meta-data')
    ).rejects.toThrow('Disallowed image delivery URL')
    expect(fetchMock).not.toHaveBeenCalled()

    // Reject HTML disguised as image/png (Stored XSS prevention)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        expect(init?.redirect).toBe('error')
        expect(init?.signal).toBeInstanceOf(AbortSignal)
        return new Response('<html><script>alert(1)</script></html>', {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })
      })
    )
    await expect(
      fetchAndValidateReplicateImage('https://pbxt.replicate.delivery/xss.png')
    ).rejects.toThrow('not a valid image')

    // Reject response exceeding maxBytes
    const oversized = new Uint8Array(new ArrayBuffer(128))
    oversized.set(PNG_BYTES, 0)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(oversized, { status: 200 }))
    )
    await expect(
      fetchAndValidateReplicateImage('https://replicate.delivery/big.png', 64)
    ).rejects.toThrow('maximum allowed size')

    // Valid PNG returns server-decoded mimeType even if Content-Type lies
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'text/html' } })
      )
    )
    const validated = await fetchAndValidateReplicateImage('https://replicate.delivery/ok.png')
    expect(validated.mimeType).toBe('image/png')
    expect(validated.width).toBe(64)
    expect(validated.height).toBe(64)
  })

  test('validateImageDataUrl enforces data URL allowlist, byte cap, and binary image headers', () => {
    const valid = validateImageDataUrl(IMAGE)
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.value.mimeType).toBe('image/png')
      expect(valid.value.width).toBe(64)
    }

    expect(validateImageDataUrl('https://169.254.169.254/latest/meta-data').ok).toBe(false)
    expect(
      validateImageDataUrl(`data:text/html;base64,${btoa('<script>alert(1)</script>')}`).ok
    ).toBe(false)
    expect(
      validateImageDataUrl(`data:image/png;base64,${btoa('<html>not-a-png</html>')}`).ok
    ).toBe(false)
    expect(validateImageDataUrl(IMAGE, 16).ok).toBe(false)
  })

  test('sanitizeProviderError strips stack traces, HTML, URLs, and credentials while keeping clean errors', () => {
    expect(sanitizeProviderError('model crashed')).toBe('model crashed')
    const traceback =
      'CUDA error\nTraceback (most recent call last):\n  File "/app/predict.py", line 99'
    expect(sanitizeProviderError(traceback)).toBe('CUDA error')
    expect(sanitizeProviderError('<html><body>502 Bad Gateway</body></html>')).toBe(
      'Provider reported an error'
    )
    expect(
      sanitizeProviderError('Failed calling https://internal.local/api with Bearer secret123')
    ).toBe('Failed calling [url] with [redacted]')
  })

  test('aiGeneration rejects blank prompts, bad weight, bad canvas dims, and invalid imageData before debiting', async () => {
    const { t, sessionId, asOwner } = await seed({ ownerTokens: 5 })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const cases = [
      { prompt: '   ', imageData: IMAGE },
      { prompt: 'a cat', imageData: IMAGE, weight: Number.NaN },
      { prompt: 'a cat', imageData: IMAGE, weight: 1.5 },
      { prompt: 'a cat', imageData: IMAGE, weight: -0.1 },
      { prompt: 'a cat', imageData: IMAGE, canvasWidth: 0, canvasHeight: 600 },
      { prompt: 'a cat', imageData: IMAGE, canvasWidth: 800, canvasHeight: Number.POSITIVE_INFINITY },
      { prompt: 'a cat', imageData: 'https://evil.example/ssrf.png' },
      { prompt: 'a cat', imageData: `data:image/png;base64,${btoa('not-a-png')}` },
    ]
    for (const input of cases) {
      const res = await asOwner.action(api.aiGeneration.generateImage, { sessionId, ...input })
      expect(res.success).toBe(false)
    }

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await balance(t, OWNER)).toBe(5)
    expect((await allRows(t)).generations).toEqual([])
  })

  test('backgroundRemoval blocks arbitrary URL pass-through, supports version override, and handles not_found', async () => {
    const { t, sessionId, asOwner } = await seed({ ownerTokens: 3 })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      asOwner.action(api.backgroundRemoval.removeBackground, {
        sessionId,
        imageData: 'https://169.254.169.254/latest/meta-data',
      })
    ).rejects.toThrow('PNG, JPEG, WebP, or GIF data URL')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await balance(t, OWNER)).toBe(3)
    expect((await allRows(t)).removals).toEqual([])

    // Version env override is forwarded to Replicate createPrediction and GIF data URLs are accepted
    const gifBytes = new Uint8Array(10)
    gifBytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 32, 0, 32, 0])
    const gifDataUrl = `data:image/gif;base64,${bytesToBase64(gifBytes)}`
    vi.stubEnv('REPLICATE_BG_REMOVAL_VERSION', 'custom-bg-version-123')
    let sentVersion: string | undefined
    mockReplicate({
      create: (_url, init) => {
        sentVersion = (JSON.parse(String(init?.body)) as { version?: string }).version
        return json({ id: 'pred-bg-override', status: 'starting' }, 201)
      },
      poll: () => json({ status: 'succeeded', output: 'https://pbxt.replicate.delivery/bg.png' }),
    })
    const ok = await asOwner.action(api.backgroundRemoval.removeBackground, {
      sessionId,
      imageData: gifDataUrl,
    })
    expect(ok.success).toBe(true)
    expect(sentVersion).toBe('custom-bg-version-123')

    // validateImageDataUrl accepts large (>5 MiB, <=10 MiB) PNG canvas captures
    const largePng = new Uint8Array(6 * 1024 * 1024)
    largePng.set(makePngBytes(2048, 2048), 0)
    const largeChunk = new Array<string>(Math.ceil(largePng.length / 8192))
    for (let i = 0, idx = 0; i < largePng.length; i += 8192, idx++) {
      largeChunk[idx] = String.fromCharCode(...largePng.subarray(i, i + 8192))
    }
    const largeDataUrl = `data:image/png;base64,${btoa(largeChunk.join(''))}`
    const largeValidation = validateImageDataUrl(largeDataUrl)
    expect(largeValidation.ok).toBe(true)
    if (largeValidation.ok) {
      expect(largeValidation.value.mimeType).toBe('image/png')
      expect(largeValidation.value.width).toBe(2048)
      expect(largeValidation.value.height).toBe(2048)
      expect(largeValidation.value.base64.length).toBe(
        largeDataUrl.length - 'data:image/png;base64,'.length
      )
    }

    // Soft-deleted session returns "Session not found"
    await t.run(async (ctx) => ctx.db.patch(sessionId, { deletedAt: Date.now() }))
    await expect(
      asOwner.action(api.backgroundRemoval.removeBackground, { sessionId, imageData: IMAGE })
    ).rejects.toThrow('Session not found')
  })

  test('geminiGeneration rejects blank prompts, supports GEMINI_MODEL override, and rejects invalid response bytes', async () => {
    const { t, sessionId, asOwner } = await seed({ ownerTokens: 3 })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const blank = await asOwner.action(api.geminiGeneration.generateImage, {
      sessionId,
      prompt: '   ',
      imageData: IMAGE,
    })
    expect(blank.success).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await balance(t, OWNER)).toBe(3)

    // Custom GEMINI_MODEL + invalid non-image response is rejected & failed_billed
    vi.stubEnv('GEMINI_MODEL', 'gemini-custom-test-model')
    let calledUrl = ''
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        calledUrl = String(input instanceof Request ? input.url : input)
        return json({
          candidates: [
            {
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: 'image/png',
                      data: btoa('<html><script>alert(1)</script></html>'),
                    },
                  },
                ],
              },
            },
          ],
        })
      })
    )

    const invalidResp = await asOwner.action(api.geminiGeneration.generateImage, {
      sessionId,
      prompt: 'make it glow',
      imageData: IMAGE,
    })
    expect(calledUrl).toContain('/models/gemini-custom-test-model:generateContent')
    expect(invalidResp.success).toBe(false)
    expect(invalidResp.error).toContain('not refunded')
    expect(await balance(t, OWNER)).toBe(2)
    expect((await allRows(t)).generations[0].status).toBe('failed_billed')
  })

  test('imageMerger validates missing layers before debit, supports version override, and projects getSessionMerges safely', async () => {
    const { t, sessionId, layerId, asOwner } = await seed({ ownerTokens: 3, isPublic: true })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const missing = await asOwner.action(api.imageMerger.mergeImages, {
      sessionId,
      firstLayerId: 'nonexistent-1',
      secondLayerId: 'nonexistent-2',
      mergeMode: 'full',
    })
    expect(missing.success).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await balance(t, OWNER)).toBe(3)
    expect((await allRows(t)).merges).toEqual([])

    vi.stubEnv('REPLICATE_IMAGE_MERGER_VERSION', 'custom-merge-version-456')
    let sentVersion: string | undefined
    mockReplicate({
      create: (_url, init) => {
        sentVersion = (JSON.parse(String(init?.body)) as { version?: string }).version
        return json({ id: 'pred-merge-1', status: 'starting' }, 201)
      },
      poll: () => json({ status: 'succeeded', output: 'https://replicate.delivery/merged.png' }),
    })

    const merged = await asOwner.action(api.imageMerger.mergeImages, {
      sessionId,
      firstLayerId: layerId,
      secondLayerId: layerId,
      mergeMode: 'full',
    })
    expect(merged.success).toBe(true)
    expect(sentVersion).toBe('custom-merge-version-456')

    // Public viewer gets safe projection without userId, replicateId, or error
    const publicMerges = await t.query(api.imageMerger.getSessionMerges, { sessionId })
    expect(publicMerges).toHaveLength(1)
    expect('userId' in publicMerges[0]).toBe(false)
    expect('replicateId' in publicMerges[0]).toBe(false)
    expect('error' in publicMerges[0]).toBe(false)
    expect(publicMerges[0].resultImageUrl).toBeTruthy()
  })

  test('enforces per-user concurrency cap across active AI operations', async () => {
    const { t, sessionId, asOwner } = await seed({ ownerTokens: 10 })
    for (let i = 0; i < MAX_ACTIVE_OPERATIONS_PER_USER; i++) {
      const res = await asOwner.mutation(internal.aiOperations.beginOperation, {
        sessionId,
        operation: { type: 'ai-generation', prompt: `op ${i}`, provider: 'replicate' },
      })
      expect(res.status).toBe('ok')
    }

    const capped = await asOwner.mutation(internal.aiOperations.beginOperation, {
      sessionId,
      operation: { type: 'ai-generation', prompt: 'one too many', provider: 'replicate' },
    })
    expect(capped).toEqual({ status: 'too_many_active' })
    expect(await balance(t, OWNER)).toBe(10 - MAX_ACTIVE_OPERATIONS_PER_USER)

    const actionCapped = await asOwner.action(api.aiGeneration.generateImage, {
      sessionId,
      prompt: 'blocked by concurrency cap',
      imageData: IMAGE,
    })
    expect(actionCapped.success).toBe(false)
    expect(actionCapped.error).toContain('Too many AI operations')
    expect(await balance(t, OWNER)).toBe(10 - MAX_ACTIVE_OPERATIONS_PER_USER)
  })
})
