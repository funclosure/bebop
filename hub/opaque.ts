// Whether a PNG that has an alpha channel really has anything see-through in it. Screenshots carry
// the channel but are solid, and a solid picture can be a JPEG: half the size or less.
import { readFileSync } from 'fs'
import { inflateSync } from 'zlib'

/** True only when every pixel is solid; anything it can't tell (interlaced, 16 bit, broken) is false. */
export function solidPng(path: string): boolean {
  try {
    const b = readFileSync(path)
    if (b.toString('latin1', 1, 4) !== 'PNG') return false
    const w = b.readUInt32BE(16), h = b.readUInt32BE(20), depth = b[24], type = b[25]
    if (depth !== 8 || b[28] !== 0 || (type !== 6 && type !== 4) || w * h > 40e6) return false
    const parts: Buffer[] = []
    for (let pos = 8; pos + 8 <= b.length;) {
      const len = b.readUInt32BE(pos)
      if (b.toString('latin1', pos + 4, pos + 8) === 'IDAT') parts.push(b.subarray(pos + 8, pos + 8 + len))
      pos += 12 + len
    }
    const bpp = type === 6 ? 4 : 2, line = w * bpp + 1
    const px = inflateSync(Buffer.concat(parts), { maxOutputLength: line * h })
    if (px.length !== line * h) return false
    // Each channel is packed by itself, so the alpha bytes can be read without the colours.
    let up = new Uint8Array(w), row = new Uint8Array(w)
    for (let y = 0; y < h; y++) {
      const at = y * line, filter = px[at]
      if (filter > 4) return false
      for (let x = 0, p = at + bpp; x < w; x++, p += bpp) {
        const a = x ? row[x - 1] : 0, u = up[x], c = x ? up[x - 1] : 0
        let add = 0
        if (filter === 1) add = a
        else if (filter === 2) add = u
        else if (filter === 3) add = (a + u) >> 1
        else if (filter === 4) { const q = a + u - c, da = Math.abs(q - a), du = Math.abs(q - u), dc = Math.abs(q - c); add = da <= du && da <= dc ? a : du <= dc ? u : c }
        if ((row[x] = px[p] + add) !== 255) return false
      }
      const t = up; up = row; row = t
    }
    return true
  } catch { return false }
}
