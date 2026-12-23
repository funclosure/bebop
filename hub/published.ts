// The app the phone gets. Without a published copy it's web/ itself, so a saved file is live at once.
// `bun run app publish` puts a copy in <data dir>/app/<version>-<hash>/ and points `current` at it: from
// then on the hub serves that copy, and `bun run app back` returns to the one before.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { createHash } from 'crypto'
import { join } from 'path'

const NAME = /^v\d+-[0-9a-f]{8}$/
const KEEP = 6
const root = (dataDir: string) => join(dataDir, 'app')
type Log = { current: string | null; history: string[] }

function read(dataDir: string): Log {
  try {
    const l = JSON.parse(readFileSync(join(root(dataDir), 'current.json'), 'utf8'))
    return { current: NAME.test(l.current) ? l.current : null, history: (l.history ?? []).filter((x: unknown) => typeof x === 'string' && NAME.test(x)) }
  } catch { return { current: null, history: [] } }
}
function write(dataDir: string, l: Log) {
  const f = join(root(dataDir), 'current.json')
  writeFileSync(`${f}.tmp`, JSON.stringify(l, null, 2) + '\n')
  renameSync(`${f}.tmp`, f) // whole or not at all: the hub reads it on every request
}
const whole = (dir: string) => existsSync(join(dir, 'index.html')) && existsSync(join(dir, 'app.js')) && existsSync(join(dir, 'sw.js'))

/** The folder to serve: the published copy if there is one and it's whole, else `web`. */
export function appDir(dataDir: string, web: string): string {
  const { current } = read(dataDir)
  const dir = current && join(root(dataDir), current)
  return dir && whole(dir) ? dir : web
}

function files(dir: string, at = ''): string[] {
  return readdirSync(join(dir, at), { withFileTypes: true }).flatMap(e => e.name.startsWith('.') ? [] : e.isDirectory() ? files(dir, join(at, e.name)) : [join(at, e.name)]).sort()
}
/** The version in app.js, which must be the one in sw.js, and every file the offline copy lists must be there. */
export function appVersion(web: string): string {
  const app = /const APP_VERSION = '(v\d+)'/.exec(readFileSync(join(web, 'app.js'), 'utf8'))?.[1]
  const sw = readFileSync(join(web, 'sw.js'), 'utf8'), cache = /const CACHE = 'shell-(v\d+)'/.exec(sw)?.[1]
  if (!app || app !== cache) throw new Error(`app.js says ${app ?? 'no version'}, sw.js says ${cache ?? 'none'}: make them the same`)
  const listed = [...(/const SHELL = \[(.*?)\]/s.exec(sw)?.[1] ?? '').matchAll(/'([^']+)'/g)].map(m => m[1]).filter(f => f !== './' && f !== 'manifest.webmanifest') // the hub makes the manifest
  const missing = listed.filter(f => !existsSync(join(web, f)))
  if (missing.length) throw new Error(`missing in ${web}: ${missing.join(', ')}${missing.some(f => f.startsWith('vendor/')) ? ' (run bun install)' : ''}`)
  const js = new Bun.Transpiler({ loader: 'js' })
  for (const f of files(web).filter(f => f.endsWith('.js') && !f.startsWith('vendor'))) try { js.scan(readFileSync(join(web, f), 'utf8')) } catch (e) { throw new Error(`${f} doesn't parse: ${(e as Error).message}`) }
  return app
}

/** Copies `web` and serves the copy from the next request on. Returns its name; publishing the same again changes nothing. */
export function publish(dataDir: string, web: string): { name: string; before: string | null } {
  const version = appVersion(web), sum = createHash('sha256')
  const list = files(web)
  for (const f of list) sum.update(f).update('\0').update(readFileSync(join(web, f)))
  const name = `${version}-${sum.digest('hex').slice(0, 8)}`
  const l = read(dataDir), before = l.current
  if (before === name) return { name, before }
  // Installed apps notice an update by sw.js: the same version with other files would reach some phones and not others.
  // An earlier copy counts too: phones may have it from before a `back`.
  const taken = [before, ...l.history, ...(existsSync(root(dataDir)) ? readdirSync(root(dataDir)) : [])].some(x => x && NAME.test(x) && x !== name && x.startsWith(`${version}-`))
  if (taken) throw new Error(`${version} is published already with other files: bump the version in app.js and sw.js`)
  mkdirSync(root(dataDir), { recursive: true })
  const dir = join(root(dataDir), name)
  if (!whole(dir)) {
    const tmp = `${dir}.tmp`
    rmSync(tmp, { recursive: true, force: true })
    cpSync(web, tmp, { recursive: true, dereference: true })
    rmSync(dir, { recursive: true, force: true })
    renameSync(tmp, dir)
  }
  const history = [...l.history.filter(x => x !== name), ...(before ? [before] : [])].filter((x, i, a) => a.lastIndexOf(x) === i).slice(-KEEP)
  write(dataDir, { current: name, history })
  for (const e of readdirSync(root(dataDir))) if (NAME.test(e) && e !== name && !history.includes(e)) rmSync(join(root(dataDir), e), { recursive: true, force: true })
  return { name, before }
}

/** Back to the copy before this one. */
export function goBack(dataDir: string): { name: string; from: string | null } {
  const l = read(dataDir)
  const history = l.history.filter(x => whole(join(root(dataDir), x)))
  const name = history.pop()
  if (!name) throw new Error('there is no earlier published copy')
  write(dataDir, { current: name, history })
  return { name, from: l.current }
}
/** Serve web/ itself again. The copies stay. */
export function unpublish(dataDir: string): void {
  const l = read(dataDir)
  if (l.current) write(dataDir, { current: null, history: [...l.history, l.current].slice(-KEEP) })
}
export function published(dataDir: string): { current: string | null; history: string[]; at: number | null } {
  const l = read(dataDir)
  let at: number | null = null
  try { at = l.current ? statSync(join(root(dataDir), 'current.json')).mtimeMs : null } catch {}
  return { ...l, at }
}
