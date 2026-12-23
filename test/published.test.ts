import { expect, test } from 'bun:test'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { appDir, appVersion, goBack, publish, published, unpublish } from '../hub/published'
import { startHub } from './helpers'

const real = join(import.meta.dir, '..', 'web')
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'app-')), web = join(dir, 'web'), data = join(dir, 'data')
  cpSync(real, web, { recursive: true })
  const release = (n: number, extra = '') => {
    for (const [f, re, to] of [['app.js', /const APP_VERSION = 'v\d+'/, `const APP_VERSION = 'v${n}'`], ['sw.js', /'shell-v\d+'/, `'shell-v${n}'`]] as const) writeFileSync(join(web, f), readFileSync(join(web, f), 'utf8').replace(re, to))
    if (extra) writeFileSync(join(web, 'strings.js'), readFileSync(join(web, 'strings.js'), 'utf8') + extra)
  }
  return { web, data, release }
}

test('nothing published: web/ itself. Published: the copy, whatever is saved after', () => {
  const { web, data, release } = setup()
  expect(appDir(data, web)).toBe(web)
  release(900)
  const { name } = publish(data, web)
  expect(name).toMatch(/^v900-[0-9a-f]{8}$/)
  writeFileSync(join(web, 'app.js'), 'half a though')
  expect(appDir(data, web)).toBe(join(data, 'app', name))
  expect(appVersion(appDir(data, web))).toBe('v900')
  expect(readdirSync(join(data, 'app')).filter(f => f.endsWith('.tmp'))).toEqual([])
  unpublish(data)
  expect(appDir(data, web)).toBe(web)
})

test('back returns to the copy before, and the one before that', () => {
  const { web, data, release } = setup()
  const names = [901, 902, 903].map(n => { release(n); return publish(data, web).name })
  expect(goBack(data)).toEqual({ name: names[1], from: names[2] })
  expect(goBack(data).name).toBe(names[0])
  expect(() => goBack(data)).toThrow('no earlier')
  expect(published(data).current).toBe(names[0])
  // Published again after going back: it can be undone again.
  expect(publish(data, web)).toEqual({ name: names[2], before: names[0] })
  expect(goBack(data).name).toBe(names[0])
})

test('it refuses what would break phones: other files under the same version, versions that differ, a file missing, one that doesn’t parse', () => {
  const { web, data, release } = setup()
  release(904); const { name } = publish(data, web)
  expect(publish(data, web)).toEqual({ name, before: name })
  release(904, '\n// a change\n')
  expect(() => publish(data, web)).toThrow('bump the version')
  release(905); writeFileSync(join(web, 'strings.js'), 'export const S = {')
  expect(() => publish(data, web)).toThrow("strings.js doesn't parse")
  rmSync(join(web, 'strings.js'))
  expect(() => publish(data, web)).toThrow('missing')
  writeFileSync(join(web, 'sw.js'), readFileSync(join(web, 'sw.js'), 'utf8').replace('shell-v905', 'shell-v1'))
  expect(() => publish(data, web)).toThrow('make them the same')
  expect(published(data).current).toBe(name)
})

test('only the last copies stay, and a damaged one is never served', () => {
  const { web, data, release } = setup()
  const names = Array.from({ length: 9 }, (_, i) => { release(910 + i); return publish(data, web).name })
  const kept = readdirSync(join(data, 'app')).filter(f => f.startsWith('v'))
  expect(kept.length).toBe(7)
  expect(kept).toContain(names[8])
  rmSync(join(data, 'app', names[8], 'app.js'))
  expect(appDir(data, web)).toBe(web)
  writeFileSync(join(data, 'app', 'current.json'), '{"current":"../../etc"}')
  expect(appDir(data, web)).toBe(web)
})

test('the hub serves the published copy from the next request, without a restart', async () => {
  const { web, release } = setup()
  const { hub, dataDir } = startHub() as any
  const dir = dataDir ?? hub.dataDir
  const get = async () => /APP_VERSION = '(v\d+)'/.exec(await (await fetch(hub.url + '/app.js')).text())![1]
  const before = await get()
  release(930); publish(dir, web)
  expect(await get()).toBe('v930')
  release(931); publish(dir, web); expect(await get()).toBe('v931')
  goBack(dir); expect(await get()).toBe('v930')
  unpublish(dir); expect(await get()).toBe(before)
  await hub.stop()
})
