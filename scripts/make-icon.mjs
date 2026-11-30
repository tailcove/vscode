// Draws media/icon.png (128x128): the Tailcove mark in light on a dark rounded square. A placeholder until there is
// a designed icon. Run with `node scripts/make-icon.mjs`; no dependencies.
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const SIZE = 128;
const SAMPLES = 4;
const BACKGROUND = [20, 22, 28];
const MARK = [245, 245, 247];
const ACCENT = [255, 95, 46];

// Shapes in the 32-unit grid of the site's favicon.
const roundedRect = (x, y, w, h, r) => (px, py) => {
  const dx = Math.max(x + r - px, 0, px - (x + w - r));
  const dy = Math.max(y + r - py, 0, py - (y + h - r));
  return dx * dx + dy * dy <= r * r && px >= x && px <= x + w && py >= y && py <= y + h;
};

// The favicon's mark sits at translate(6 6) scale(0.8333).
const t = (v) => 6 + v * 0.8333;
const s = (v) => v * 0.8333;
const stem = (px, py) => {
  // Vertical stroke from (7,7) down to the curve, the curve into the foot, the foot with a round end.
  const x = (px - 6) / 0.8333;
  const y = (py - 6) / 0.8333;
  if (x >= 7 && x <= 11 && y >= 7 && y <= 15) return true;
  if (x >= 7 && x <= 11 && y > 15 && y <= 19 && (x - 11) ** 2 + (y - 15) ** 2 <= 16) return true;
  if (x >= 11 && x <= 15.5 && y >= 15 && y <= 19) return true;
  return (x - 15.5) ** 2 + (y - 17) ** 2 <= 4;
};
const bar = roundedRect(t(3.5), t(5), s(11), s(4), s(2));
const dot = roundedRect(t(16.5), t(5), s(4), s(4), s(1.2));
const tile = roundedRect(0, 0, 32, 32, 7);

const pixels = Buffer.alloc(SIZE * SIZE * 4);
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    let inTile = 0;
    let inMark = 0;
    let inAccent = 0;
    for (let sy = 0; sy < SAMPLES; sy++) {
      for (let sx = 0; sx < SAMPLES; sx++) {
        const px = ((x + (sx + 0.5) / SAMPLES) / SIZE) * 32;
        const py = ((y + (sy + 0.5) / SAMPLES) / SIZE) * 32;
        if (!tile(px, py)) continue;
        inTile++;
        if (dot(px, py)) inAccent++;
        else if (bar(px, py) || stem(px, py)) inMark++;
      }
    }
    const n = SAMPLES * SAMPLES;
    const color = [0, 1, 2].map((i) => {
      const rest = inTile - inMark - inAccent;
      return inTile === 0 ? 0 : Math.round((BACKGROUND[i] * rest + MARK[i] * inMark + ACCENT[i] * inAccent) / inTile);
    });
    const offset = (y * SIZE + x) * 4;
    pixels[offset] = color[0];
    pixels[offset + 1] = color[1];
    pixels[offset + 2] = color[2];
    pixels[offset + 3] = Math.round((inTile / n) * 255);
  }
}

const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);
for (let y = 0; y < SIZE; y++) {
  raw[y * (SIZE * 4 + 1)] = 0;
  pixels.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buffer) => {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
};
const header = Buffer.alloc(13);
header.writeUInt32BE(SIZE, 0);
header.writeUInt32BE(SIZE, 4);
header[8] = 8;
header[9] = 6;

writeFileSync(
  new URL('../media/icon.png', import.meta.url),
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]),
);
