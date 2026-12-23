import { describe, expect, it, vi } from 'vitest'
import {
  BodyReadTimeoutError,
  BodyTooLargeError,
  buildSafeCallbackURL,
  createAuthProxyHandler,
  hostsFromConfig,
  isTrustedForwardedHost,
  parseHost,
  readBodyWithLimit,
  resolveForwardedOrigin,
} from './authProxy'

describe('parseHost', () => {
  it('normalizes case, trailing dots, ports and lists', () => {
    expect(parseHost('App.WePaint.AI')).toEqual({
      host: 'app.wepaint.ai',
      hostname: 'app.wepaint.ai',
      port: null,
    })
    expect(parseHost('app.wepaint.ai.')?.host).toBe('app.wepaint.ai')
    expect(parseHost('localhost:3000')).toEqual({
      host: 'localhost:3000',
      hostname: 'localhost',
      port: '3000',
    })
    expect(parseHost(' app.wepaint.ai , evil.com')?.host).toBe('app.wepaint.ai')
    expect(parseHost('[::1]:3000')?.hostname).toBe('[::1]')
  })

  it('rejects malformed values', () => {
    for (const bad of [
      null,
      '',
      'app.wepaint.ai/evil',
      'user@app.wepaint.ai',
      'app.wepaint.ai:99999',
      'app.wepaint.ai:',
      'app..wepaint.ai',
      '-app.wepaint.ai',
      'app.wepaint.ai\r\nx: y',
    ]) {
      expect(parseHost(bad)).toBeNull()
    }
  })
})

describe('isTrustedForwardedHost', () => {
  it('accepts the canonical public host and preview patterns', () => {
    for (const host of [
      'app.wepaint.ai',
      'APP.WEPAINT.AI',
      'preview-pr-101.wepaint.ai',
      'preview-auth-3.wepaint.ai',
      'app.wepaint.ai, attacker.example',
    ]) {
      expect(isTrustedForwardedHost(host), host).toBe(true)
    }
  })

  it('rejects apex/www redirect domains, look-alikes and unanchored matches', () => {
    for (const host of [
      'wepaint.ai',
      'www.wepaint.ai',
      'evil.com',
      'app.wepaint.ai.evil.com',
      'evilwepaint.ai',
      'xpreview-pr-1.wepaint.ai',
      'preview-pr-1.wepaint.ai.evil.com',
      'preview-pr-.wepaint.ai',
      'preview-pr-abc.wepaint.ai',
      'preview-foo-1.wepaint.ai',
      'attacker.example, app.wepaint.ai',
      'app.wepaint.ai:8443',
      undefined,
    ]) {
      expect(isTrustedForwardedHost(host), String(host)).toBe(false)
    }
  })

  it('accepts localhost only when allowed (development)', () => {
    for (const host of ['localhost', 'localhost:3000', '127.0.0.1:3000', '[::1]:3000']) {
      expect(isTrustedForwardedHost(host), host).toBe(false)
      expect(isTrustedForwardedHost(host, { allowLocalhost: true }), host).toBe(true)
    }
  })

  it('accepts configured extra hosts exactly', () => {
    const extraHosts = hostsFromConfig([
      'https://staging.example.com',
      undefined,
      'other.example.com:8443, https://Third.Example.com/',
      'not a url://',
    ])
    expect(extraHosts).toEqual([
      'staging.example.com',
      'other.example.com:8443',
      'third.example.com',
    ])
    expect(isTrustedForwardedHost('staging.example.com', { extraHosts })).toBe(true)
    expect(isTrustedForwardedHost('third.example.com', { extraHosts })).toBe(true)
    expect(isTrustedForwardedHost('other.example.com:8443', { extraHosts })).toBe(true)
    expect(isTrustedForwardedHost('other.example.com', { extraHosts })).toBe(false)
    expect(isTrustedForwardedHost('staging.example.com:444', { extraHosts })).toBe(false)
    expect(isTrustedForwardedHost('sub.staging.example.com', { extraHosts })).toBe(false)
  })
})

describe('resolveForwardedOrigin', () => {
  const req = (url: string, headers: Record<string, string>) => new Request(url, { headers })

  it('uses an allowlisted forwarded host and proto', () => {
    expect(
      resolveForwardedOrigin(
        req('http://127.0.0.1:3000/api/auth/get-session', {
          'x-forwarded-host': 'preview-pr-7.wepaint.ai',
          'x-forwarded-proto': 'https',
        }),
      ),
    ).toEqual({ host: 'preview-pr-7.wepaint.ai', proto: 'https' })
  })

  it('ignores a spoofed forwarded host and its proto', () => {
    expect(
      resolveForwardedOrigin(
        req('http://127.0.0.1:3000/api/auth/get-session', {
          'x-forwarded-host': 'attacker.example',
          'x-forwarded-proto': 'https',
        }),
      ),
    ).toEqual({ host: '127.0.0.1:3000', proto: 'http' })
  })

  it('accepts the proto alone when the request host is allowlisted (cloudflared)', () => {
    expect(
      resolveForwardedOrigin(
        req('http://app.wepaint.ai/api/auth/get-session', { 'x-forwarded-proto': 'https' }),
      ),
    ).toEqual({ host: 'app.wepaint.ai', proto: 'https' })
  })

  it('rejects non-http(s) proto values', () => {
    expect(
      resolveForwardedOrigin(
        req('http://app.wepaint.ai/x', {
          'x-forwarded-host': 'app.wepaint.ai',
          'x-forwarded-proto': 'javascript',
        }),
      ),
    ).toEqual({ host: 'app.wepaint.ai', proto: 'http' })
  })

  it('falls back to the request host when an untrusted host is forwarded', () => {
    expect(
      resolveForwardedOrigin(
        req('http://app.wepaint.ai/x', {
          'x-forwarded-host': 'app.wepaint.ai.evil.com',
          'x-forwarded-proto': 'https',
        }),
      ),
    ).toEqual({ host: 'app.wepaint.ai', proto: 'https' })
  })
})

describe('buildSafeCallbackURL', () => {
  const origin = 'https://app.wepaint.ai'

  it('returns an absolute same-origin URL and strips fragments and edit/error params', () => {
    expect(buildSafeCallbackURL('/?session=abc#edit=secret', origin)).toBe(
      'https://app.wepaint.ai/?session=abc',
    )
    expect(buildSafeCallbackURL('https://app.wepaint.ai/?session=abc&Edit=secret&error=access_denied', origin)).toBe(
      'https://app.wepaint.ai/?session=abc',
    )
    expect(buildSafeCallbackURL(undefined, origin)).toBe('https://app.wepaint.ai/')
  })

  it('rejects off-origin URLs and auth loop paths', () => {
    for (const bad of [
      'https://evil.com/phish',
      '//evil.com/phish',
      '/\\evil.com/phish',
      'javascript:alert(1)',
      '/login',
      '/login?redirect=/',
      '/sign-up',
      '/api/auth/sign-in/social',
      '/API/AUTH',
    ]) {
      expect(buildSafeCallbackURL(bad, origin), bad).toBe('https://app.wepaint.ai/')
    }
  })
})

function streamOf(chunks: Uint8Array[], onCancel?: () => void, onPull?: () => void) {
  let index = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      onPull?.()
      if (index < chunks.length) controller.enqueue(chunks[index++])
      else controller.close()
    },
    cancel() {
      onCancel?.()
    },
  })
}

function stalledStream(onCancel?: () => void) {
  return new ReadableStream<Uint8Array>({
    start() {
      // Intentionally never enqueues or closes — simulates a slow/stalled body
    },
    cancel() {
      onCancel?.()
    },
  })
}

function streamingRequest(body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}) {
  return new Request('http://app.wepaint.ai/api/auth/sign-in/social', {
    method: 'POST',
    body,
    headers,
    // Required by the fetch spec for streaming request bodies
    duplex: 'half',
  } as RequestInit)
}

describe('readBodyWithLimit', () => {
  it('returns the body intact when under the cap', async () => {
    const body = await readBodyWithLimit(
      streamingRequest(streamOf([new Uint8Array([1, 2]), new Uint8Array([3])])),
      10,
    )
    expect(Array.from(body)).toEqual([1, 2, 3])
  })

  it('accepts a body exactly at the cap', async () => {
    const body = await readBodyWithLimit(
      streamingRequest(streamOf([new Uint8Array(4), new Uint8Array(4)])),
      8,
    )
    expect(body.byteLength).toBe(8)
  })

  it('aborts a chunked body without content-length once over the cap', async () => {
    const cancel = vi.fn()
    let pulls = 0
    const chunks = Array.from({ length: 100 }, () => new Uint8Array(4))
    const request = streamingRequest(streamOf(chunks, cancel, () => pulls++))
    expect(request.headers.get('content-length')).toBeNull()
    await expect(readBodyWithLimit(request, 10)).rejects.toBeInstanceOf(BodyTooLargeError)
    expect(cancel).toHaveBeenCalled()
    // Stopped after the chunk that crossed the cap, not after reading all 100
    expect(pulls).toBeLessThan(10)
  })

  it('aborts when content-length understates the real body', async () => {
    const request = streamingRequest(
      streamOf([new Uint8Array(6), new Uint8Array(6)]),
      { 'content-length': '2' },
    )
    await expect(readBodyWithLimit(request, 8)).rejects.toBeInstanceOf(BodyTooLargeError)
  })

  it('rejects up front when content-length exceeds the cap', async () => {
    const pull = vi.fn()
    const request = streamingRequest(streamOf([new Uint8Array(1)], undefined, pull), {
      'content-length': '9999',
    })
    await expect(readBodyWithLimit(request, 8)).rejects.toBeInstanceOf(BodyTooLargeError)
  })

  it('rejects with BodyReadTimeoutError when the stream stalls past timeoutMs', async () => {
    const cancel = vi.fn()
    const request = streamingRequest(stalledStream(cancel))
    await expect(readBodyWithLimit(request, 1024, 25)).rejects.toBeInstanceOf(
      BodyReadTimeoutError,
    )
    expect(cancel).toHaveBeenCalled()
  })
})

describe('createAuthProxyHandler', () => {
  const okFetch = () =>
    vi.fn<typeof fetch>(async () => new Response('ok', { status: 200 }))

  it('forwards to the Convex site with sanitized forwarding headers and stripped hop-by-hop headers', async () => {
    const fetchImpl = okFetch()
    const handler = createAuthProxyHandler({
      convexSiteUrl: 'https://site.wepaint.ai/',
      fetchImpl,
    })
    const response = await handler(
      new Request('http://127.0.0.1:3000/api/auth/get-session?x=1', {
        headers: {
          'x-forwarded-host': 'attacker.example',
          'x-forwarded-proto': 'https',
          'x-better-auth-forwarded-host': 'attacker.example',
          connection: 'keep-alive, x-custom-hop',
          'x-custom-hop': 'secret',
          'keep-alive': 'timeout=5',
          'proxy-connection': 'keep-alive',
          te: 'trailers',
          trailer: 'Expires',
          upgrade: 'websocket',
          forwarded: 'for=192.0.2.60;proto=http;by=203.0.113.43',
          cookie: 'a=b',
        },
      }),
    )
    expect(response.status).toBe(200)
    const [target, init] = fetchImpl.mock.calls[0]!
    expect(target).toBe('https://site.wepaint.ai/api/auth/get-session?x=1')
    const headers = new Headers(init!.headers)
    expect(headers.get('host')).toBe('site.wepaint.ai')
    expect(headers.get('x-forwarded-host')).toBe('127.0.0.1:3000')
    expect(headers.get('x-better-auth-forwarded-host')).toBe('127.0.0.1:3000')
    expect(headers.get('x-forwarded-proto')).toBe('http')
    expect(headers.get('x-better-auth-forwarded-proto')).toBe('http')
    expect(headers.get('cookie')).toBe('a=b')
    for (const stripped of [
      'connection',
      'x-custom-hop',
      'keep-alive',
      'proxy-connection',
      'te',
      'trailer',
      'upgrade',
      'forwarded',
    ]) {
      expect(headers.get(stripped), stripped).toBeNull()
    }
    expect(init!.redirect).toBe('manual')
    expect(init!.body).toBeUndefined()
  })

  it('forwards an allowlisted host', async () => {
    const fetchImpl = okFetch()
    const handler = createAuthProxyHandler({ convexSiteUrl: 'https://site.wepaint.ai', fetchImpl })
    await handler(
      new Request('http://127.0.0.1:3000/api/auth/get-session', {
        headers: { 'x-forwarded-host': 'app.wepaint.ai', 'x-forwarded-proto': 'https' },
      }),
    )
    const headers = new Headers(fetchImpl.mock.calls[0]![1]!.headers)
    expect(headers.get('x-better-auth-forwarded-host')).toBe('app.wepaint.ai')
    expect(headers.get('x-better-auth-forwarded-proto')).toBe('https')
  })

  it('rejects paths outside /api/auth or containing encoded slashes/backslashes', async () => {
    const fetchImpl = okFetch()
    const handler = createAuthProxyHandler({ convexSiteUrl: 'https://site.wepaint.ai', fetchImpl })

    for (const badUrl of [
      'http://app.wepaint.ai/webhooks/polar',
      'http://app.wepaint.ai/api/auth-other',
      'http://app.wepaint.ai/api/auth/../webhooks/polar',
      'http://app.wepaint.ai/api/auth/..%2fwebhooks',
      'http://app.wepaint.ai/api/auth/..%2Fwebhooks',
      'http://app.wepaint.ai/api/auth/foo%5cbar',
    ]) {
      const response = await handler(new Request(badUrl))
      expect(response.status, badUrl).toBe(400)
    }
    expect(fetchImpl).not.toHaveBeenCalled()

    const rootAuth = await handler(new Request('http://app.wepaint.ai/api/auth'))
    expect(rootAuth.status).toBe(200)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('buffers POST bodies under the cap', async () => {
    const fetchImpl = okFetch()
    const handler = createAuthProxyHandler({ convexSiteUrl: 'https://site.wepaint.ai', fetchImpl })
    await handler(
      new Request('http://app.wepaint.ai/api/auth/sign-in/social', {
        method: 'POST',
        body: JSON.stringify({ provider: 'google' }),
        headers: { 'content-type': 'application/json' },
      }),
    )
    const init = fetchImpl.mock.calls[0]![1]!
    expect(new TextDecoder().decode(init.body as Uint8Array)).toBe('{"provider":"google"}')
    expect(new Headers(init.headers).get('content-length')).toBeNull()
  })

  it('returns 413 for an oversized chunked body without calling upstream', async () => {
    const fetchImpl = okFetch()
    const handler = createAuthProxyHandler({
      convexSiteUrl: 'https://site.wepaint.ai',
      fetchImpl,
      maxBodyBytes: 16,
    })
    const response = await handler(
      streamingRequest(streamOf(Array.from({ length: 10 }, () => new Uint8Array(8)))),
    )
    expect(response.status).toBe(413)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('returns 413 for an oversized content-length', async () => {
    const fetchImpl = okFetch()
    const handler = createAuthProxyHandler({
      convexSiteUrl: 'https://site.wepaint.ai',
      fetchImpl,
      maxBodyBytes: 16,
    })
    const response = await handler(
      new Request('http://app.wepaint.ai/api/auth/sign-in/social', {
        method: 'POST',
        body: 'x'.repeat(32),
      }),
    )
    expect(response.status).toBe(413)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('returns 408 when reading a slow request body times out', async () => {
    const fetchImpl = okFetch()
    const handler = createAuthProxyHandler({
      convexSiteUrl: 'https://site.wepaint.ai',
      fetchImpl,
      bodyTimeoutMs: 25,
    })
    const response = await handler(streamingRequest(stalledStream()))
    expect(response.status).toBe(408)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('returns 504 on upstream TimeoutError and 502 on network errors', async () => {
    const timeoutFetch = vi.fn<typeof fetch>(async () => {
      const err = new Error('The operation timed out')
      err.name = 'TimeoutError'
      throw err
    })
    const timeoutHandler = createAuthProxyHandler({
      convexSiteUrl: 'https://site.wepaint.ai',
      fetchImpl: timeoutFetch,
    })
    const timeoutRes = await timeoutHandler(
      new Request('http://app.wepaint.ai/api/auth/get-session'),
    )
    expect(timeoutRes.status).toBe(504)

    const networkFetch = vi.fn<typeof fetch>(async () => {
      throw new TypeError('fetch failed')
    })
    const networkHandler = createAuthProxyHandler({
      convexSiteUrl: 'https://site.wepaint.ai',
      fetchImpl: networkFetch,
    })
    const networkRes = await networkHandler(
      new Request('http://app.wepaint.ai/api/auth/get-session'),
    )
    expect(networkRes.status).toBe(502)
  })

  it('ignores malformed Connection header tokens instead of throwing 500 while still stripping valid ones', async () => {
    const fetchImpl = okFetch()
    const handler = createAuthProxyHandler({
      convexSiteUrl: 'https://site.wepaint.ai',
      fetchImpl,
    })
    const response = await handler(
      new Request('http://app.wepaint.ai/api/auth/get-session', {
        headers: {
          connection: 'foo bar, x-custom-hop, bad:name',
          'x-custom-hop': 'should-be-stripped',
          'x-keep-me': 'ok',
        },
      }),
    )
    expect(response.status).toBe(200)
    const forwardedHeaders = new Headers(fetchImpl.mock.calls[0]?.[1]?.headers)
    expect(forwardedHeaders.get('connection')).toBeNull()
    expect(forwardedHeaders.get('x-custom-hop')).toBeNull()
    expect(forwardedHeaders.get('x-keep-me')).toBe('ok')
  })
})
