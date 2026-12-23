// Passkey lock recovery, run on the hub machine: `bun scripts/passkeys.ts [list|remove <id>|off]`.
// `off` removes every passkey (and session), which turns the lock off until a new one is registered.
import { Database } from 'bun:sqlite'
import { join } from 'path'

const db = new Database(join(process.env.HUB_DATA_DIR ?? join(import.meta.dir, '..', 'data'), 'hub.sqlite'))
db.exec('PRAGMA busy_timeout = 5000') // the hub may be writing
const [cmd = 'list', id] = process.argv.slice(2)
const day = (ts: number | null) => ts ? new Date(ts).toISOString().slice(0, 16).replace('T', ' ') : '-'
if (cmd === 'list') {
  for (const p of db.query('SELECT id, login, name, created, last_used FROM passkeys ORDER BY created').all() as any[])
    console.log(`${p.id}  ${p.name ?? ''}  ${p.login}  created ${day(p.created)}  last used ${day(p.last_used)}`)
} else if (cmd === 'remove' && id) {
  const gone = db.query('DELETE FROM passkeys WHERE id = ?').run(id).changes
  // Every app locks: which passkey opened a session may not be known. The hub cuts their open streams within a minute.
  // Its notifications end too, and those from before the hub noted whose they were: a device in use signs up again when it opens the app.
  if (gone) { db.exec('DELETE FROM auth_sessions'); try { db.query('DELETE FROM push_subs WHERE passkey = ? OR passkey IS NULL').run(id) } catch {} } // a hub before that column
  console.log(gone ? 'removed (every app has to unlock again)' : 'no such passkey')
} else if (cmd === 'off') {
  db.exec('DELETE FROM passkeys; DELETE FROM auth_sessions')
  console.log('lock off: no passkeys left')
} else {
  console.log('usage: bun scripts/passkeys.ts [list|remove <id>|off]')
  process.exit(1)
}
