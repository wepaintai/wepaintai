import { describe, expect, it, vi } from 'vitest'

type MockEvent = {
  req: { url: string; headers: Headers }
  res: { headers: Headers }
}

vi.mock('nitro/h3', () => ({
  defineMiddleware: <T>(fn: T) => fn,
  getRequestHost: (event: MockEvent, opts?: { xForwardedHost?: boolean }) => {
    if (opts?.xForwardedHost) {
      const forwarded = event.req.headers.get('x-forwarded-host')
      if (forwarded) return forwarded
    }
    return event.req.headers.get('host') ?? new URL(event.req.url).host
  },
  setResponseHeader: (event: MockEvent, name: string, value: string) => {
    event.res.headers.set(name, value)
  },
}))

import canonicalHostMiddleware, {
  SECURITY_HEADERS,
  withSecurityHeaders,
} from '../middleware/canonical-host'

function makeEvent(url: string, headers: Record<string, string> = {}): MockEvent {
  return {
    req: { url, headers: new Headers(headers) },
    res: { headers: new Headers() },
  }
}

function expectAllSecurityHeaders(headers: Headers) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(headers.get(name), name).toBe(value)
  }
}

describe('canonical-host middleware', () => {
  it('redirects apex and www hosts with 308 and attaches all security headers including HSTS', async () => {
    for (const host of ['wepaint.ai', 'www.wepaint.ai', 'WEPAINT.AI.', 'www.wepaint.ai:443']) {
      const event = makeEvent('https://wepaint.ai/gallery?session=abc', { host })
      const next = vi.fn(async () => new Response('should not run'))

      const result = await canonicalHostMiddleware(
        event as unknown as Parameters<typeof canonicalHostMiddleware>[0],
        next,
      )

      expect(next).not.toHaveBeenCalled()
      expect(result).toBeInstanceOf(Response)
      const response = result as Response
      expect(response.status).toBe(308)
      expect(response.headers.get('location')).toBe('https://app.wepaint.ai/gallery?session=abc')
      expectAllSecurityHeaders(response.headers)
    }
  })

  it('ignores spoofed X-Forwarded-Host when Host is the canonical host', async () => {
    const event = makeEvent('https://app.wepaint.ai/?session=abc', {
      host: 'app.wepaint.ai',
      'x-forwarded-host': 'wepaint.ai',
    })
    const next = vi.fn(async () => new Response('ok', { status: 200 }))

    const result = await canonicalHostMiddleware(
      event as unknown as Parameters<typeof canonicalHostMiddleware>[0],
      next,
    )

    expect(next).toHaveBeenCalledTimes(1)
    expect(result).toBeInstanceOf(Response)
    const response = result as Response
    expect(response.status).toBe(200)
    expectAllSecurityHeaders(response.headers)
    expectAllSecurityHeaders(event.res.headers)
  })

  it('does not redirect malformed Host headers', async () => {
    const event = makeEvent('https://app.wepaint.ai/', {
      host: 'wepaint.ai/evil',
    })
    const next = vi.fn(async () => new Response('ok', { status: 200 }))

    const result = await canonicalHostMiddleware(
      event as unknown as Parameters<typeof canonicalHostMiddleware>[0],
      next,
    )

    expect(next).toHaveBeenCalledTimes(1)
    expect((result as Response).status).toBe(200)
  })

  it('attaches security headers to non-2xx responses and immutable responses', async () => {
    const event404 = makeEvent('https://app.wepaint.ai/missing', { host: 'app.wepaint.ai' })
    const res404 = (await canonicalHostMiddleware(
      event404 as unknown as Parameters<typeof canonicalHostMiddleware>[0],
      async () => new Response('not found', { status: 404 }),
    )) as Response
    expect(res404.status).toBe(404)
    expectAllSecurityHeaders(res404.headers)

    // Simulate a proxied fetch Response with immutable headers
    const immutable = new Response('proxied', {
      status: 401,
      headers: { 'x-upstream': '1' },
    })
    vi.spyOn(immutable.headers, 'set').mockImplementation(() => {
      throw new TypeError('Headers are immutable')
    })

    const wrapped = withSecurityHeaders(immutable)
    expect(wrapped).not.toBe(immutable)
    expect(wrapped.status).toBe(401)
    expect(wrapped.headers.get('x-upstream')).toBe('1')
    expectAllSecurityHeaders(wrapped.headers)
    expect(await wrapped.text()).toBe('proxied')
  })

  it('preserves existing security headers instead of overwriting them', () => {
    const res = new Response('ok', {
      headers: { 'X-Frame-Options': 'SAMEORIGIN' },
    })
    const result = withSecurityHeaders(res)
    expect(result.headers.get('X-Frame-Options')).toBe('SAMEORIGIN')
    expect(result.headers.get('Strict-Transport-Security')).toBe(
      SECURITY_HEADERS['Strict-Transport-Security'],
    )
  })
})
