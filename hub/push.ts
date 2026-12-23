// Web Push with VAPID. web-push does the encryption and the signed JWT;
// the request itself goes out through fetch.
import webpush from 'web-push'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import type { Database } from 'bun:sqlite'

export type Vapid = { publicKey: string; privateKey: string }

export function loadVapid(file: string): Vapid {
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'))
  const keys = webpush.generateVAPIDKeys()
  writeFileSync(file, JSON.stringify(keys, null, 2) + '\n', { mode: 0o600 })
  return keys
}

/** `tag` replaces an earlier notification with the same tag; `pane` makes a tap open that pane. */
export type PushPayload = { title: string; body: string; thread: string | null; id: number | null; tag?: string; pane?: string; url?: string; card?: boolean; needs?: number }

/** Sends to one device. `gone`: its address has ended, so it's dropped and remembered as dead. */
async function sendTo(db: Database, vapid: Vapid, subject: string, s: { endpoint: string; json: string }, payload: PushPayload): Promise<{ ok: boolean; gone: boolean; status: number | null }> {
  try {
    const d = webpush.generateRequestDetails(JSON.parse(s.json), JSON.stringify(payload), {
      vapidDetails: { subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
      TTL: 24 * 3600,
      urgency: 'high',
    })
    const res = await fetch(d.endpoint, { method: d.method, headers: d.headers as Record<string, string>, body: d.body, signal: AbortSignal.timeout(20_000) })
    const gone = res.status === 404 || res.status === 410
    if (gone) {
      db.query('DELETE FROM push_subs WHERE endpoint = ?').run(s.endpoint)
      db.query('INSERT OR REPLACE INTO push_dead (endpoint, ts) VALUES (?, ?)').run(s.endpoint, Date.now())
    } else if (!res.ok) console.warn(`push: ${res.status} from ${new URL(d.endpoint).host}`)
    return { ok: res.ok, gone, status: res.status }
  } catch (err) {
    console.warn(`push: failed: ${err}`)
    return { ok: false, gone: false, status: null }
  }
}

export async function sendPushToAll(
  db: Database, vapid: Vapid, subject: string, payload: PushPayload,
): Promise<{ sent: number; removed: number; devices: number }> {
  const subs = db.query('SELECT endpoint, json FROM push_subs').all() as { endpoint: string; json: string }[]
  const res = await Promise.all(subs.map(s => sendTo(db, vapid, subject, s, payload)))
  return { sent: res.filter(r => r.ok).length, removed: res.filter(r => r.gone).length, devices: subs.length }
}

/** What the hub knows of a device's address: whether it sends there, and whether that address has ended. */
export function pushStatus(db: Database, endpoint: string): { registered: boolean; gone: boolean } {
  return {
    registered: !!db.query('SELECT 1 FROM push_subs WHERE endpoint = ?').get(endpoint),
    gone: !!db.query('SELECT 1 FROM push_dead WHERE endpoint = ?').get(endpoint),
  }
}

/** One notification to one registered device, with the push service's answer. Null: not registered. */
export async function sendPushTest(db: Database, vapid: Vapid, subject: string, endpoint: string, payload: PushPayload) {
  const s = db.query('SELECT endpoint, json FROM push_subs WHERE endpoint = ?').get(endpoint) as { endpoint: string; json: string } | null
  return s ? sendTo(db, vapid, subject, s, payload) : null
}
