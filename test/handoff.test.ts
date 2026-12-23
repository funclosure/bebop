// A message handed to a session that dies before reading it.
import { expect, test } from 'bun:test'
import { startHub, readSSE } from './helpers'

const post = (f: any, path: string, body: unknown, session?: string) => f(path, { method: 'POST', body: JSON.stringify(body), headers: session ? { 'x-agent-session': session } : {} })
const say = async (h: any, text: string) => (await (await post(h.user, '/api/messages', { kind: 'text', text })).json()).id as number
const offered = async (h: any, id: number) => {
  const got = await readSSE(await h.agent('/agent/stream'), e => e.some(m => m.data.id === id), 600).catch(() => [])
  return got.find(m => m.data.id === id)?.data ?? null
}

test('the next session gets it again, flagged; the same session’s next hook means it was read', async () => {
  const h = startHub()
  await post(h.agent, '/agent/presence', { state: 'working' }, 'one')
  const id = await say(h, 'Book the train')
  await post(h.agent, '/agent/handed', { ids: [id] })
  await post(h.agent, '/agent/companion', { engine: 'Claude Code' }) // a new session starting: read nothing yet
  await post(h.agent, '/agent/presence', { state: 'thinking' }, 'two')
  expect(await offered(h, id)).toMatchObject({ id, redelivered: true })
  await post(h.agent, '/agent/handed', { ids: [id] })
  await post(h.agent, '/agent/presence', { state: 'working' }, 'two')
  expect(await offered(h, id)).toBeNull()
  await h.hub.stop()
})

test('two sessions talking at once don’t send a message round and round: it’s offered again once', async () => {
  const h = startHub()
  await post(h.agent, '/agent/presence', { state: 'working' }, 'one')
  const id = await say(h, 'Water the plants')
  for (const s of ['two', 'one']) { await post(h.agent, '/agent/handed', { ids: [id] }); await post(h.agent, '/agent/presence', { state: 'working' }, s) }
  expect(await offered(h, id)).toBeNull()
  await h.hub.stop()
})

test('hooks without a session id work as before', async () => {
  const h = startHub()
  const id = await say(h, 'Hello')
  await post(h.agent, '/agent/handed', { ids: [id] })
  await post(h.agent, '/agent/presence', { state: 'working' })
  expect(await offered(h, id)).toBeNull()
  await h.hub.stop()
})

test('after a hub restart, a message that was handed over comes back flagged; one that wasn’t doesn’t', async () => {
  const h = startHub()
  const a = await say(h, 'First')
  await post(h.agent, '/agent/handed', { ids: [a] })
  const b = await say(h, 'Second')
  await h.hub.stop()
  const h2 = startHub({ dataDir: h.dataDir })
  expect((await offered(h2, a))?.redelivered).toBe(true)
  expect((await offered(h2, b))?.redelivered).toBeUndefined()
  await h2.hub.stop()
})

const hook = (h: any, session: string, state: string, edge?: string) => h.agent('/agent/presence', { method: 'POST', body: JSON.stringify({ state }), headers: { 'x-agent-session': session, ...(edge ? { 'x-agent-edge': edge } : {}) } })
for (const edge of ['start', 'end']) test(`a session's ${edge} offers it again, also under the same id (resumed after a crash)`, async () => {
  const h = startHub()
  await hook(h, 'one', 'working')
  const id = await say(h, 'Book the train')
  await post(h.agent, '/agent/handed', { ids: [id] })
  await hook(h, 'one', 'idle', edge)
  await hook(h, 'one', 'thinking')
  expect(await offered(h, id)).toMatchObject({ id, redelivered: true })
  await h.hub.stop()
})

test('the session is remembered over a hub restart: the next one doesn’t confirm for it, the same one does', async () => {
  const h = startHub()
  await hook(h, 'one', 'working'); await h.hub.stop()
  const h2 = startHub({ dataDir: h.dataDir })
  const id = await say(h2, 'Book the train')
  await post(h2.agent, '/agent/handed', { ids: [id] })
  await hook(h2, 'two', 'thinking')
  expect(await offered(h2, id)).toMatchObject({ redelivered: true })
  const b = await say(h2, 'And back')
  await post(h2.agent, '/agent/handed', { ids: [b] })
  await hook(h2, 'two', 'thinking')
  expect(await offered(h2, b)).toBeNull()
  await h2.hub.stop()
})

test('right after a hub restart the watcher’s own session counts, not the remembered one', async () => {
  const h = startHub()
  await hook(h, 'one', 'working'); await h.hub.stop()
  const h2 = startHub({ dataDir: h.dataDir })
  const id = await say(h2, 'Book the train')
  await post(h2.agent, '/agent/handed', { ids: [id] }, 'two')
  await hook(h2, 'two', 'thinking')
  expect(await offered(h2, id)).toBeNull()
  await h2.hub.stop()
})
