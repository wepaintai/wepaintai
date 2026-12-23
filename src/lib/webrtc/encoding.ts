import type { PreviewPacket, CursorPacket, P2PPacket } from './types';

const MIN_NORMALIZED_COORD = -0.5;
const MAX_NORMALIZED_COORD = 1.5;

function isValidCoord(value: number): boolean {
  return Number.isFinite(value) && value >= MIN_NORMALIZED_COORD && value <= MAX_NORMALIZED_COORD;
}

/**
 * Encode a preview packet into a compact binary format
 * Format (22 bytes total):
 * - Type: 2 bytes ('pt' for point)
 * - Stroke ID: 8 bytes (first 8 chars of UUID)
 * - X: 4 bytes (float32, 0-1 normalized)
 * - Y: 4 bytes (float32, 0-1 normalized)
 * - Pressure: 4 bytes (float32, 0-1)
 */
export function encodePreviewPacket(packet: PreviewPacket): ArrayBuffer {
  const buffer = new ArrayBuffer(22);
  const view = new DataView(buffer);
  
  // Write type (2 bytes)
  view.setUint8(0, packet.t.charCodeAt(0)); // 'p'
  view.setUint8(1, packet.t.charCodeAt(1)); // 't'
  
  // Write stroke ID (8 bytes) - take first 8 chars of UUID
  const idBytes = packet.id.substring(0, 8);
  for (let i = 0; i < 8; i++) {
    view.setUint8(2 + i, idBytes.charCodeAt(i) || 0);
  }
  
  // Write coordinates and pressure as float32
  view.setFloat32(10, packet.x, true); // little-endian
  view.setFloat32(14, packet.y, true);
  view.setFloat32(18, packet.p, true);
  
  return buffer;
}

/**
 * Decode a binary buffer back into a preview packet, rejecting malformed or
 * out-of-range payloads from untrusted peers.
 */
export function decodePreviewPacket(buffer: ArrayBuffer): PreviewPacket | null {
  if (buffer.byteLength !== 22) {
    return null;
  }
  
  const view = new DataView(buffer);
  
  // Read type
  const type = String.fromCharCode(view.getUint8(0), view.getUint8(1));
  if (type !== 'pt') {
    return null;
  }
  
  // Read stroke ID (printable ASCII only; optional trailing NUL padding allowed)
  let id = '';
  let sawNull = false;
  for (let i = 0; i < 8; i++) {
    const byte = view.getUint8(2 + i);
    if (byte === 0) {
      sawNull = true;
      continue;
    }
    if (sawNull || byte < 0x20 || byte > 0x7e) {
      return null;
    }
    id += String.fromCharCode(byte);
  }
  if (id.trim().length === 0) {
    return null;
  }
  
  // Read and validate coordinates and pressure
  const x = view.getFloat32(10, true);
  const y = view.getFloat32(14, true);
  const rawPressure = view.getFloat32(18, true);

  if (!isValidCoord(x) || !isValidCoord(y) || !Number.isFinite(rawPressure)) {
    return null;
  }

  const p = Math.min(1, Math.max(0, rawPressure));
  
  return {
    t: 'pt',
    id,
    x,
    y,
    p,
  };
}

/**
 * Encode a cursor packet into a compact binary format
 * Format (11 bytes total):
 * - Type: 2 bytes ('cu' for cursor)
 * - X: 4 bytes (float32, 0-1 normalized)
 * - Y: 4 bytes (float32, 0-1 normalized) 
 * - Drawing: 1 byte (0 or 1)
 */
export function encodeCursorPacket(packet: CursorPacket): ArrayBuffer {
  const buffer = new ArrayBuffer(11);
  const view = new DataView(buffer);
  
  // Write type (2 bytes)
  view.setUint8(0, packet.t.charCodeAt(0)); // 'c'
  view.setUint8(1, packet.t.charCodeAt(1)); // 'u'
  
  // Write coordinates as float32
  view.setFloat32(2, packet.x, true); // little-endian
  view.setFloat32(6, packet.y, true);
  
  // Write drawing state
  view.setUint8(10, packet.drawing ? 1 : 0);
  
  return buffer;
}

/**
 * Decode a cursor packet, rejecting non-finite or out-of-bounds coordinates.
 */
export function decodeCursorPacket(buffer: ArrayBuffer): CursorPacket | null {
  if (buffer.byteLength !== 11) {
    return null;
  }
  
  const view = new DataView(buffer);
  
  // Read type
  const type = String.fromCharCode(view.getUint8(0), view.getUint8(1));
  if (type !== 'cu') {
    return null;
  }
  
  const x = view.getFloat32(2, true);
  const y = view.getFloat32(6, true);
  const drawingByte = view.getUint8(10);

  if (!isValidCoord(x) || !isValidCoord(y) || (drawingByte !== 0 && drawingByte !== 1)) {
    return null;
  }
  
  return {
    t: 'cu',
    x,
    y,
    drawing: drawingByte === 1,
  };
}

/**
 * Decode any P2P packet based on type
 */
export function decodeP2PPacket(buffer: ArrayBuffer): P2PPacket | null {
  if (buffer.byteLength === 22) {
    return decodePreviewPacket(buffer);
  } else if (buffer.byteLength === 11) {
    return decodeCursorPacket(buffer);
  }
  return null;
}

/**
 * Batch encode multiple packets for efficiency
 */
export function encodeBatch(packets: PreviewPacket[]): ArrayBuffer {
  const totalSize = 2 + (packets.length * 22); // 2 bytes for count + packets
  const buffer = new ArrayBuffer(totalSize);
  const view = new DataView(buffer);
  
  // Write packet count
  view.setUint16(0, packets.length, true);
  
  // Write each packet
  let offset = 2;
  for (const packet of packets) {
    const packetBuffer = encodePreviewPacket(packet);
    const packetView = new Uint8Array(packetBuffer);
    const targetView = new Uint8Array(buffer, offset, 22);
    targetView.set(packetView);
    offset += 22;
  }
  
  return buffer;
}

/**
 * Decode a batch of packets
 */
export function decodeBatch(buffer: ArrayBuffer): PreviewPacket[] {
  if (buffer.byteLength < 2) {
    return [];
  }
  
  const view = new DataView(buffer);
  const maxCount = Math.floor((buffer.byteLength - 2) / 22);
  const count = Math.min(view.getUint16(0, true), maxCount);
  const packets: PreviewPacket[] = [];
  
  let offset = 2;
  for (let i = 0; i < count; i++) {
    const packetBuffer = buffer.slice(offset, offset + 22);
    const packet = decodePreviewPacket(packetBuffer);
    if (packet) {
      packets.push(packet);
    }
    offset += 22;
  }
  
  return packets;
}