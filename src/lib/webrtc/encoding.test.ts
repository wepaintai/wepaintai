import { describe, expect, test } from 'vitest'
import {
  decodeBatch,
  decodeCursorPacket,
  decodeP2PPacket,
  decodePreviewPacket,
  encodeBatch,
  encodeCursorPacket,
  encodePreviewPacket,
} from './encoding'

describe('P2P binary packet encoding & validation', () => {
  test('round-trips valid preview packets and clamps pressure into [0, 1]', () => {
    const encoded = encodePreviewPacket({
      t: 'pt',
      id: 'abcd1234',
      x: 0.25,
      y: 0.75,
      p: 0.5,
    })
    expect(decodeP2PPacket(encoded)).toEqual({
      t: 'pt',
      id: 'abcd1234',
      x: 0.25,
      y: 0.75,
      p: 0.5,
    })

    // Short IDs are NUL-padded on encode and trimmed back cleanly
    const shortId = encodePreviewPacket({ t: 'pt', id: 's1', x: 0, y: 1, p: 0.5 })
    expect(decodePreviewPacket(shortId)?.id).toBe('s1')

    // Pressure outside [0, 1] is clamped rather than crashing renderers
    const overPressure = encodePreviewPacket({ t: 'pt', id: 'abcd1234', x: 0.5, y: 0.5, p: 2.5 })
    const underPressure = encodePreviewPacket({ t: 'pt', id: 'abcd1234', x: 0.5, y: 0.5, p: -0.4 })
    expect(decodePreviewPacket(overPressure)?.p).toBe(1)
    expect(decodePreviewPacket(underPressure)?.p).toBe(0)
  })

  test('accepts boundary coordinates [-0.5, 1.5] and rejects out-of-range or non-finite values', () => {
    const atMin = encodePreviewPacket({ t: 'pt', id: 'abcd1234', x: -0.5, y: 1.5, p: 0.5 })
    expect(decodePreviewPacket(atMin)).toEqual({
      t: 'pt',
      id: 'abcd1234',
      x: -0.5,
      y: 1.5,
      p: 0.5,
    })

    for (const bad of [
      { x: Number.NaN, y: 0.5, p: 0.5 },
      { x: 0.5, y: Number.POSITIVE_INFINITY, p: 0.5 },
      { x: 0.5, y: 0.5, p: Number.NaN },
      { x: -0.51, y: 0.5, p: 0.5 },
      { x: 0.5, y: 1.51, p: 0.5 },
      { x: 100, y: 0.5, p: 0.5 },
    ]) {
      const buf = encodePreviewPacket({ t: 'pt', id: 'abcd1234', ...bad })
      expect(decodePreviewPacket(buf)).toBeNull()
    }
  })

  test('rejects non-printable, empty, or embedded-NUL stroke IDs', () => {
    // All NULs (empty id)
    const empty = encodePreviewPacket({ t: 'pt', id: '', x: 0.5, y: 0.5, p: 0.5 })
    expect(decodePreviewPacket(empty)).toBeNull()

    // Whitespace-only id
    const spaces = encodePreviewPacket({ t: 'pt', id: '        ', x: 0.5, y: 0.5, p: 0.5 })
    expect(decodePreviewPacket(spaces)).toBeNull()

    // Control character in strokeId
    const ctrl = encodePreviewPacket({ t: 'pt', id: 'abc\n1234', x: 0.5, y: 0.5, p: 0.5 })
    expect(decodePreviewPacket(ctrl)).toBeNull()

    // Non-ASCII byte (0xff)
    const highByte = encodePreviewPacket({ t: 'pt', id: 'abcd1234', x: 0.5, y: 0.5, p: 0.5 })
    new DataView(highByte).setUint8(4, 0xff)
    expect(decodePreviewPacket(highByte)).toBeNull()

    // Embedded NUL followed by printable char
    const embeddedNull = encodePreviewPacket({ t: 'pt', id: 'abcd1234', x: 0.5, y: 0.5, p: 0.5 })
    new DataView(embeddedNull).setUint8(3, 0)
    expect(decodePreviewPacket(embeddedNull)).toBeNull()
  })

  test('round-trips and validates cursor packets', () => {
    const encoded = encodeCursorPacket({ t: 'cu', x: 0.5, y: 0.25, drawing: true })
    expect(decodeP2PPacket(encoded)).toEqual({ t: 'cu', x: 0.5, y: 0.25, drawing: true })

    // Invalid coordinates
    expect(decodeCursorPacket(encodeCursorPacket({ t: 'cu', x: Number.NaN, y: 0.5, drawing: false }))).toBeNull()
    expect(decodeCursorPacket(encodeCursorPacket({ t: 'cu', x: -0.6, y: 0.5, drawing: false }))).toBeNull()
    expect(decodeCursorPacket(encodeCursorPacket({ t: 'cu', x: 0.5, y: 1.6, drawing: false }))).toBeNull()

    // Invalid drawing flag byte
    const badFlag = encodeCursorPacket({ t: 'cu', x: 0.5, y: 0.5, drawing: true })
    new DataView(badFlag).setUint8(10, 2)
    expect(decodeCursorPacket(badFlag)).toBeNull()

    // Wrong size or type tag
    expect(decodeP2PPacket(new ArrayBuffer(5))).toBeNull()
    const badTag = encodeCursorPacket({ t: 'cu', x: 0.5, y: 0.5, drawing: false })
    new DataView(badTag).setUint8(0, 0x78)
    expect(decodeCursorPacket(badTag)).toBeNull()
  })

  test('decodeBatch drops invalid entries while decoding valid packets', () => {
    const batch = encodeBatch([
      { t: 'pt', id: 'stroke01', x: 0.1, y: 0.2, p: 0.5 },
      { t: 'pt', id: 'stroke02', x: 5.0, y: 0.2, p: 0.5 }, // out of bounds -> rejected
      { t: 'pt', id: 'stroke03', x: 0.3, y: 0.4, p: 0.8 },
    ])
    const decoded = decodeBatch(batch)
    expect(decoded).toHaveLength(2)
    expect(decoded.map((p) => p.id)).toEqual(['stroke01', 'stroke03'])
  })
})
