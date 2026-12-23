import { test, expect } from 'bun:test'
import { connect } from 'net'
import { mkdtempSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { startHub } from './helpers'

const B = 'xxBOUNDARYxx'
const part = (name: string, data: string, type = 'text/plain') => `--${B}\r\ncontent-disposition: form-data; name="file"; filename="${name}"\r\ncontent-type: ${type}\r\n\r\n${data}\r\n`
const post = (h: ReturnType<typeof startHub>, body: string) => h.user('/api/upload', { method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${B}` }, body })
const left = (h: ReturnType<typeof startHub>) => ({ files: readdirSync(join(h.dataDir, 'files')).sort(), rows: (h.hub.db.query('SELECT COUNT(*) AS n FROM files').get() as { n: number }).n })

test('an upload that breaks off leaves no file and no row, whole parts before it included', async () => {
  const h = startHub({ maxUploadMB: 1 })
  for (const body of [
    part('a.txt', 'whole') + part('b.txt', 'cut').slice(0, -2),               // stops inside the second file
    part('a.txt', 'whole') + `--${B}oops`,                                    // a broken boundary
    part('a.txt', 'whole') + part('big.txt', 'x'.repeat(1_100_000)),          // over the limit
  ]) {
    expect((await post(h, body)).status).toBe(400)
    expect(left(h)).toEqual({ files: [], rows: 0 })
  }
  // Two whole files still work, and keep their names' endings.
  const r = await post(h, part('a.txt', 'one') + part('b.md', 'two') + `--${B}--\r\n`)
  expect(r.status).toBe(201)
  const [a, b] = await r.json()
  expect(await (await h.user(`/files/${a.id}`)).text()).toBe('one')
  expect(await (await h.user(`/files/${b.id}`)).text()).toBe('two')
  expect(left(h)).toEqual({ files: [`${a.id}.txt`, `${b.id}.md`].sort(), rows: 2 })
  await h.hub.stop()
})

test('a connection lost in the middle of an upload: the hub stays up and nothing is left', async () => {
  // The hub in its own process, since the crash came from the garbage collector closing the file.
  const dir = mkdtempSync(join(tmpdir(), 'hub-upload-'))
  const script = join(dir, 'run.ts')
  writeFileSync(script, `
    import { createHub } from ${JSON.stringify(join(import.meta.dir, '../hub/server.ts'))}
    const hub = createHub({ dataDir: ${JSON.stringify(join(dir, 'data'))}, port: 0, log: () => {}, iconRoots: [], checkout: { dir: ${JSON.stringify(dir)} } })
    console.log(hub.server.port)
    setInterval(() => Bun.gc(true), 50)`)
  const p = Bun.spawn([process.execPath, script], { stdout: 'pipe', stderr: 'pipe' })
  const port = Number(new TextDecoder().decode((await p.stdout.getReader().read()).value))
  const files = join(dir, 'data', 'files')
  for (let i = 0; i < 3; i++) {
    const s = connect(port, '127.0.0.1')
    s.on('error', () => {})
    s.write(`POST /api/upload HTTP/1.1\r\nHost: localhost\r\nContent-Type: multipart/form-data; boundary=${B}\r\nContent-Length: 50000000\r\n\r\n` + part('v.mov', 'x'.repeat(500_000)).slice(0, -2))
    for (let n = 0; n < 100 && !readdirSync(files).length; n++) await Bun.sleep(10)
    expect(readdirSync(files).length).toBe(1)
    s.destroy()
    for (let n = 0; n < 100 && readdirSync(files).length; n++) await Bun.sleep(10)
    expect(readdirSync(files)).toEqual([])
  }
  await Bun.sleep(400)
  expect(p.exitCode).toBe(null)
  expect((await fetch(`http://localhost:${port}/api/threads`)).status).toBe(200)
  p.kill()
  await p.exited
}, 15_000)

test('an upload a crash cut off is cleared at the next start; kept files stay', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'hub-upload-'))
  mkdirSync(join(dataDir, 'files'))
  writeFileSync(join(dataDir, 'files', '.uploading-abc'), 'half')
  writeFileSync(join(dataDir, 'files', 'abc.part'), 'a kept file')
  const h = startHub({ dataDir })
  expect(existsSync(join(dataDir, 'files', '.uploading-abc'))).toBe(false)
  expect(existsSync(join(dataDir, 'files', 'abc.part'))).toBe(true)
  await h.hub.stop()
})

test('a sent file never runs as the app, whatever type it claims; pictures, video, sound and PDFs go out as they are', async () => {
  const h = startHub()
  const serve = async (type: string, stored = false) => {
    const [f] = await (await post(h, part('x', '<script>1</script>', stored ? 'text/plain' : type) + `--${B}--\r\n`)).json()
    if (stored) h.hub.db.query('UPDATE files SET mime = ? WHERE id = ?').run(type, f.id) // a row from an older hub
    const r = await h.user(`/files/${f.id}`)
    expect(r.headers.get('x-content-type-options')).toBe('nosniff')
    return [r.headers.get('content-type'), r.headers.get('content-security-policy')?.startsWith("sandbox; default-src 'none'") ?? false]
  }
  for (const stored of [false, true]) {
    for (const t of ['text/html', 'Text/HTML', 'text/xsl', 'application/xhtml+xml', 'image/svg+xml', 'IMAGE/SVG+XML', 'text/csv', 'application/x-unheard-of']) expect(await serve(t, stored)).toEqual([t.toLowerCase(), true])
    for (const t of ['image/png, text/html', 'nonsense', 'image/png/html', 'image/']) expect(await serve(t, stored)).toEqual(['application/octet-stream', true])
    for (const t of ['image/png', 'image/heic', 'video/mp4', 'video/quicktime', 'audio/webm', 'application/pdf', 'text/plain', 'text/plain; charset=utf-8']) expect(await serve(t, stored)).toEqual([t, false])
    expect(await serve('image/png; a=b, text/html', stored)).toEqual(['image/png', false])
    // A script is only text: the app's page can't load it as one.
    for (const t of ['text/javascript', 'Application/X-JavaScript', 'text/ecmascript']) expect(await serve(t, stored)).toEqual(['text/plain; charset=utf-8', false])
  }
  await h.hub.stop()
})
