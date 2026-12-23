// Writes that must not lose or change what the user did.
import { test, expect, afterAll } from 'bun:test'
import { startHub } from './helpers'

const pushes: unknown[] = []
const h = startHub({ sendPush: p => { pushes.push(p) } })
afterAll(() => h.hub.stop())
const agent = async (path: string, body: unknown) => { const r = await h.agent(path, { method: 'POST', body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) } }
const user = async (body: unknown) => { const r = await h.user('/api/messages', { method: 'POST', body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) } }
const row = (id: number) => { const r = h.hub.db.query('SELECT * FROM messages WHERE id = ?').get(id) as any; return { ...r, body: JSON.parse(r.body_json) } }

test('an approval keeps the words that were approved', async () => {
  const { id } = await agent('/agent/send', { kind: 'approval', prompt: 'Delete branch kite?', detail: 'merged last week' })
  // Open, it can be edited; an answer to the text before the edit isn't taken.
  expect((await agent('/agent/update', { id, prompt: 'Delete branch kite-old?' })).status).toBe(200)
  expect(await user({ kind: 'answer', to: id, edited_at: null, answers: { approval: ['Approve'] } })).toMatchObject({ status: 409, code: 'card_changed' })
  const a = await user({ kind: 'answer', to: id, edited_at: row(id).edited_at, answers: { approval: ['Approve'] } })
  expect(a.status).toBe(201)
  expect(row(a.id).body).toEqual({ to: id, answers: { approval: ['Approve'] }, prompt: 'Delete branch kite-old?', detail: 'merged last week' })
  expect(await agent('/agent/update', { id, prompt: 'Delete ALL branches?' })).toMatchObject({ status: 409, error: 'already answered' })
  expect(row(id).body.prompt).toBe('Delete branch kite-old?')

  const closed = (await agent('/agent/send', { kind: 'approval', prompt: 'Ship it?' })).id
  await agent('/agent/resolve', { id: closed })
  expect((await agent('/agent/update', { id: closed, detail: 'now?' })).status).toBe(409)
  // An app that doesn't send edited_at answers as before.
  const plain = (await agent('/agent/send', { kind: 'approval', prompt: 'Merge?' })).id
  await agent('/agent/update', { id: plain, prompt: 'Merge now?' })
  expect((await user({ kind: 'answer', to: plain, answers: { approval: ['Not yet'] } })).status).toBe(201)
  // A question's edit says that it did nothing.
  const qid = (await agent('/agent/send', { kind: 'question', questions: [{ prompt: 'Red or blue?', options: ['Red', 'Blue'] }] })).id
  const r = await agent('/agent/update', { id: qid, prompt: 'Green?' })
  expect(r.status).toBe(400)
  expect(r.error).toContain('superseded_by')
})

test('an answer that cannot be saved leaves the card open, to be answered again', async () => {
  const { id } = await agent('/agent/send', { kind: 'approval', prompt: 'Restart the harbor server?' })
  const before = row(id).body_json
  for (const body of [{ kind: 'answer', to: id, answers: { approval: ['Approve'] } }, { kind: 'answer', to: id, dismiss: true }]) {
    h.hub.db.exec(`CREATE TRIGGER no_answers BEFORE INSERT ON messages WHEN NEW.kind = 'answer' BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
    expect((await user(body)).status).toBe(500)
    expect(row(id).body_json).toBe(before)
    h.hub.db.exec('DROP TRIGGER no_answers')
  }
  expect((await user({ kind: 'answer', to: id, answers: { approval: ['Approve'] } })).status).toBe(201)
  expect(row(id).body.answered).toBe('Approve')
  // A message and its search text too: all or nothing.
  const n = () => (h.hub.db.query('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n
  const count = n()
  h.hub.db.exec('ALTER TABLE messages_fts RENAME TO fts_away')
  expect((await user({ kind: 'text', text: 'hello' })).status).toBe(500)
  h.hub.db.exec('ALTER TABLE fts_away RENAME TO messages_fts')
  expect(n()).toBe(count)
  expect((await user({ kind: 'text', text: 'hello' })).status).toBe(201)
})

test('the agent sending again with the same client_id posts once', async () => {
  pushes.length = 0
  const m = { kind: 'text', text: 'The map is ready', client_id: 'call-1' }
  const first = await agent('/agent/send', m), again = await agent('/agent/send', { ...m, files: ['/no/such/file'] })
  expect(first.status).toBe(201)
  expect(again).toEqual({ status: 200, id: first.id, duplicate: true })
  expect(pushes.length).toBe(1)
  // The app's own ids are apart from the agent's; without one every send posts.
  expect((await user({ kind: 'text', text: 'thanks', client_id: 'call-1' })).status).toBe(201)
  expect((await agent('/agent/send', { kind: 'text', text: 'x' })).id).not.toBe((await agent('/agent/send', { kind: 'text', text: 'x' })).id)
})

test('/agent/threads sets titles and states and takes nothing away', async () => {
  const topics = [{ id: 'kite-map', title: 'Map', lane: 'you', detail: 'pick one', project: 'Kite', history: ['a'], updated: 5 }, { id: 'kite-old', title: 'Old', lane: 'mine', project: 'Kite' }]
  await agent('/agent/topics', topics)
  await agent('/agent/topics', topics.slice(0, 1)) // kite-old closes
  const meta = (id: string) => h.hub.db.query('SELECT * FROM thread_meta WHERE id = ?').get(id) as any
  const map = meta('kite-map'), old = meta('kite-old')
  expect(old.closed).toBeGreaterThan(0)
  expect(await agent('/agent/threads', [{ id: 'kite-map', title: 'Map tiles', state: 'waiting' }, { id: 'lisbon', title: 'Lisbon' }])).toMatchObject({ status: 200, count: 2 })
  expect(meta('kite-map')).toEqual({ ...map, title: 'Map tiles', state: 'waiting' })
  expect(meta('kite-old')).toEqual(old)
  expect(meta('lisbon')).toMatchObject({ title: 'Lisbon', state: null })
  await agent('/agent/threads', [{ id: 'kite-map' }]) // no title given: kept; no state: cleared, as before
  expect(meta('kite-map')).toEqual({ ...map, title: 'Map tiles', state: null })
})

test('reactions are found by an index, not by reading every message', () => {
  const plan = h.hub.db.query(`EXPLAIN QUERY PLAN SELECT sender, json_extract(body_json, '$.to') AS target, json_extract(body_json, '$.emoji') AS emoji
    FROM messages WHERE kind = 'reaction' AND json_extract(body_json, '$.to') IN (?,?) ORDER BY id`).all(1, 2) as { detail: string }[]
  expect(plan.map(p => p.detail).join('\n')).toContain('USING INDEX messages_reactions')
})
