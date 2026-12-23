// Daily backups: a copy of the database and of the files people sent, in HUB_BACKUP_DIR (default
// <dataDir>/backups; 'off' turns them off).
//   <dir>/hub-YYYY-MM-DD.sqlite   one a day: the newest 7, then one a week for 4 weeks
//   <dir>/files/                  every file, copied once (the hub never changes or deletes one)
// The database is copied by a process of its own (this file, run directly) that only reads it, so
// the hub keeps answering. Nothing here throws into the hub: a failure is a log line, tried again
// within the hour. Removed: only what this file made, told by its exact name.
import { Database } from 'bun:sqlite'
import { chmodSync, closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from 'fs'
import { copyFile, readdir, rename, stat } from 'fs/promises'
import { homedir } from 'os'
import { isAbsolute, join, sep } from 'path'

export const KEEP_DAILY = 7, KEEP_WEEKLY = 4
const COPY = /^hub-(\d{4}-\d{2}-\d{2})\.sqlite$/
const LEFTOVER = /^\.hub-\d{4}-\d{2}-\d{2}\.sqlite\.tmp(-journal|-wal|-shm)?$/
const COPYING = '.copying-'

/** The machine's local day, YYYY-MM-DD. */
const dayOf = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
/** The week a day is in, as a number (Monday first). */
const weekOf = (day: string) => Math.floor((Date.parse(`${day}T00:00:00Z`) / 86_400_000 + 3) / 7)

/** Which daily copies to remove: all but the newest 7 and, of the older ones, the first of each of the newest 4 weeks. */
export function surplus(names: string[]): string[] {
  const all = names.filter(n => COPY.test(n)).sort().reverse()
  const older = all.slice(KEEP_DAILY)
  const weekly = new Map<number, string>()
  for (const n of older) weekly.set(weekOf(COPY.exec(n)![1]), n) // newest first, so a week ends up with its first copy
  const keep = new Set([...weekly.values()].slice(0, KEEP_WEEKLY))
  return older.filter(n => !keep.has(n))
}

/**
 * The folder backups go to, or why they can't. The default one is made; a chosen one must be there
 * already: when a drive isn't connected, making its folder would put the backups on the Mac's own
 * disk, under the drive's name. For the same reason a folder under /Volumes must be a mounted drive.
 */
export function backupFolder(o: { dir?: string; dataDir: string; volumes?: string }): string {
  if (!o.dir) {
    const dir = join(o.dataDir, 'backups')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return dir
  }
  const given = o.dir.replace(/^~(?=\/|$)/, homedir())
  if (!isAbsolute(given)) throw new Error(`${o.dir} is not an absolute path`)
  let dir: string
  try { dir = realpathSync(given) } catch { throw new Error(`${given} is not there (is the drive connected? the hub doesn't make this folder)`) }
  if (!statSync(dir).isDirectory()) throw new Error(`${given} is not a folder`)
  const volumes = o.volumes ?? '/Volumes'
  if (dir.startsWith(volumes + sep)) {
    const drive = join(volumes, dir.slice(volumes.length + 1).split(sep)[0])
    if (statSync(drive).dev === statSync(volumes).dev) throw new Error(`${drive} is a plain folder, not a connected drive`)
  }
  const data = realpathSync(o.dataDir)
  if (dir === data || dir === join(data, 'files') || dir.startsWith(join(data, 'files') + sep)) throw new Error(`${given} is where the hub keeps its own data`)
  return dir
}

export function createBackups(o: {
  dataDir: string
  /** HUB_BACKUP_DIR: a folder that exists, or 'off'. */
  dir?: string
  log: (m: string) => void
  now?: () => number
  /** Tests: how long after the start the first check is, how often after that, and /Volumes. */
  firstMs?: number
  everyMs?: number
  volumes?: string
}) {
  const now = o.now ?? Date.now
  let timer: ReturnType<typeof setTimeout> | undefined
  let child: ReturnType<typeof Bun.spawn> | null = null
  let stopped = false, running: Promise<boolean> | null = null
  let lastError = '', doneFor = '' // the copy this hub made last

  async function copyDb(dir: string, name: string): Promise<string> {
    const tmp = join(dir, `.${name}.tmp`)
    for (const f of readdirSync(dir)) if (LEFTOVER.test(f)) rmSync(join(dir, f), { force: true })
    const p = child = Bun.spawn([process.execPath, import.meta.path, join(o.dataDir, 'hub.sqlite'), tmp], {
      cwd: import.meta.dir, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '/tmp' },
      stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 10 * 60_000,
    })
    const [out, error, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    child = null
    if (code !== 0) {
      try { rmSync(tmp, { force: true }) } catch {}
      throw new Error(`copying the database failed: ${error.trim().split('\n').pop() || `exit ${code}`}`)
    }
    renameSync(tmp, join(dir, name))
    return out.trim()
  }

  /** Files not copied yet (or changed since: a transcript made again). On the same disk APFS shares the blocks, so a copy takes no room. */
  async function copyFiles(dir: string): Promise<number> {
    const from = join(o.dataDir, 'files'), to = join(dir, 'files')
    mkdirSync(to, { recursive: true, mode: 0o700 })
    for (const f of await readdir(to)) if (f.startsWith(COPYING)) rmSync(join(to, f), { force: true })
    let n = 0
    for (const f of await readdir(from)) {
      if (stopped) throw new Error('the hub stopped')
      if (f.startsWith('.')) continue // still uploading, or the Finder's
      const src = await stat(join(from, f)).catch(() => null)
      if (!src?.isFile()) continue
      const have = await stat(join(to, f)).catch(() => null)
      if (have && have.size === src.size && have.mtimeMs >= src.mtimeMs) continue
      const tmp = join(to, COPYING + f)
      await copyFile(join(from, f), tmp, constants.COPYFILE_FICLONE)
      await rename(tmp, join(to, f))
      n++
    }
    return n
  }

  async function once(): Promise<boolean> {
    const started = Date.now(), name = `hub-${dayOf(now())}.sqlite`
    try {
      const dir = backupFolder(o)
      const messages = await copyDb(dir, name)
      const files = await copyFiles(dir)
      for (const f of surplus(readdirSync(dir))) if (lstatSync(join(dir, f)).isFile()) rmSync(join(dir, f))
      o.log(`hub: backup: ${join(dir, name)} (${messages} messages, ${files} new file(s)) in ${((Date.now() - started) / 1000).toFixed(1)} s`)
      lastError = ''
      doneFor = name
      return true
    } catch (e) {
      const m = String((e as Error)?.message ?? e)
      // Once a day for the same trouble: it's tried again every hour.
      if (!stopped && `${name} ${m}` !== lastError) o.log(`hub: backup failed: ${m}. Trying again every hour`)
      lastError = `${name} ${m}`
      return false
    }
  }

  /** A backup now; at the same time as another it is that one. Never throws; false when it failed. */
  const run = () => running ??= once().finally(() => { running = null })

  // Soon after every start (it replaces a copy from earlier today), then at each new day.
  function schedule(ms: number) {
    timer = setTimeout(async () => {
      if (doneFor !== `hub-${dayOf(now())}.sqlite`) await run()
      if (!stopped) schedule(o.everyMs ?? 60 * 60_000)
    }, ms)
  }
  return {
    run,
    start() {
      if (o.dir === 'off') return o.log('hub: backups are off (HUB_BACKUP_DIR=off)')
      schedule(o.firstMs ?? 60_000)
    },
    stop() { stopped = true; clearTimeout(timer); child?.kill() },
  }
}

// The copying process: bun hub/backup.ts <hub.sqlite> <new file>. Prints how many messages it holds.
if (import.meta.main) {
  const [from, to] = process.argv.slice(2)
  try {
    const db = new Database(from, { readonly: true })
    db.exec('PRAGMA busy_timeout = 5000')
    db.query('VACUUM INTO ?').run(to)
    db.close()
    chmodSync(to, 0o600)
    const copy = new Database(to, { readonly: true })
    const check = (copy.query('PRAGMA quick_check').get() as { quick_check: string }).quick_check
    if (check !== 'ok') throw new Error(`the copy is damaged: ${check}`)
    const { n } = copy.query('SELECT COUNT(*) AS n FROM messages').get() as { n: number }
    copy.close()
    const fd = openSync(to, 'r')
    fsyncSync(fd)
    closeSync(fd)
    console.log(n)
  } catch (e) {
    console.error(String((e as Error)?.message ?? e))
    process.exit(1)
  }
}
