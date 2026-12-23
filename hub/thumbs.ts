// Small versions of the pictures people send, for the chat and the search grid: GET /files/<id>?w=480.
// Made by macOS's own `sips` the first time one is asked for, then kept in data/thumbs/ (safe to
// delete: they are made again). Whatever can't or needn't be made smaller is shown as it came:
// no sips on this machine, a GIF or another moving picture, a drawing (SVG), a small picture.
import { closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync } from 'fs'
import { join } from 'path'
import type { FileRow } from './db'
import { spawnRunner, type Runner } from './panes'
import { solidPng } from './opaque'

/** The shorter side in pixels, so a tile is sharp whichever way the photo is turned. Nothing else is made. */
export const THUMB_SIZES = [480, 960]
const SMALL_FILE = 60_000 // not worth a smaller copy
const MAX_PIXELS = 120e6
const STILL = new Set(['jpeg', 'jpg', 'png', 'webp', 'heic', 'heif'])

export type Thumb = { path: string; type: 'image/jpeg' | 'image/png' }

/** An animated PNG or WebP: a smaller copy would stand still. */
export function animated(path: string): boolean {
  const fd = openSync(path, 'r')
  try {
    const at = (pos: number, len: number) => { const b = Buffer.alloc(len); return b.subarray(0, readSync(fd, b, 0, len, pos)) }
    const head = at(0, 32)
    if (head.toString('latin1', 0, 4) === 'RIFF') return head.toString('latin1', 12, 16) === 'VP8X' && (head[20] & 2) !== 0
    if (head.toString('latin1', 1, 4) !== 'PNG') return false
    // `acTL` comes before the first picture data.
    for (let pos = 8, i = 0; i < 200; i++) {
      const c = at(pos, 8)
      if (c.length < 8) return false
      const type = c.toString('latin1', 4, 8)
      if (type === 'acTL') return true
      if (type === 'IDAT') return false
      pos += 12 + c.readUInt32BE(0)
    }
    return false
  } finally { closeSync(fd) }
}

export function thumbnailer(o: { cacheDir: string; run?: Runner; sips?: string; atOnce?: number }) {
  const run = o.run ?? spawnRunner, sips = o.sips ?? '/usr/bin/sips'
  const making = new Map<string, Promise<Thumb | 'original' | null>>()
  const asIs = new Set<string>() // the original does; kept until the hub restarts
  // A grid asks for 30 at once: a few run, the rest wait their turn.
  let free = o.atOnce ?? 4
  const waiting: (() => void)[] = []
  const turn = async <T>(f: () => Promise<T>): Promise<T> => {
    if (free > 0) free--
    else await new Promise<void>(r => waiting.push(r))
    try { return await f() } finally { const next = waiting.shift(); if (next) next(); else free++ }
  }

  async function make(f: FileRow, size: number, base: string): Promise<Thumb | 'original' | null> {
    const tmp = `${base}.making`
    try {
      if (animated(f.path)) return 'original'
      const info = (await run([sips, '-g', 'pixelWidth', '-g', 'pixelHeight', '-g', 'hasAlpha', '-g', 'format', f.path], {}, 15_000)).stdout
      const get = (k: string) => new RegExp(`^\\s*${k}: (.*)$`, 'm').exec(info)?.[1].trim() ?? ''
      const w = Number(get('pixelWidth')), h = Number(get('pixelHeight'))
      if (!(w > 0 && h > 0) || Math.min(w, h) <= size || w * h > MAX_PIXELS || !STILL.has(get('format'))) return 'original'
      const png = get('hasAlpha') === 'yes' && !(get('format') === 'png' && solidPng(f.path)) // a JPEG has no transparency
      mkdirSync(o.cacheDir, { recursive: true, mode: 0o700 })
      const r = await run([sips, '-s', 'format', ...(png ? ['png'] : ['jpeg', '-s', 'formatOptions', '80']), w <= h ? '--resampleWidth' : '--resampleHeight', String(size), f.path, '--out', tmp], {}, 15_000)
      if (r.code !== 0 || !existsSync(tmp) || !statSync(tmp).size || statSync(tmp).size >= f.size) return 'original'
      const path = base + (png ? '.png' : '.jpg')
      renameSync(tmp, path)
      return { path, type: png ? 'image/png' : 'image/jpeg' }
    } catch { return null } finally { try { rmSync(tmp, { force: true }) } catch {} }
  }

  /** The small version; 'original' when the file itself is the one to show; null when it couldn't be made this time. */
  async function get(f: FileRow, size: number): Promise<Thumb | 'original' | null> {
    if (!THUMB_SIZES.includes(size) || !f.mime.startsWith('image/') || /gif|svg/.test(f.mime) || f.size <= SMALL_FILE) return 'original'
    const base = join(o.cacheDir, `${f.id}-${size}`)
    if (asIs.has(base)) return 'original'
    if (existsSync(`${base}.jpg`)) return { path: `${base}.jpg`, type: 'image/jpeg' }
    if (existsSync(`${base}.png`)) return { path: `${base}.png`, type: 'image/png' }
    if (!existsSync(sips)) return 'original'
    let p = making.get(base)
    if (!p) making.set(base, p = turn(() => make(f, size, base)).then(t => { if (t === 'original') asIs.add(base); return t }).finally(() => making.delete(base)))
    return p
  }
  return { get }
}
