import { describe, expect, it } from 'vitest'
import { getImageUploadEndpoint } from './imageUpload'

describe('getImageUploadEndpoint', () => {
  it('uses VITE_API_BASE_URL when configured', () => {
    expect(getImageUploadEndpoint({ VITE_API_BASE_URL: 'https://app.wepaint.ai/' })).toBe(
      'https://app.wepaint.ai/api/uploads/image',
    )
    expect(getImageUploadEndpoint({ VITE_API_BASE_URL: 'http://127.0.0.1:8000' })).toBe(
      'http://127.0.0.1:8000/api/uploads/image',
    )
  })

  it('defaults to the same-origin Laravel upload endpoint when unset', () => {
    expect(getImageUploadEndpoint({})).toBe('/api/uploads/image')
  })
})
