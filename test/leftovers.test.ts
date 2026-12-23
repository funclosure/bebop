import { test, expect } from 'bun:test'
import { readSSE, startHub } from './helpers'
import { spawnRunner } from '../hub/panes'

test('temp folders of a test run go into one that is removed', () => {
  const { hub, dataDir } = startHub()
  expect(dataDir).toContain('/bebop-tests-'); hub.stop()
})

test('without allowed logins only a plain request to localhost gets in', async () => {
  const { hub, user } = startHub()
  expect((await user('/api/threads')).status).toBe(200)
  for (const h of [{ 'x-forwarded-for': '203.0.113.9' }, { 'x-forwarded-host': 'kite.example' }, { 'tailscale-funnel-request': '?1' }]) expect((await user('/api/threads', { headers: h })).status).toBe(403)
  expect((await user('/api/threads', { headers: { host: 'kite.example' } })).status).toBe(403)
  await hub.stop()
})

test('odd requests are refused, not a crash', async () => {
  const { hub, user, agent } = startHub()
  expect((await user('/api/messages?limit=1.5')).status).toBe(200)
  expect((await user('/%E0%A4%A')).status).toBe(400)
  expect((await agent('/agent/send', { method: 'POST', body: JSON.stringify({ kind: 'text', text: 'x', thread: 'k'.repeat(201) }) })).status).toBe(400)
  await hub.stop()
})

test('a command that ignores the signal, or whose child holds the pipes, does not hold anyone up', async () => {
  const at = Date.now()
  await expect(spawnRunner(['/bin/sh', '-c', 'trap "" TERM; sleep 3 & wait; sleep 3'], {}, 100)).rejects.toMatchObject({ code: 'timeout' })
  expect(Date.now() - at).toBeLessThan(1000)
})

test('the user files a message under another topic, or none', async () => {
  const { hub, user, agent } = startHub()
  await agent('/agent/topics', { method: 'POST', body: JSON.stringify({ topics: [{ id: 'kite', title: 'Kite', lane: 'you' }] }) })
  const { id } = await (await agent('/agent/send', { method: 'POST', body: JSON.stringify({ kind: 'text', text: 'A note' }) })).json()
  const move = async (b: unknown) => { const r = await user('/api/messages/move', { method: 'POST', body: JSON.stringify(b) }); return [r.status, (await r.json()).moved] }
  const where = async () => (await (await user('/api/messages')).json()).find((m: any) => m.id === id).thread
  expect(await move({ ids: [id], thread: 'kite' })).toEqual([200, 1]); expect(await where()).toBe('kite')
  expect(await move({ ids: [id], thread: null })).toEqual([200, 1]); expect(await where()).toBeNull()
  expect((await move({ ids: [id], thread: 'nowhere' }))[0]).toBe(404)
  expect((await move({ ids: [id] }))[0]).toBe(400)
  await hub.stop()
})

test('a move is undone also when the topic was gone without the message', async () => {
  const { hub, user, agent } = startHub()
  const { id } = await (await agent('/agent/send', { method: 'POST', body: JSON.stringify({ kind: 'text', text: 'Alone', thread: 'fresh' }) })).json()
  const move = (thread: string | null) => user('/api/messages/move', { method: 'POST', body: JSON.stringify({ ids: [id], thread }) })
  expect((await move(null)).status).toBe(200)
  expect((await (await user('/api/threads')).json()).threads).toEqual([])
  expect((await move('fresh')).status).toBe(200)
  expect((await (await user('/api/threads')).json()).threads.map((t: any) => t.id)).toEqual(['fresh'])
  await hub.stop()
})

test('an app that asks for it gets the topic list short and compressed, and only a word when it changed', async () => {
  const { hub, user, agent } = startHub()
  const topics = (detail: string) => agent('/agent/topics', { method: 'POST', body: JSON.stringify({ topics: [{ id: 'kite', title: 'Kite', lane: 'you', detail, history: ['Set up'] }, { id: 'harbor', title: 'Harbor', lane: 'mine', detail: 'x'.repeat(3000), history: ['Asked Ada'] }] }) })
  await topics('Pick one')
  await agent('/agent/send', { method: 'POST', body: JSON.stringify({ kind: 'text', text: 'Hello', thread: 'kite' }) })
  const res = await user('/api/threads?lean=1', { headers: { 'accept-encoding': 'gzip' } })
  expect(res.headers.get('content-encoding')).toBe('gzip')
  const list = await res.json(), again = () => user(`/api/threads?lean=1&have=${list.tag}`).then(r => r.json())
  expect(await again()).toEqual({ same: list.tag })
  const by = Object.fromEntries(list.threads.map((t: any) => [t.id, t.history]))
  expect(by).toEqual({ kite: [], harbor: ['Asked Ada'] }) // no messages yet: its page shows them
  expect((await (await user('/api/threads')).json()).threads.find((t: any) => t.id === 'kite').history).toEqual(['Set up'])
  const plain = await user('/api/threads', { headers: { 'accept-encoding': 'identity' } })
  expect(plain.headers.get('content-encoding')).toBeNull()
  const short = readSSE(await user('/api/events?lean=1'), e => e.some(x => x.event.startsWith('threads')), 2000), long = readSSE(await user('/api/events'), e => e.some(x => x.event.startsWith('threads')), 2000)
  await topics('Pick another')
  expect((await short).filter(x => x.event.startsWith('threads'))).toMatchObject([{ event: 'threads-changed', data: {} }])
  expect((await again()).threads).toHaveLength(2)
  expect((await long).find(x => x.event === 'threads')!.data.threads).toHaveLength(2)
  await hub.stop()
})
