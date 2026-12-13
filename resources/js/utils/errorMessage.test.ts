import { describe, expect, test } from 'vitest'
import { ApiError } from '../lib/api'
import { getErrorMessage } from './errorMessage'

describe('getErrorMessage', () => {
  test('prefers structured error data when present', () => {
    const err = Object.assign(new Error('[Request ID: 1] Server Error'), {
      data: 'Insufficient tokens. Background removal costs 1 token.',
    })
    expect(getErrorMessage(err, 'fallback')).toBe(
      'Insufficient tokens. Background removal costs 1 token.',
    )
  })

  test('returns ApiError messages directly', () => {
    expect(getErrorMessage(new ApiError('Insufficient tokens.', 402), 'fallback')).toBe(
      'Insufficient tokens.',
    )
  })

  test('unwraps framed server errors and falls back on bare Server Error', () => {
    expect(
      getErrorMessage(new Error('[Request ID: 1] Server Error Uncaught Error: Boom\n  at handler'), 'x'),
    ).toBe('Boom')
    expect(getErrorMessage(new Error('[REQ] Server Error'), 'fallback')).toBe('fallback')
  })
})
