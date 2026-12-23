// What the user sent that the hub doesn't have yet. Each message is a record of its own in
// localStorage ("outbox:<client_id>"), so two open windows can't erase each other's, and only one
// window sends at a time (a Web Lock, where the browser has them; client_id makes a repeat harmless).
// A voice note's audio waits in IndexedDB until it's uploaded, so a reload or another topic can't lose it.
// Everything it touches is passed in, so it runs in a test without a browser.
const PREFIX = 'outbox:'

/** deliver(item) → 'sent' | 'drop' (both leave the queue), 'failed' (kept, needs a tap), 'wait' (try
    again later) or 'stop' (try when asked). upload(item, blob) → the payload fields it adds; it throws
    { permanent: true } when trying again can't help. */
export function createOutbox({ storage, blobs, deliver, upload, changed = () => {}, lost = () => {}, locks = null, uuid = () => crypto.randomUUID(), now = Date.now, timer = setTimeout, untimer = clearTimeout }) {
  const items = new Map(), saved = new Set()
  const read = k => { try { return JSON.parse(storage.getItem(k)) } catch { return null } }
  /** Takes over what other windows added, changed or sent. A message storage had no room for stays here. */
  function sync() {
    const seen = new Set()
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i)
      if (!k?.startsWith(PREFIX)) continue
      const v = read(k)
      if (!v?.client_id) continue
      seen.add(v.client_id); saved.add(v.client_id); items.set(v.client_id, v)
    }
    for (const id of saved) if (!seen.has(id)) { saved.delete(id); items.delete(id) }
  }
  function save(item) {
    items.set(item.client_id, item)
    try { storage.setItem(PREFIX + item.client_id, JSON.stringify(item)); saved.add(item.client_id) } catch {}
  }
  function remove(id) {
    const had = items.get(id)
    items.delete(id); saved.delete(id)
    try { storage.removeItem(PREFIX + id) } catch {}
    if (had?.audio) blobs.remove(id).catch(() => {})
  }
  const list = () => [...items.values()].sort((a, b) => a.ts - b.ts || (a.n ?? 0) - (b.n ?? 0))
  const patch = (id, p) => { const x = items.get(id); if (x) save({ ...x, ...p }); return items.get(id) }

  const run = (name, f) => locks ? locks.request(name, f) : f()
  let sending = false, again = false, backoff = 1000, retry
  /** Sends everything waiting, oldest first, including what's added meanwhile. */
  async function flush() {
    if (sending) { again = true; return }
    sending = true
    untimer(retry)
    try {
      await run('bebop-outbox', async () => {
        sync()
        for (;;) {
          again = false
          const next = list().find(x => !x.failed && !x.audio)
          if (!next) { if (again) continue; break }
          const r = await deliver(next)
          if (r === 'sent' || r === 'drop') { backoff = 1000; remove(next.client_id); changed() }
          else if (r === 'failed') { patch(next.client_id, { failed: true }); changed() }
          else { if (r === 'wait') later(flush); break }
        }
      })
    } finally { sending = false }
  }
  function later(f) { untimer(retry); retry = timer(f, backoff); backoff = Math.min(backoff * 2, 30000) }

  // A voice note uploads beside the queue, so a long one doesn't hold up an answer; then it's sent like the rest.
  const uploading = new Set()
  async function prepare(id) {
    if (uploading.has(id)) return
    uploading.add(id)
    try {
      await run(`bebop-upload:${id}`, async () => {
        for (let wait = 2000; ; wait = Math.min(wait * 2, 30000)) {
          sync()
          const x = items.get(id)
          if (!x?.audio || x.failed) return
          let blob
          try { blob = await blobs.get(id) } catch { // couldn't be read now: it isn't gone
            if (now() - x.ts > 600_000 && wait >= 30000) { patch(id, { failed: true }); changed(); return } // Try again or Discard
            await new Promise(r => timer(r, wait)); continue
          }
          if (!blob) {
            if (now() - x.ts < 600_000) return // another window may still be storing it, or be the only one that has it
            remove(id); lost(x); changed(); return
          }
          try {
            const add = await upload(x, blob)
            if (!items.has(id)) return
            patch(id, { ...add, audio: false, payload: { ...x.payload, ...add.payload } })
            blobs.remove(id).catch(() => {})
            changed()
            return
          } catch (e) {
            if (e?.permanent) { patch(id, { failed: true }); changed(); return }
            if (e?.stop) return
            await new Promise(r => timer(r, wait))
          }
        }
      })
    } finally { uploading.delete(id) }
    flush()
  }

  // Before v145 the whole queue was one array, which the last window to save it won.
  const old = read('outbox')
  if (Array.isArray(old)) { for (const p of old) if (p?.client_id && p.payload) save(p); try { storage.removeItem('outbox') } catch {} }
  sync()

  let n = 0
  return {
    list, sync, flush, remove,
    get: id => items.get(id),
    /** Adds a message and starts sending it. `audio`: a recording to upload first. */
    async add(payload, extra = {}, audio = null) {
      const client_id = uuid()
      const item = { client_id, ts: now(), n: n++, payload: { ...payload, client_id }, ...extra, ...(audio ? { audio: true } : {}) }
      if (audio) { const kept = blobs.put(client_id, audio); save(item); changed(item); await kept } else { save(item); changed(item) }
      audio ? prepare(client_id) : flush()
      return item
    },
    retry(id) { const x = patch(id, { failed: false }); if (x?.audio) prepare(id); else flush(); return x },
    /** On start, back online and after an unlock: everything that's waiting, uploads too. */
    resume() { sync(); for (const x of list()) if (x.audio && !x.failed) prepare(x.client_id); backoff = 1000; return flush() },
  }
}

/** Recordings by id: IndexedDB, and memory when the browser refuses it. */
export function blobStore(idb = globalThis.indexedDB) {
  const mem = new Map()
  let opened
  const db = () => opened ??= new Promise((ok, no) => {
    const r = idb.open('bebop-outbox', 1)
    r.onupgradeneeded = () => r.result.createObjectStore('audio')
    r.onsuccess = () => ok(r.result)
    r.onerror = r.onblocked = () => no(r.error)
  }).catch(e => { opened = undefined; throw e }) // asked again next time
  const run = async (mode, f) => {
    const tx = (await db()).transaction('audio', mode), r = f(tx.objectStore('audio'))
    return new Promise((ok, no) => { tx.oncomplete = () => ok(r.result); tx.onerror = tx.onabort = () => no(tx.error) })
  }
  return {
    // The bytes, not the File: WebKit has lost files kept across a restart.
    async put(id, file) { mem.set(id, file); try { const data = await file.arrayBuffer(); await run('readwrite', s => s.put({ data, name: file.name, type: file.type }, id)) } catch {} },
    async get(id) {
      if (mem.has(id)) return mem.get(id)
      const v = await run('readonly', s => s.get(id))
      return v ? new File([v.data], v.name, { type: v.type }) : null
    },
    async remove(id) { mem.delete(id); try { await run('readwrite', s => s.delete(id)) } catch {} },
  }
}
