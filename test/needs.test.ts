import { test, expect } from 'bun:test'
import { startHub, readSSE } from './helpers'
import type { Pane, PaneProvider } from '../hub/panes'
// @ts-ignore: plain JS module of the PWA
import { orderNeeds, keepLater, localNeeds } from '../web/needs.js'

const pane = (id: string, status: Pane['status']): Pane => ({ id, title: `t ${id}`, agent: 'claude', status, cwd: '/w/kite', project: 'kite', focused: false })

test('needs: open cards and blocked sessions, oldest first; answered, closed, dismissed and archived ones are not in it', async () => {
  let list = [pane('a', 'blocked'), pane('b', 'working')]
  const pushes: any[] = []
  const provider = { list: async () => list, screen: async () => '', keys: async () => {}, text: async () => {}, prompt: async () => {} } as unknown as PaneProvider
  const { hub, user, agent } = startHub({ paneProvider: provider, paneTiming: { fastMs: 20, slowMs: 20 }, sendPush: (p: any) => { pushes.push(p) } })
  const post = (path: string, b: unknown) => agent(path, { method: 'POST', body: JSON.stringify(b) }).then(r => r.json())
  const answer = (b: unknown) => user('/api/messages', { method: 'POST', body: JSON.stringify({ kind: 'answer', ...b as object }) })
  const items = async () => (await (await user('/api/needs')).json()).items
  const keys = async () => (await items()).map((x: any) => x.key)
  try {
    await post('/agent/threads', { threads: [{ id: 'kite-map', title: 'Map tiles', lane: 'you' }] })
    const q = await post('/agent/send', { kind: 'question', thread: 'kite-map', questions: [{ id: 'q', prompt: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] })
    const a = await post('/agent/send', { kind: 'approval', prompt: 'Go live?' })
    const c = await post('/agent/send', { kind: 'approval', prompt: 'Old one?' })
    const d = await post('/agent/send', { kind: 'approval', prompt: 'Dismiss me?' })
    await post('/agent/send', { kind: 'text', text: 'Only news', thread: 'kite-map' })
    await Bun.sleep(60)
    expect((await keys()).toSorted()).toEqual([`card:${q.id}`, `card:${a.id}`, `card:${c.id}`, `card:${d.id}`, 'pane:a'].toSorted())
    expect((await keys()).filter((k: string) => k.startsWith('card'))[0]).toBe(`card:${q.id}`)
    expect((await items()).find((x: any) => x.key === 'pane:a')).toMatchObject({ type: 'session', pane: 'a', title: 't a', project: 'kite' })

    // A card's notification names its topic, keeps its own place, and carries the count.
    expect(pushes.find(p => p.id === q.id)).toMatchObject({ title: 'Needs you: Map tiles', tag: `card:${q.id}`, card: true })
    expect(pushes.find(p => p.body === 'Only news')).toMatchObject({ thread: 'kite-map' })
    expect(pushes.find(p => p.body === 'Only news').tag).toBeUndefined()
    expect(pushes.at(-1).needs).toBeGreaterThanOrEqual(4)

    await post('/agent/resolve', { id: c.id, reason: 'done another way' })
    expect((await answer({ to: d.id, dismiss: true })).status).toBe(201)
    expect((await answer({ to: a.id, answers: { approval: ['Change: blue, not red'] } })).status).toBe(201)
    list = [pane('a', 'working'), pane('b', 'working')]
    await Bun.sleep(80)
    expect(await keys()).toEqual([`card:${q.id}`])
    expect((await user('/api/threads/kite-map/archive', { method: 'POST' })).status).toBe(200)
    expect(await keys()).toEqual([])
  } finally { hub.stop() }
})

test('needs: the app hears about a new and an answered card, once for a burst', async () => {
  const { hub, user, agent } = startHub()
  try {
    const events = readSSE(await user('/api/events'), all => all.filter(e => e.event === 'needs').length >= 2)
    await Bun.sleep(50)
    await Promise.all([1, 2, 3].map(i => agent('/agent/send', { method: 'POST', body: JSON.stringify({ kind: 'approval', prompt: `n ${i}` }) })))
    await Bun.sleep(120)
    const open = (await (await user('/api/needs')).json()).items
    await user('/api/messages', { method: 'POST', body: JSON.stringify({ kind: 'answer', to: open[0].message.id, answers: { approval: ['Approve'] } }) })
    expect((await events).filter(e => e.event === 'needs').map(e => e.data.items.length)).toEqual([3, 2])
  } finally { hub.stop() }
})

test('needs: Later puts an item at the end until it leaves the list; an older hub’s list is made from what is loaded', () => {
  const items = ['a', 'b', 'c'].map(key => ({ key }))
  expect(orderNeeds(items, { a: 2, b: 1 }).map((x: any) => x.key)).toEqual(['c', 'b', 'a'])
  expect(keepLater([{ key: 'b' }], { a: 2, b: 1 })).toEqual({ b: 1 })
  expect(localNeeds([{ id: 7, ts: 50 }], [{ ...pane('x', 'blocked'), changed: 10 }, pane('y', 'idle')]).map((x: any) => x.key)).toEqual(['pane:x', 'card:7'])
})

test('read on one device: the others get the new unread counts', async () => {
  const { hub, user, agent } = startHub()
  try {
    const { id } = await (await agent('/agent/send', { method: 'POST', body: JSON.stringify({ kind: 'text', text: 'hi', thread: 'kite-map' }) })).json()
    const unread = (e: any) => e.event === 'threads' ? e.data.threads?.find((t: any) => t.id === 'kite-map')?.unread : undefined
    const other = readSSE(await user('/api/events'), all => all.some(e => unread(e) === 0))
    await Bun.sleep(20)
    await user('/api/read', { method: 'POST', body: JSON.stringify({ thread: 'kite-map', last_id: id }) })
    expect((await other).some(e => unread(e) === 0)).toBe(true)
  } finally { hub.stop() }
})
