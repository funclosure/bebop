// Which PNGs may become a JPEG: only one that is solid everywhere.
import { expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { deflateSync } from 'zlib'
import { solidPng } from '../hub/opaque'

const W = 23, H = 15, dir = mkdtempSync(join(tmpdir(), 'opaque-'))
/** An RGBA PNG whose lines use the five filters in turn. */
function png(alpha: (x: number, y: number) => number, o: { interlaced?: boolean; cut?: boolean } = {}) {
  const px = (x: number, y: number, c: number) => x < 0 || y < 0 ? 0 : c === 3 ? alpha(x, y) : (x * 31 + y * 17 + c * 90 + x * y) & 255
  const rows: number[] = []
  for (let y = 0; y < H; y++) {
    const f = y % 5
    rows.push(f)
    for (let x = 0; x < W; x++) for (let c = 0; c < 4; c++) {
      const a = px(x - 1, y, c), b = px(x, y - 1, c), d = x && y ? px(x - 1, y - 1, c) : 0, p = a + b - d
      const near = [a, b, d].reduce((m, v) => Math.abs(p - v) < Math.abs(p - m) ? v : m, a)
      rows.push((px(x, y, c) - [0, a, b, (a + b) >> 1, near][f]) & 255)
    }
  }
  const chunk = (type: string, data: Buffer) => { const n = Buffer.alloc(8); n.writeUInt32BE(data.length); n.write(type, 4, 'latin1'); return Buffer.concat([n, data, Buffer.alloc(4)]) }
  const head = Buffer.alloc(13); head.writeUInt32BE(W); head.writeUInt32BE(H, 4); head[8] = 8; head[9] = 6; head[12] = o.interlaced ? 1 : 0
  const data = deflateSync(Buffer.from(rows)), path = join(dir, `${Math.random()}.png`)
  writeFileSync(path, Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', data.subarray(0, 40)), chunk('IDAT', o.cut ? Buffer.alloc(0) : data.subarray(40)), chunk('IEND', Buffer.alloc(0))]))
  return path
}

test('a picture that is solid everywhere is; one see-through pixel, on any kind of line, and it isn’t', () => {
  expect(solidPng(png(() => 255))).toBe(true)
  for (let y = 0; y < H; y++) for (const x of [0, 11, W - 1]) expect(solidPng(png((i, j) => i === x && j === y ? 254 : 255))).toBe(false)
})

test('what can’t be told counts as see-through', () => {
  expect(solidPng(png(() => 255, { interlaced: true }))).toBe(false)
  expect(solidPng(png(() => 255, { cut: true }))).toBe(false)
  expect(solidPng(join(dir, 'missing.png'))).toBe(false)
})
