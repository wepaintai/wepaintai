import { describe, expect, it } from 'vitest'
import {
  POSTHOG_API_HOST,
  buildContentSecurityPolicy,
  generateCspNonce,
} from './securityHeaders'

function parse(policy: string): Map<string, string[]> {
  return new Map(
    policy.split(';').map((directive) => {
      const [name, ...sources] = directive.trim().split(/\s+/)
      return [name!, sources]
    }),
  )
}

describe('buildContentSecurityPolicy', () => {
  it('locks down framing, base, objects and forms', () => {
    const csp = parse(buildContentSecurityPolicy({ nonce: 'abc123==' }))
    expect(csp.get('frame-src')).toEqual(["'none'"])
    expect(csp.get('frame-ancestors')).toEqual(["'none'"])
    expect(csp.get('base-uri')).toEqual(["'self'"])
    expect(csp.get('object-src')).toEqual(["'none'"])
    expect(csp.get('form-action')).toEqual(["'self'"])
    expect(csp.get('default-src')).toEqual(["'self'"])
  })

  it('allows scripts only from self and the nonce — never unsafe-inline/eval or external CDNs', () => {
    const scriptSrc = parse(buildContentSecurityPolicy({ nonce: 'abc123==' })).get('script-src')!
    expect(scriptSrc).toEqual(["'self'", "'nonce-abc123=='"])
    expect(scriptSrc.join(' ')).not.toMatch(/unsafe|posthog/)
  })

  it('splits style-src-elem and style-src-attr and tightens connect-src without wildcards', () => {
    const csp = parse(buildContentSecurityPolicy({ nonce: 'n' }))
    expect(csp.get('style-src')).toBeUndefined()
    expect(csp.get('style-src-elem')).toEqual(["'self'"])
    expect(csp.get('style-src-attr')).toEqual(["'unsafe-inline'"])
    expect(csp.get('connect-src')).toEqual(["'self'", 'blob:', 'data:'])
    expect(csp.get('connect-src')).not.toContain('https:')
    expect(csp.get('connect-src')).not.toContain('wss:')
    expect(csp.get('connect-src')).not.toContain(POSTHOG_API_HOST)
    expect(csp.get('img-src')).toEqual(["'self'", 'data:', 'blob:', 'https:'])
    expect(csp.get('font-src')).toEqual(["'self'", 'data:', 'https:'])
    expect(csp.get('worker-src')).toEqual(["'self'", 'blob:'])
  })

  it('includes the PostHog ingestion host in connect-src only when explicitly enabled', () => {
    const csp = parse(buildContentSecurityPolicy({ nonce: 'n', includePostHog: true }))
    expect(csp.get('connect-src')).toEqual(["'self'", POSTHOG_API_HOST, 'blob:', 'data:'])
    expect(csp.get('script-src')).toEqual(["'self'", "'nonce-n'"])
  })

  it('adds explicit backend origins (http/ws for a local Convex backend)', () => {
    const csp = parse(
      buildContentSecurityPolicy({
        nonce: 'n',
        backendOrigins: ['http://127.0.0.1:3210', 'http://127.0.0.1:3211/', undefined, 'not a url'],
      }),
    )
    expect(csp.get('connect-src')).toEqual(
      expect.arrayContaining([
        "'self'",
        'http://127.0.0.1:3210',
        'ws://127.0.0.1:3210',
        'http://127.0.0.1:3211',
        'ws://127.0.0.1:3211',
        'blob:',
        'data:',
      ]),
    )
    expect(csp.get('img-src')).toEqual(
      expect.arrayContaining(['http://127.0.0.1:3210', 'http://127.0.0.1:3211']),
    )
    expect(csp.get('img-src')).not.toContain('ws://127.0.0.1:3210')
  })

  it('allows fetch to the Convex site origin used by image uploads (/uploads/image)', () => {
    const csp = parse(
      buildContentSecurityPolicy({ nonce: 'n', backendOrigins: ['https://site.wepaint.ai'] }),
    )
    expect(csp.get('connect-src')).toEqual(
      expect.arrayContaining(['https://site.wepaint.ai', 'wss://site.wepaint.ai']),
    )
  })

  it('rejects a nonce that could inject directives', () => {
    expect(() => buildContentSecurityPolicy({ nonce: "x'; script-src *" })).toThrow()
  })
})

describe('generateCspNonce', () => {
  it('returns unique 128-bit base64 nonces', () => {
    const a = generateCspNonce()
    const b = generateCspNonce()
    expect(a).not.toBe(b)
    expect(a).toMatch(/^[A-Za-z0-9+/]{22}==$/)
    expect(() => buildContentSecurityPolicy({ nonce: a })).not.toThrow()
  })
})
