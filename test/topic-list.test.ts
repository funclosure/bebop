// The topic list: read once per change however many apps ask, and never from the whole history.
import { test, expect, afterAll } from 'bun:test'
import { Database } from 'bun:sqlite'
import { join } from 'path'
import { startHub } from './helpers'
import { TOPIC_LAST } from '../hub/server'

const { hub, dataDir, user, agent } = startHub()
afterAll(() => hub.stop())
const list = async () => (await (await user('/api/threads')).json()) as any
const tell = (text: string, thread: string) => agent('/agent/send', { method: 'POST', body: JSON.stringify({ kind: 'text', text, thread, notify: false }) })

test('two open apps asking after one message cost one read; any change is seen at once', async () => {
  await tell('one', 'kite')
  let reads = 0
  const query = hub.db.query.bind(hub.db)
  ;(hub.db as any).query = (sql: string) => { if (sql.startsWith('SELECT * FROM thread_meta')) reads++; return query(sql as any) }
  try {
    await tell('two', 'kite')
    const [a, b] = [await list(), await list()]
    expect(b).toEqual(a)
    expect(a.threads[0]).toMatchObject({ id: 'kite', unread: 2 })
    expect(reads).toBe(1)
    await user('/api/read', { method: 'POST', body: JSON.stringify({ thread: 'kite', last_id: 2 }) })
    expect((await list()).threads[0].unread).toBe(0)
    await agent('/agent/threads/kite', { method: 'POST', body: JSON.stringify({ title: 'Kite plan' }) })
    expect((await list()).threads[0].title).toBe('Kite plan')
    // Another process writes to the file.
    const other = new Database(join(dataDir, 'hub.sqlite'))
    other.exec(`UPDATE thread_meta SET title = 'Kite, again' WHERE id = 'kite'`)
    other.close()
    expect((await list()).threads[0].title).toBe('Kite, again')
  } finally { (hub.db as any).query = query }
})

test('last activity is the newest message per topic, reactions and hidden timer notes left out', () => {
  const add = hub.db.query('INSERT INTO messages (ts, sender, thread, kind, body_json) VALUES (?, ?, ?, ?, ?)')
  for (let i = 0; i < 400; i++) {
    const thread = i % 5 ? `t${(i * 7) % 23}` : null
    if (i % 11 === 0) add.run(1e12 + i, 'user', thread, 'reaction', '{"to":1}')
    else if (i % 13 === 0) add.run(1e12 + i, 'clock', thread, 'timer', i % 2 ? '{"change":"moved"}' : '{"text":"x"}')
    else add.run(1e12 + i, 'agent', thread, 'text', '{"text":"x"}')
  }
  add.run(2e12, 'user', 'only-a-reaction', 'reaction', '{"to":1}')
  const want = hub.db.query(`SELECT thread, MAX(ts) AS updated FROM messages WHERE thread IS NOT NULL AND kind != 'reaction'
    AND NOT (kind = 'timer' AND json_extract(body_json, '$.change') IS NOT NULL) GROUP BY thread`).all()
  expect(hub.db.query(TOPIC_LAST).all()).toEqual(want)
  const plan = (hub.db.query(`EXPLAIN QUERY PLAN ${TOPIC_LAST}`).all() as { detail: string }[]).map(r => r.detail)
  expect(plan.filter(d => /messages/.test(d) && !/^SEARCH messages USING (COVERING )?INDEX messages_thread/.test(d))).toEqual([])
})
