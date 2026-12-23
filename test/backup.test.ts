import { test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, realpathSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { basename, join } from 'path'
import { backupFolder, createBackups, surplus } from '../hub/backup'
import { startHub } from './helpers'

const temp = () => mkdtempSync(join(tmpdir(), 'hub-backup-'))
const upload = async (h: ReturnType<typeof startHub>, name: string, data: string) => {
  const f = new FormData()
  f.append('file', new File([data], name, { type: 'text/plain' }))
  return (await (await fetch(h.hub.url + '/api/upload', { method: 'POST', body: f })).json())[0] as { id: string }
}
const say = (h: ReturnType<typeof startHub>, body: object) => h.user('/api/messages', { method: 'POST', body: JSON.stringify({ kind: 'text', ...body }) })

test('a backup restored into another folder is a working hub: messages, search, files', async () => {
  const logs: string[] = [], dir = temp()
  const h = startHub({ backupDir: dir, log: m => logs.push(m) })
  const file = await upload(h, 'plan.txt', 'the Kite plan')
  await say(h, { text: 'Look at the plan', files: [file.id], thread: 'kite' })
  expect(await h.hub.backups.run()).toBe(true)
  const [copy] = readdirSync(dir).filter(f => f.endsWith('.sqlite'))
  expect(copy).toMatch(/^hub-\d{4}-\d\d-\d\d\.sqlite$/)
  expect(statSync(join(dir, copy)).mode & 0o077).toBe(0)
  expect(logs.at(-1)).toContain('1 messages, 1 new file(s)')
  expect(readdirSync(dir).sort()).toEqual(['files', copy])

  // The hub goes on: a later message isn't in the copy, and its data goes away with the machine.
  await say(h, { text: 'After the backup' })
  await h.hub.stop()
  renameSync(h.dataDir, `${h.dataDir}-gone`)

  // As README says: the copy as hub.sqlite and files/, in a new data folder.
  const dataDir = temp()
  cpSync(join(dir, copy), join(dataDir, 'hub.sqlite'))
  cpSync(join(dir, 'files'), join(dataDir, 'files'), { recursive: true })
  const r = startHub({ dataDir, backupDir: 'off' })
  const msgs = await (await r.user('/api/messages')).json()
  expect(msgs.map((m: any) => m.body.text)).toEqual(['Look at the plan'])
  expect(msgs[0].files).toEqual([expect.objectContaining({ id: file.id, name: 'plan.txt' })])
  expect(await (await r.user(`/files/${file.id}`)).text()).toBe('the Kite plan')
  expect((await (await r.agent(`/agent/file/${file.id}`)).json()).path).toBe(join(dataDir, 'files', `${file.id}.txt`))
  expect((await (await r.user('/api/search?q=plan')).json()).length).toBe(1)
  expect((await say(r, { text: 'Back again' })).status).toBe(201)
  await r.hub.stop()
})

test('a second backup copies only what is new, and never writes to the database or the files', async () => {
  const dir = temp(), logs: string[] = []
  const h = startHub({ backupDir: dir, log: m => logs.push(m) })
  const a = await upload(h, 'a.txt', 'one')
  await h.hub.backups.run()
  const kept = join(dir, 'files', `${a.id}.txt`), ino = statSync(kept).ino
  await upload(h, 'b.txt', 'two')
  const before = h.hub.db.query('PRAGMA data_version').get()
  expect(await h.hub.backups.run()).toBe(true)
  expect(h.hub.db.query('PRAGMA data_version').get()).toEqual(before) // no other connection wrote
  expect(logs.at(-1)).toContain('1 new file(s)')
  expect(statSync(kept).ino).toBe(ino)
  expect(readdirSync(join(dir, 'files')).length).toBe(2)
  // The live file going away takes nothing from the backup.
  rmSync(join(h.dataDir, 'files', `${a.id}.txt`))
  await h.hub.backups.run()
  expect(readFileSync(kept, 'utf8')).toBe('one')
  await h.hub.stop()
})

test('the hub answers and takes messages while a backup runs', async () => {
  const h = startHub()
  const add = h.hub.db.query(`INSERT INTO messages (ts, sender, kind, body_json) VALUES (?, 'agent', 'text', ?)`)
  h.hub.db.transaction(() => { for (let i = 0; i < 40_000; i++) add.run(i, JSON.stringify({ text: `Kite note ${i} ${'x'.repeat(500)}` })) })()
  let done = false, worst = 0, sent = 0
  const run = h.hub.backups.run().then(ok => { done = true; return ok })
  while (!done) {
    const t = performance.now()
    expect((await say(h, { text: `during ${sent++}` })).status).toBe(201)
    worst = Math.max(worst, performance.now() - t)
  }
  expect(await run).toBe(true)
  expect(sent).toBeGreaterThan(5)
  expect(worst).toBeLessThan(500)
  expect(existsSync(join(h.dataDir, 'backups'))).toBe(true) // the default place
  await h.hub.stop()
}, 20_000)

test('old copies: the newest 7 days, then one a week for 4 weeks; the same ones stay day after day', () => {
  let have: string[] = []
  const start = Date.UTC(2026, 0, 1)
  for (let d = 0; d < 120; d++) {
    have.push(`hub-${new Date(start + d * 86_400_000).toISOString().slice(0, 10)}.sqlite`)
    const gone = surplus(have)
    have = have.filter(n => !gone.includes(n))
  }
  expect(have.slice(-7)).toEqual(['24', '25', '26', '27', '28', '29', '30'].map(d => `hub-2026-04-${d}.sqlite`))
  expect(have.slice(0, -7)).toEqual(['2026-03-30', '2026-04-06', '2026-04-13', '2026-04-20'].map(d => `hub-${d}.sqlite`)) // Mondays
  expect(surplus(['notes.sqlite', 'hub.sqlite', 'hub-2026-01-01.sqlite.old', 'hub-2026-1-1.sqlite'])).toEqual([])
})

test('only files the backup made are removed, by exact name', async () => {
  const dir = temp(), h = startHub({ backupDir: 'off' })
  const mine = ['hub.sqlite', 'hub-old.sqlite', 'hub-2020-01-01.sqlite.keep', 'my hub-2020-01-01.sqlite', 'photo.jpg', '.hidden']
  for (const f of mine) writeFileSync(join(dir, f), 'mine')
  mkdirSync(join(dir, 'hub-2020-01-05.sqlite')) // a folder with such a name
  mkdirSync(join(dir, 'files'))
  writeFileSync(join(dir, 'files', 'mine.txt'), 'mine')
  for (let d = 10; d < 28; d++) writeFileSync(join(dir, `hub-2020-01-${d}.sqlite`), 'old copy')
  writeFileSync(join(dir, '.hub-2020-01-09.sqlite.tmp'), 'cut off')
  const b = createBackups({ dataDir: h.dataDir, dir, log: () => {} })
  expect(await b.run()).toBe(true)
  const now = readdirSync(dir)
  for (const f of [...mine, 'hub-2020-01-05.sqlite', 'files']) expect(now).toContain(f)
  expect(existsSync(join(dir, 'files', 'mine.txt'))).toBe(true)
  expect(now).not.toContain('.hub-2020-01-09.sqlite.tmp')
  expect(now).toContain('hub-2020-01-27.sqlite')
  expect(now).not.toContain('hub-2020-01-19.sqlite')
  await h.hub.stop()
})

test('a drive that is not connected: a log line, no folder made, and the hub goes on', async () => {
  const volumes = temp(), logs: string[] = []
  const h = startHub({ backupDir: 'off' })
  const dir = join(volumes, 'Kite Drive', 'bebop')
  const b = createBackups({ dataDir: h.dataDir, dir, log: m => logs.push(m), volumes, firstMs: 5, everyMs: 20 })
  b.start()
  await Bun.sleep(200)
  b.stop()
  expect(readdirSync(volumes)).toEqual([])
  expect(logs.length).toBe(1) // tried several times, said once
  expect(logs[0]).toContain('is the drive connected?')

  // A plain folder where the drive would be mounted counts as not connected too.
  mkdirSync(dir, { recursive: true })
  const real = realpathSync(volumes)
  expect(() => backupFolder({ dir, dataDir: h.dataDir, volumes: real })).toThrow('not a connected drive')
  // Nor the hub's own folders, a file, or a relative path.
  for (const bad of [h.dataDir, join(h.dataDir, 'files'), join(h.dataDir, 'hub.sqlite'), 'backups']) expect(() => backupFolder({ dir: bad, dataDir: h.dataDir })).toThrow()
  expect(basename(backupFolder({ dir: volumes, dataDir: h.dataDir }))).toBe(basename(volumes))
  await h.hub.stop()
})

test('a damaged database: no copy made, the older ones stay', async () => {
  const dir = temp(), dataDir = temp(), logs: string[] = []
  mkdirSync(join(dataDir, 'files'))
  writeFileSync(join(dataDir, 'hub.sqlite'), 'not a database, only words'.repeat(100))
  writeFileSync(join(dir, 'hub-2020-01-01.sqlite'), 'older')
  const b = createBackups({ dataDir, dir, log: m => logs.push(m) })
  expect(await b.run()).toBe(false)
  expect(readdirSync(dir)).toEqual(['hub-2020-01-01.sqlite'])
  expect(logs[0]).toContain('backup failed: copying the database failed')
})

test('it runs by itself after the start and once a day', async () => {
  const dir = temp(), h = startHub({ backupDir: 'off' })
  let now = Date.parse('2026-03-01T12:00:00'), logs: string[] = []
  const b = createBackups({ dataDir: h.dataDir, dir, log: m => logs.push(m), now: () => now, firstMs: 5, everyMs: 20 })
  b.start()
  const until = async (n: number) => { for (let i = 0; i < 300 && logs.length < n; i++) await Bun.sleep(10) }
  await until(1)
  await Bun.sleep(150)
  expect(logs.length).toBe(1)
  now += 86_400_000
  await until(2)
  b.stop()
  expect(readdirSync(dir).filter(f => f.endsWith('.sqlite')).sort()).toEqual(['hub-2026-03-01.sqlite', 'hub-2026-03-02.sqlite'])
  await h.hub.stop()
})
