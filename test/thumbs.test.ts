// Small copies of pictures for the chat's tiles and the search grid.
import { test, expect } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { startHub } from './helpers'
import { encodePng } from '../hub/raster'
import { animated } from '../hub/thumbs'

const SIPS = '/usr/bin/sips'
const mac = existsSync(SIPS)
/** A picture that doesn't compress to nothing; alpha below 255 makes it see-through. */
function png(w: number, h: number, alpha = 255) {
  const px = new Uint8Array(w * h * 4)
  for (let i = 0, n = 7; i < px.length; i += 4) { n = (n * 1103515245 + 12345) & 0x7fffffff; px[i] = i / w; px[i + 1] = (n >> 16) & 63; px[i + 2] = i >> 12; px[i + 3] = alpha }
  return Buffer.from(encodePng(px, w, h))
}
const sizeOf = (b: Buffer) => { // PNG, or a JPEG's first frame header
  if (b.toString('latin1', 1, 4) === 'PNG') return [b.readUInt32BE(16), b.readUInt32BE(20)]
  for (let p = 2; p < b.length; p += 2 + b.readUInt16BE(p + 2)) if (b[p + 1] >= 0xc0 && b[p + 1] <= 0xc2) return [b.readUInt16BE(p + 7), b.readUInt16BE(p + 5)]
}
type Hub = ReturnType<typeof startHub>
async function send(h: Hub, name: string, bytes: Uint8Array | string, type: string): Promise<string> {
  const form = new FormData()
  form.append('file', new File([bytes as any], name, { type }))
  return ((await (await fetch(h.hub.url + '/api/upload', { method: 'POST', body: form })).json()) as any)[0].id
}
async function load(h: Hub, path: string) {
  const r = await fetch(h.hub.url + path)
  return { status: r.status, type: r.headers.get('content-type'), cache: r.headers.get('cache-control'), body: Buffer.from(await r.arrayBuffer()) }
}

test.if(mac)('a tile gets a small copy, made once; the original stays as it came', async () => {
  const h = startHub()
  const wide = png(1600, 1200), clear = png(1200, 1500, 120)
  const a = await send(h, 'harbor.png', wide, 'image/png'), b = await send(h, 'mark.png', clear, 'image/png')
  const small = await load(h, `/files/${a}?w=480`)
  expect(small).toMatchObject({ status: 200, cache: 'private, max-age=31536000, immutable' })
  expect(sizeOf(small.body)).toEqual([640, 480]) // the shorter side
  expect(small.body.length).toBeLessThan(wide.length / 5)
  const see = await load(h, `/files/${b}?w=960`)
  expect(see.type).toBe('image/png') // transparency kept
  expect(sizeOf(see.body)).toEqual([960, 1200])
  expect(see.body[25]).toBe(6) // RGBA
  const kept = readdirSync(join(h.dataDir, 'thumbs')).sort()
  expect(kept).toEqual([`${a}-480${small.type === 'image/png' ? '.png' : '.jpg'}`, `${b}-960.png`].sort())
  expect((await load(h, `/files/${a}?w=480`)).body.equals(small.body)).toBe(true)
  for (const path of [`/files/${a}`, `/files/${a}?w=481`, `/files/${a}?w=x`, `/files/${a}?w=480&download`]) expect((await load(h, path)).body.equals(wide)).toBe(true)
  expect(readdirSync(join(h.dataDir, 'thumbs')).sort()).toEqual(kept)
  expect((await load(h, '/files/nothing-here?w=480')).status).toBe(404)
  await h.hub.stop()
})

test('moving, small, broken and drawn pictures come as they are, and so does all without a converter', async () => {
  const h = startHub(), none = startHub({ thumbs: { sips: '/nowhere/sips' } })
  const chunk = (type: string, n: number) => { const c = Buffer.alloc(12 + n); c.writeUInt32BE(n, 0); c.write(type, 4, 'latin1'); return c }
  const still = png(900, 700)
  const apng = Buffer.concat([still.subarray(0, 33), chunk('acTL', 8), still.subarray(33)])
  const cases: [string, Uint8Array | string, string][] = [
    ['wave.gif', Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(90_000)]), 'image/gif'],
    ['wave.png', apng, 'image/png'],
    ['dot.png', png(20, 20), 'image/png'],
    ['broken.jpg', Buffer.alloc(90_000, 1), 'image/jpeg'],
    ['kite.svg', `<svg xmlns="http://www.w3.org/2000/svg">${' '.repeat(90_000)}</svg>`, 'image/svg+xml'],
    ['notes.txt', 'x'.repeat(90_000), 'text/plain'],
  ]
  for (const [name, bytes, type] of cases) {
    const id = await send(h, name, bytes, type), whole = await load(h, `/files/${id}`)
    expect({ name, ...(await load(h, `/files/${id}?w=480`)) }).toEqual({ name, ...whole })
  }
  const id = await send(none, 'harbor.png', png(1600, 1200), 'image/png')
  expect(await load(none, `/files/${id}?w=480`)).toEqual(await load(none, `/files/${id}`))
  expect(existsSync(join(h.dataDir, 'thumbs'))).toBe(false)
  await h.hub.stop(); await none.hub.stop()
})

test('an animated WebP is told from a still one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'webp-'))
  const webp = (flags: number) => { const b = Buffer.alloc(40); b.write('RIFF', 0); b.write('WEBPVP8X', 8); b[20] = flags; const p = join(dir, `${flags}.webp`); writeFileSync(p, b); return p }
  expect(animated(webp(2))).toBe(true)
  expect(animated(webp(16))).toBe(false) // transparency only
  rmSync(dir, { recursive: true })
})

test('a grid of photos never holds up the hub: a few are made at once, each only once, and a slow one falls back', async () => {
  let now = 0, most = 0, made = 0, slow = false
  const run = async (argv: string[]) => {
    if (argv[1] === '-g') return { code: 0, stdout: '  pixelWidth: 4000\n  pixelHeight: 3000\n  hasAlpha: no\n  format: jpeg\n', stderr: '' }
    if (slow) throw new Error('timed out')
    most = Math.max(most, ++now); made++
    await Bun.sleep(150)
    now--
    writeFileSync(argv.at(-1)!, 'small')
    return { code: 0, stdout: '', stderr: '' }
  }
  const h = startHub({ thumbs: { sips: import.meta.path, run } })
  const ids: string[] = []
  for (let i = 0; i < 9; i++) ids.push(await send(h, `p${i}.jpg`, Buffer.alloc(90_000, i + 1), 'image/jpeg'))
  const grid = Promise.all([...ids, ...ids].map(id => load(h, `/files/${id}?w=480`)))
  await Bun.sleep(30)
  const t = performance.now()
  expect((await h.user('/api/config')).status).toBe(200)
  expect(performance.now() - t).toBeLessThan(120)
  expect(new Set((await grid).map(r => `${r.type} ${r.body}`))).toEqual(new Set(['image/jpeg small']))
  expect({ made, most }).toEqual({ made: 9, most: 4 })
  slow = true
  const late = await load(h, `/files/${ids[0]}?w=960`)
  expect(late).toMatchObject({ status: 200, cache: 'private, max-age=60' }) // the original, and asked for again soon
  expect(late.body.length).toBe(90_000)
  slow = false
  expect((await load(h, `/files/${ids[0]}?w=960`)).body.toString()).toBe('small')
  await h.hub.stop()
})
