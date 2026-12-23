import { describe, expect, it } from 'vitest'
import {
  ACCEPTED_TYPES,
  getImageUploadEndpoint,
  normalizeImageMimeType,
  validateImageFile,
} from './imageUpload'

describe('getImageUploadEndpoint', () => {
  it('uses the Convex site origin for the upload HTTP action', () => {
    expect(getImageUploadEndpoint({ VITE_CONVEX_SITE_URL: 'https://site.wepaint.ai/' })).toBe(
      'https://site.wepaint.ai/uploads/image',
    )
    expect(getImageUploadEndpoint({ VITE_CONVEX_SITE_URL: 'http://127.0.0.1:3211' })).toBe(
      'http://127.0.0.1:3211/uploads/image',
    )
  })

  it('derives the .convex.site origin from a Convex Cloud URL when unset', () => {
    expect(getImageUploadEndpoint({ VITE_CONVEX_URL: 'https://happy-otter-123.convex.cloud' })).toBe(
      'https://happy-otter-123.convex.site/uploads/image',
    )
  })

  it('returns null rather than guessing for self-hosted backends without a site URL', () => {
    expect(getImageUploadEndpoint({ VITE_CONVEX_URL: 'https://api.wepaint.ai' })).toBeNull()
    expect(getImageUploadEndpoint({})).toBeNull()
  })
})

describe('ACCEPTED_TYPES and validateImageFile', () => {
  it('does not include invalid image/jpg MIME type in ACCEPTED_TYPES', () => {
    expect(ACCEPTED_TYPES).toEqual(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
    expect(ACCEPTED_TYPES).not.toContain('image/jpg')
  })

  it('normalizes legacy image/jpg alias to image/jpeg', () => {
    expect(normalizeImageMimeType('image/jpg')).toBe('image/jpeg')
    expect(normalizeImageMimeType('IMAGE/JPG')).toBe('image/jpeg')
    expect(normalizeImageMimeType('image/png')).toBe('image/png')
  })

  it('validates supported image files and rejects unsupported MIME types', () => {
    const png = new File(['data'], 'a.png', { type: 'image/png' })
    const legacyJpg = new File(['data'], 'b.jpg', { type: 'image/jpg' })
    const svg = new File(['<svg/>'], 'c.svg', { type: 'image/svg+xml' })
    expect(validateImageFile(png)).toEqual({ valid: true })
    expect(validateImageFile(legacyJpg)).toEqual({ valid: true })
    expect(validateImageFile(svg).valid).toBe(false)
  })
})
