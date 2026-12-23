import { test, expect } from 'bun:test'
import { createOutbox } from '../web/outbox.js'

function storage(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init))
  return { get length() { return m.size }, key: (i: number) => [...m.keys()][i] ?? null, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v) }, removeItem: (k: string) => { m.delete(k) }, m }
}
const memBlobs = () => { const m = new Map<string, any>(); return { m, put: async (k: string, v: any) => { m.set(k, v) }, get: async (k: string) => m.get(k) ?? null, remove: async (k: string) => { m.delete(k) } } }
// One lock per name, as navigator.locks gives every window.
function webLocks() { const q = new Map<string, Promise<any>>(); return { request: (n: string, f: () => any) => { const p = (q.get(n) ?? Promise.resolve()).then(f, f); q.set(n, p.catch(() => {})); return p } } }
const settle = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); await Bun.sleep(5); for (let i = 0; i < 60; i++) await Promise.resolve() }
const gate = () => { let open!: () => void; const p = new Promise<void>(r => { open = r }); return { p, open } }

test('a message added while another is on its way is sent too, in order', async () => {
  const sent: string[] = [], g = gate()
  const o = createOutbox({ storage: storage(), blobs: memBlobs(), upload: async () => ({}), deliver: async (x: any) => { if (!sent.length) await g.p; sent.push(x.payload.text); return 'sent' } } as any)
  o.add({ kind: 'text', text: 'one' }); await settle(); o.add({ kind: 'text', text: 'two' })
  g.open(); await settle()
  expect(sent).toEqual(['one', 'two'])
  expect(o.list()).toEqual([])
})

test("two windows: neither erases the other's message, and each goes out once", async () => {
  const s = storage(), locks = webLocks(), sent: string[] = []
  let online = false
  const make = () => createOutbox({ storage: s, blobs: memBlobs(), locks, upload: async () => ({}), timer: (() => 0) as any, deliver: async (x: any) => { if (!online) return 'wait'; sent.push(x.payload.text); return 'sent' } } as any)
  const a = make(), b = make()
  a.add({ kind: 'text', text: 'from a' }); await settle()
  online = true
  b.add({ kind: 'text', text: 'from b' }); await settle()
  await Promise.all([a.flush(), b.flush()])
  expect(sent.sort()).toEqual(['from a', 'from b'])
  expect(s.length).toBe(0)
})

test('a queue from before v145 is taken over, and a failed message stays until it is tried again', async () => {
  const s = storage({ outbox: JSON.stringify([{ client_id: 'x1', ts: 1, payload: { kind: 'text', text: 'old' } }]) })
  let answer = 'failed'
  const o = createOutbox({ storage: s, blobs: memBlobs(), upload: async () => ({}), deliver: async () => answer } as any)
  expect(s.getItem('outbox')).toBeNull()
  await o.flush()
  expect(o.list().map((x: any) => [x.payload.text, x.failed])).toEqual([['old', true]])
  answer = 'sent'; o.retry('x1'); await settle()
  expect(o.list()).toEqual([])
})

test('a voice note whose upload fails is kept, survives a restart, and never holds up an answer', async () => {
  const s = storage(), blobs = memBlobs(), sent: any[] = []
  let up = false
  const deps = { storage: s, blobs, timer: (f: () => void) => setTimeout(f, 1), upload: async (_: any, b: any) => { if (!up) throw new Error('network'); return { files: [{ id: 'f1' }], payload: { files: ['f1'] }, size: b.length } }, deliver: async (x: any) => { sent.push(x.payload); return 'sent' } } as any
  const o = createOutbox(deps)
  await o.add({ kind: 'voice', duration: 3, thread: 'kite' }, {}, 'AUDIO')
  o.add({ kind: 'answer', to: 5 }); await settle()
  expect(sent.map(x => x.kind)).toEqual(['answer'])
  expect(o.list()).toHaveLength(1)
  up = true
  const later = createOutbox(deps); later.resume(); await settle()
  expect(sent.filter(x => x.kind === 'voice')).toHaveLength(1)
  expect(sent.find(x => x.kind === 'voice')).toMatchObject({ files: ['f1'], thread: 'kite', duration: 3 })
  expect(blobs.m.size).toBe(0)
})

test('storage with no room: the message is still sent', async () => {
  const s = storage(); s.setItem = () => { throw new Error('quota') }
  const sent: string[] = []
  const o = createOutbox({ storage: s, blobs: memBlobs(), upload: async () => ({}), deliver: async (x: any) => { sent.push(x.payload.text); return 'sent' } } as any)
  o.add({ kind: 'text', text: 'kept in memory' }); await settle()
  expect(sent).toEqual(['kept in memory'])
})

test('a recording that can’t be read for a moment is not taken for gone', async () => {
  const s = storage(), blobs = memBlobs(), sent: any[] = [], lost: any[] = []
  let broken = true, now = 1000
  const get = blobs.get; blobs.get = async (id: string) => { if (broken) throw new Error('no database'); return get(id) }
  const o = createOutbox({ storage: s, blobs, now: () => now, lost: (x: any) => lost.push(x), timer: (f: () => void) => setTimeout(f, 1), upload: async () => ({ payload: { files: ['f1'] } }), deliver: async (x: any) => { sent.push(x.payload); return 'sent' } } as any)
  await o.add({ kind: 'voice' }, {}, 'AUDIO'); await settle()
  expect(o.list()).toHaveLength(1); expect(sent).toEqual([])
  broken = false; await settle(); await settle()
  expect(sent).toHaveLength(1)
  // Really gone: kept a while (another window may be storing it), then said out loud.
  blobs.get = async () => null
  await o.add({ kind: 'voice' }, {}, 'AUDIO'); await settle()
  expect(o.list()).toHaveLength(1); expect(lost).toEqual([])
  now += 700_000; o.resume(); await settle()
  expect(o.list()).toEqual([]); expect(lost).toHaveLength(1)
})
