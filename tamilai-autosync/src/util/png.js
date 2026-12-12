// ============================================================================
// util/png.js — synthetic PNG cover generator
// Produces a structurally valid PNG (no external dependencies besides zlib).
// ============================================================================

import zlib from 'zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crc32(buf) {
  // Simple CRC-32 (ISO 3309 / ITU-T V.42).
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function ihdr(width, height) {
  const buf = Buffer.alloc(13);
  buf.writeUInt32BE(width, 0);
  buf.writeUInt32BE(height, 4);
  buf.writeUInt8(8, 8); // bit depth
  buf.writeUInt8(6, 9); // RGBA
  buf.writeUInt8(0, 10); // compression
  buf.writeUInt8(0, 11); // filter
  buf.writeUInt8(0, 12); // interlace
  return chunk('IHDR', buf);
}

function idat(raw) {
  return chunk('IDAT', zlib.deflateRawSync(raw));
}

function iend() {
  return chunk('IEND', Buffer.alloc(0));
}

// Generate cover art: solid tone with a subtle radial vignette, colour derived
// from the seed so each demo song gets a distinct (but deterministic) cover.
export function generatePng(seed, width = 400, height = 400) {
  const r = 120 + (seed * 37) % 130;
  const g = 80 + (seed * 53) % 140;
  const b = 140 + (seed * 29) % 100;
  const cx = width / 2;
  const cy = height / 2;
  const maxDist = Math.sqrt(cx * cx + cy * cy);

  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = [0]; // filter type 0 (none)
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.sqrt(dx * dx + dy * dy) / maxDist;
      const vignette = 1 - dist * 0.35;
      row.push(
        Math.round(255 * Math.min(1, Math.max(0, (r / 255) * vignette))),
        Math.round(255 * Math.min(1, Math.max(0, (g / 255) * vignette))),
        Math.round(255 * Math.min(1, Math.max(0, (b / 255) * vignette))),
        255
      );
    }
    rows.push(Buffer.from(row));
  }
  const raw = Buffer.concat(rows);
  return Buffer.concat([PNG_SIGNATURE, ihdr(width, height), chunk('IDAT', zlib.deflateRawSync(raw)), iend()]);
}

export function isValidPng(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 24 &&
    buffer.subarray(0, 8).equals(PNG_SIGNATURE) &&
    buffer.toString('ascii', 12, 16) === 'IHDR';
}
