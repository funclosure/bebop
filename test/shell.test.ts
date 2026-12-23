// The app's own files: downloaded once, compressed, and never kept past a change.
import { test, expect, afterAll } from 'bun:test'
import { cpSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { startHub } from './helpers'

const webDir = join(mkdtempSync(join(tmpdir(), 'web-')), 'web')
cpSync(join(import.meta.dir, '..', 'web'), webDir, { recursive: true })
const { hub } = startHub({ webDir })
afterAll(() => hub.stop())
const get = (path: string, headers: Record<string, string> = {}) => fetch(hub.url + path, { headers: { 'accept-encoding': 'identity', ...headers }, decompress: false } as RequestInit)
const PATHS = ['/', '/app.js', '/style.css', '/sw.js', '/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png', '/vendor/purify.js']

test('a file the browser already has is answered with 304 and no body', async () => {
  for (const path of PATHS) {
    const first = await get(path)
    const etag = first.headers.get('etag')!
    expect({ path, status: first.status, cache: first.headers.get('cache-control') }).toEqual({ path, status: 200, cache: 'no-cache' }) // asked for every time
    for (const tag of [etag, etag.replace('W/', ''), `"other", ${etag}`]) {
      const again = await get(path, { 'if-none-match': tag })
      expect({ path, status: again.status, bytes: (await again.arrayBuffer()).byteLength, etag: again.headers.get('etag') }).toEqual({ path, status: 304, bytes: 0, etag })
    }
    expect((await get(path, { 'if-none-match': '"other"' })).status).toBe(200)
  }
})

test('text goes compressed to a browser that takes it, the same bytes and type as before', async () => {
  let plain = 0, small = 0
  for (const path of PATHS) {
    const a = await get(path), z = await get(path, { 'accept-encoding': 'gzip, deflate, br' })
    const raw = new Uint8Array(await a.arrayBuffer()), sent = new Uint8Array(await z.arrayBuffer())
    expect(a.headers.get('content-encoding')).toBeNull()
    expect(z.headers.get('content-type')).toBe(a.headers.get('content-type'))
    expect(z.headers.get('vary')).toBe('accept-encoding')
    if (path.endsWith('.png')) expect(z.headers.get('content-encoding')).toBeNull()
    expect(z.headers.get('content-encoding') === 'gzip' ? Bun.gunzipSync(sent) : sent).toEqual(raw)
    plain += raw.length; small += sent.length
  }
  expect(small).toBeLessThan(plain * 0.4)
  expect((await get('/app.js')).headers.get('content-type')).toMatch(/javascript/)
  expect((await get('/app.js', { 'accept-encoding': 'gzip;q=0, br' })).headers.get('content-encoding')).toBeNull()
})

test('a changed file is sent whole at once, even with the same size and time', async () => {
  for (const name of ['sw.js', 'app.js']) {
    const file = join(webDir, name), { atime, mtime } = statSync(file), text = readFileSync(file, 'utf8')
    const etag = (await get(`/${name}`, { 'accept-encoding': 'gzip' })).headers.get('etag')!
    const changed = text.slice(0, -2) + ' \n'
    expect(changed.length).toBe(text.length)
    writeFileSync(file, changed); utimesSync(file, atime, mtime)
    const res = await get(`/${name}`, { 'accept-encoding': 'gzip', 'if-none-match': etag })
    expect(res.status).toBe(200)
    expect(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await res.arrayBuffer())))).toBe(changed)
  }
})

test('a new page policy is sent whole too: a browser keeps the old one on a 304', async () => {
  const a = startHub({ webDir, boardOrigin: 'https://a.example' }), b = startHub({ webDir, boardOrigin: 'https://b.example' })
  const old = await fetch(a.hub.url), res = await fetch(b.hub.url, { headers: { 'if-none-match': old.headers.get('etag')! } })
  expect(old.headers.get('content-security-policy')).toContain('https://a.example')
  expect(res.status).toBe(200)
  expect(res.headers.get('content-security-policy')).toContain('https://b.example')
  await a.hub.stop(); await b.hub.stop()
})
