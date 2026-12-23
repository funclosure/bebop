import { test, expect, beforeAll, afterAll } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { join } from 'path'
import { startHub } from './helpers'
import { renderHistory } from '../channel/server'

const { hub, dataDir, user } = startHub()
const notes: any[] = []
let client: Client

async function waitFor<T>(fn: () => T | undefined, ms = 5000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() > end) throw new Error('timed out')
    await Bun.sleep(25)
  }
}
const delivered = (id: number) => (hub.db.query('SELECT delivered_at FROM messages WHERE id = ?').get(id) as any)?.delivered_at

let early: any
beforeAll(async () => {
  // Sent while no agent is connected: must arrive once the channel starts.
  early = await (await user('/api/messages', { method: 'POST', body: JSON.stringify({ kind: 'text', text: 'sent while you were away' }) })).json()

  client = new Client({ name: 'test-host', version: '0.0.0' })
  client.fallbackNotificationHandler = async n => { notes.push(n) }
  await client.connect(new StdioClientTransport({
    command: 'bun',
    args: [join(import.meta.dir, '..', 'channel', 'server.ts')],
    env: { ...process.env, HUB_URL: hub.url, HUB_TOKEN_FILE: join(dataDir, 'agent.token'), MCP_PROTOCOL_NEGOTIATION: 'legacy' } as Record<string, string>,
    stderr: 'ignore',
  }))
})

afterAll(async () => {
  await client?.close()
  hub.stop()
})

test('declares the channel capability and lists the tools', async () => {
  const caps = client.getServerCapabilities()
  expect(caps?.experimental?.['claude/channel']).toEqual({})
  expect(caps?.experimental?.['claude/channel/permission']).toBeUndefined()
  const tools = (await client.listTools()).tools.map(t => t.name).sort()
  expect(tools).toEqual(['approve', 'ask', 'cancel_timer', 'history', 'presence', 'progress', 'react', 'reply', 'resolve', 'schedule', 'set_commands', 'set_peers', 'set_tasks', 'set_threads', 'timers', 'topic'])
  expect(client.getInstructions()).toContain('<channel source="hub"')
})

test('a message sent while disconnected is delivered and acked', async () => {
  const n = await waitFor(() => notes.find(x => x.params.meta.message_id === String(early.id)))
  expect(n.method).toBe('notifications/claude/channel')
  expect(n.params.content).toBe('sent while you were away')
  await waitFor(() => delivered(early.id))
})

test('a user message arrives as a channel notification with meta, then is acked', async () => {
  const fd = new FormData()
  fd.append('file', new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'circled.png', { type: 'image/png' }))
  const [file] = await (await fetch(hub.url + '/api/upload', { method: 'POST', body: fd })).json()
  const sent = await (await user('/api/messages', {
    method: 'POST',
    body: JSON.stringify({ kind: 'text', text: 'this one', thread: 'design', reply_to: early.id, files: [file.id] }),
  })).json()

  const n = await waitFor(() => notes.find(x => x.params.meta.message_id === String(sent.id)))
  expect(n.params.content).toBe('this one')
  const meta = n.params.meta
  expect(meta).toMatchObject({ chat_id: 'hub', kind: 'text', thread: 'design', user: 'local', reply_to: String(early.id), reply_to_text: 'sent while you were away', file_names: 'circled.png' })
  expect(meta.image_path.startsWith(join(dataDir, 'files'))).toBe(true)
  expect(meta.file_paths).toBe(meta.image_path)
  expect(Object.keys(meta).every(k => /^[A-Za-z0-9_]+$/.test(k))).toBe(true)
  expect(n.params.content).not.toContain(meta.image_path)
  await waitFor(() => delivered(sent.id))
})

test('a voice note arrives with voice_path and voice_duration', async () => {
  const fd = new FormData()
  fd.append('file', new File([new Uint8Array(512)], 'voice.webm', { type: 'audio/webm' }))
  const [file] = await (await fetch(hub.url + '/api/upload', { method: 'POST', body: fd })).json()
  const sent = await (await user('/api/messages', { method: 'POST', body: JSON.stringify({ kind: 'voice', files: [file.id], duration: 3.4 }) })).json()
  const n = await waitFor(() => notes.find(x => x.params.meta.message_id === String(sent.id)))
  expect(n.params.meta).toMatchObject({ kind: 'voice', voice_duration: '3.4' })
  expect(n.params.meta.voice_path).toEndWith('.webm')
  expect(n.params.content).toBe('(voice message, 3.4s, no transcript: off)')
})

test('tools write to the hub; an answer comes back rendered', async () => {
  const r = await client.callTool({ name: 'reply', arguments: { text: '**Hi**', thread: 'design', notify: false } })
  expect((r.content as any)[0].text).toMatch(/^sent \(id: \d+\)$/)

  const asked = await client.callTool({
    name: 'ask',
    arguments: {
      thread: 'design', notify: false,
      questions: [
        { id: 'pace', header: 'Pacing', prompt: 'How fast?', options: [{ label: 'Gentle', recommended: true }, { label: 'Brisk' }] },
        { id: 'mode', header: 'Mode', prompt: 'Which?', options: [{ label: 'Listen' }] },
      ],
    },
  })
  const qid = Number(/id: (\d+)/.exec((asked.content as any)[0].text)![1])
  await user('/api/messages', { method: 'POST', body: JSON.stringify({ kind: 'answer', to: qid, answers: { pace: ['Gentle'], mode: { other: 'try both' } } }) })
  const n = await waitFor(() => notes.find(x => x.params.meta.kind === 'answer'))
  expect(n.params.content).toBe(`Answer to question ${qid} — Pacing: Gentle; Mode: Other: 'try both'`)
  expect(n.params.meta.answer_to).toBe(String(qid))

  const p = await client.callTool({ name: 'progress', arguments: { text: 'Building' } })
  const pid = /id: (\d+)/.exec((p.content as any)[0].text)![1]
  await client.callTool({ name: 'progress', arguments: { id: pid, text: 'Building\nDone', done: true } })
  const list = await (await user('/api/messages?limit=20')).json()
  expect(list.find((m: any) => m.id === Number(pid)).body).toEqual({ text: 'Building\nDone', done: true })

  await client.callTool({ name: 'react', arguments: { message_id: String(early.id), emoji: '👀' } })
  const h = await client.callTool({ name: 'history', arguments: { limit: 50 } })
  expect((h.content as any)[0].text).toContain('reactions: 👀 by agent')

  const t = await client.callTool({ name: 'set_threads', arguments: { threads: [{ id: 'design', title: 'Design', state: 'open' }] } })
  expect((t.content as any)[0].text).toBe('threads set (1)')

  const c = await client.callTool({ name: 'set_commands', arguments: { commands: [{ name: 'new', description: 'Fresh session' }] } })
  expect((c.content as any)[0].text).toBe('commands set (1)')
  expect((await (await user('/api/commands')).json()).commands).toEqual([{ name: 'new', description: 'Fresh session' }])
  const pe = await client.callTool({ name: 'set_peers', arguments: { peers: [{ name: 'app-1', state: 'busy', detail: 'Building' }] } })
  expect((pe.content as any)[0].text).toBe('peers set (1)')
  expect((await (await user('/api/peers')).json()).peers).toEqual([{ name: 'app-1', state: 'busy', detail: 'Building' }])
  const ta = await client.callTool({ name: 'set_tasks', arguments: { tasks: [{ id: 'build', title: 'Build 1.4.2', state: 'running', started: '2026-10-20T10:00:00.000Z' }] } })
  expect((ta.content as any)[0].text).toBe('tasks set (1)')
  expect((await (await user('/api/tasks')).json()).tasks).toEqual([{ id: 'build', title: 'Build 1.4.2', state: 'running', started: '2026-10-20T10:00:00.000Z' }])
})

test('reply and ask upload local files through the channel', async () => {
  const p = join(dataDir, 'clip.png')
  await Bun.write(p, Buffer.from('89504e470d0a1a0a', 'hex'))
  const text = (r: any) => r.content[0].text as string
  const sent = await client.callTool({ name: 'reply', arguments: { text: 'see', files: [p], notify: false } })
  const id = Number(text(sent).match(/id: (\d+)/)![1])
  const msg = (await (await user('/api/messages?limit=10')).json()).find((x: any) => x.id === id)
  expect(msg.files[0]).toMatchObject({ name: 'clip.png', mime: 'image/png' })

  const asked = await client.callTool({ name: 'ask', arguments: { notify: false, questions: [{ id: 'a', prompt: 'Which?', options: [{ label: 'This', image: p }] }] } })
  expect(text(asked)).toStartWith('asked')

  const missing = await client.callTool({ name: 'reply', arguments: { text: 'x', files: [join(dataDir, 'nope.png')] } })
  expect(text(missing)).toContain('no such file')
})

const call = async (name: string, args: Record<string, unknown>) => {
  const r = await client.callTool({ name, arguments: args })
  return { text: (r.content as any)[0].text as string, failed: !!r.isError }
}
const rows = () => (hub.db.query('SELECT COUNT(*) AS n FROM messages').get() as any).n as number
const stored = async (text: string) => {
  const id = Number(/id: (\d+)/.exec(text)![1])
  return (await (await user('/api/messages?limit=50')).json()).find((m: any) => m.id === id)
}

test('arguments that can only mean one thing are put right, not dropped', async () => {
  const p = join(dataDir, 'one.png')
  await Bun.write(p, Buffer.from('89504e470d0a1a0a', 'hex'))
  for (const files of [p, JSON.stringify([p]), [p]]) {
    const r = await call('reply', { text: 'see', files, notify: 'false' })
    expect(r.text).toMatch(/^sent \(id: \d+\)$/)
    expect((await stored(r.text)).files).toHaveLength(1)
  }
  const quoted = await call('reply', { text: 'about that', reply_to: `#${early.id}`, chat_id: 'hub' })
  expect(quoted.text).toMatch(/^sent \(id: \d+\)$/)
  expect((await stored(quoted.text)).reply_to).toBe(early.id)
  expect((await call('reply', { files: [p] })).text).toMatch(/^sent \(id: \d+\)$/) // no text, as before

  const asked = await call('ask', { questions: JSON.stringify([{ prompt: 'Which?', multi: 'false', options: ['This', { label: 'That' }] }]) })
  expect((await stored(asked.text)).body.questions).toEqual([{ id: 'q1', prompt: 'Which?', multi: false, options: [{ label: 'This' }, { label: 'That' }] }])

  const bubble = await call('progress', { text: 'Building', done: 'false' })
  expect((await stored(bubble.text)).body.done).toBe(false)
  const id = /id: (\d+)/.exec(bubble.text)![1]
  expect((await call('progress', { id: `#${id}`, done: true })).text).toBe(`updated (id: ${id}), done`) // no text, as before
  expect((await stored(bubble.text)).body).toEqual({ text: 'Building', done: true })
})

test('arguments that would be lost are refused by name, and nothing is sent', async () => {
  const before = rows()
  for (const [tool, args, says] of [
    ['reply', { text: 'x', files: { path: '/a.png' } }, 'files must be a list of strings'],
    ['reply', { text: 'x', files: 'a.png' }, 'files must be a list of strings, like ["…"], got string "a.png"'],
    ['reply', { text: 'x', files: ['a.png'] }, 'absolute path'],
    ['reply', { text: 'x', files: [null] }, 'files[0] must be text, got nothing'],
    ['reply', { text: 'x', reply_to: 'the last one' }, 'reply_to must be an id such as 12, got string "the last one"'],
    ['reply', { text: 'x', notify: 'later' }, 'notify must be true or false'],
    ['reply', {}, 'text is required'],
    ['ask', { questions: [{ id: 'a', prompt: 'Which?' }] }, 'questions[0].options is required'],
    ['ask', { questions: [{ id: 'a', prompt: 'Which?', options: [{ title: 'This' }] }] }, 'questions[0].options[0].label is required'],
    ['ask', { questions: 'Which?' }, 'questions must be a list'],
    ['approve', { prompt: 'Ship?', options: [{ label: 'Yes' }] }, 'options[0] must be text'],
    ['react', { message_id: String(early.id) }, 'emoji is required'],
    ['react', { message_id: '', emoji: '👀' }, 'message_id is required'],
    ['progress', { id: 'build', text: 'x' }, 'id must be an id such as 12'],
    ['set_tasks', {}, 'tasks is required'],
  ] as const) {
    const r = await call(tool, args as any)
    expect([says, r.failed, r.text.includes(says)]).toEqual([says, true, true])
    expect(r.text).toStartWith(`${tool} failed: `)
  }
  expect(rows()).toBe(before)
})

test('the result names an argument the tool lacks, and entries a list left out', async () => {
  const r = await call('reply', { text: 'x', topic: 'design', notify: false })
  expect(r.failed).toBe(false)
  expect(r.text).toMatch(/^sent \(id: \d+\)\. Ignored, not arguments of reply: topic \(it takes text, files, thread, /)
  expect((await call('set_tasks', { tasks: [{ id: 'a', title: 'Build', state: 'blocked' }, { title: 'Test the kite', state: 'running' }, { id: 'c' }] })).text)
    .toBe('tasks set (1); not shown: entry 2 "Test the kite" (no id), entry 3 "c" (no title); shown as running, since state is running, waiting or done: "Build"')
  expect((await call('set_threads', { threads: [{ id: 'design', title: 'Design' }, { title: 'Kite' }] })).text).toBe('threads set (1); not shown: entry 2 "Kite" (no id)')
  expect((await call('set_commands', { commands: [{ name: '/new' }, { name: 'two words' }, 'x'] })).text)
    .toBe('commands set (1); not shown: entry 2 "two words" (the name must be 1 to 32 letters, digits, _ or -), entry 3 (not an object)')
})

test('history shows what was answered, what was spoken, and that there is more', () => {
  const at = { ts: 0, sender: 'agent' }
  const questions = [{ id: 'pace', header: 'Pacing', prompt: 'How fast?', options: [{ label: 'Gentle' }, { label: 'Brisk' }] }, { id: 'mode', prompt: 'Which?', options: [] }]
  const answers = { pace: ['Gentle'], mode: { other: 'both' } }
  const list = [
    { ...at, id: 1, kind: 'question', body: { questions, answered: answers } },
    { ...at, id: 2, sender: 'user', kind: 'answer', body: { to: 1, answers } },
    { ...at, id: 3, kind: 'approval', body: { prompt: 'Ship?', answered: 'Other', answered_note: 'after lunch' } },
    { ...at, id: 4, sender: 'user', kind: 'answer', body: { to: 3, answers: { approval: { other: 'after lunch' } } } },
    { ...at, id: 5, sender: 'user', kind: 'voice', body: { transcript: 'Water the plants', duration: 2 } },
    { ...at, id: 6, sender: 'user', kind: 'voice', body: { transcript_status: 'pending' } },
  ]
  const day = '1970-01-01T00:00:00.000Z'
  expect(renderHistory(list, 30).split('\n')).toEqual([
    `#1 ${day} you: [question] Pacing: How fast? (Gentle / Brisk) | mode: Which? () [answered: Pacing: Gentle; mode: Other: 'both']`,
    `#2 ${day} user: [answer to 1] Pacing: Gentle; mode: Other: 'both'`,
    `#3 ${day} you: [approval] Ship? → Other (after lunch)`,
    `#4 ${day} user: [answer to 3] Other: 'after lunch'`,
    `#5 ${day} user: [voice] Water the plants`,
    `#6 ${day} user: [voice] (no transcript: pending)`,
  ])
  expect(renderHistory(list, 6)).toStartWith('(6 messages; there may be older ones: ask again with before: 1)\n#1')
  const many = Array.from({ length: 200 }, (_, i) => ({ ...at, id: i + 1, kind: 'text', body: { text: 'x' } }))
  expect(renderHistory(many, 1000)).toStartWith('(200 messages; there may be older ones: ask again with before: 1)\n#1')
})

test('an ack that failed goes out again, before the hub can send the message twice', async () => {
  const seen: number[] = [], streams: ReadableStreamDefaultController[] = [], acks: number[][] = []
  let fail = 1
  const send = (id: number) => streams.at(-1)!.enqueue(`data: ${JSON.stringify({ id, ts: 0, kind: 'text', user: 'faye', body: { text: `m${id}` } })}\n\n`)
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const path = new URL(req.url).pathname
    if (path === '/agent/ack') {
      if (fail-- > 0) return new Response('no', { status: 500 })
      acks.push((await req.json() as any).ids)
      return Response.json({ ok: true })
    }
    if (path !== '/agent/stream') return Response.json([])
    return new Response(new ReadableStream({ start(c) { streams.push(c); c.enqueue(': hi\n\n') } }), { headers: { 'content-type': 'text/event-stream' } })
  } })
  const c = new Client({ name: 'test-host', version: '0.0.0' })
  c.fallbackNotificationHandler = async n => { seen.push(Number((n as any).params.meta.message_id)) }
  try {
    await c.connect(new StdioClientTransport({
      command: 'bun', args: [join(import.meta.dir, '..', 'channel', 'server.ts')], stderr: 'ignore',
      env: { ...process.env, HUB_URL: `http://127.0.0.1:${server.port}`, HUB_TOKEN_FILE: join(dataDir, 'agent.token'), HUB_INBOUND: '', MCP_PROTOCOL_NEGOTIATION: 'legacy' } as Record<string, string>,
    }))
    await waitFor(() => streams.length)
    send(1) // its ack fails
    await waitFor(() => fail === 0 && seen.length === 1)
    send(1) // offered again while the hub hasn't heard: not shown twice
    await waitFor(() => acks.length === 1)
    expect(acks[0]).toEqual([1])
    fail = 1
    send(2)
    await waitFor(() => fail === 0)
    streams.at(-1)!.close() // the ack for 2 goes out before the new stream opens
    await waitFor(() => streams.length === 2)
    expect(acks[1]).toEqual([2])
    expect(seen).toEqual([1, 2])
    fail = 1
    send(3) // nothing else happens: it goes out by itself
    await waitFor(() => acks.length === 3, 8000)
    expect(acks[2]).toEqual([3])
  } finally { await c.close(); server.stop(true) }
}, 20000)

test('topic changes one topic and leaves the others alone', async () => {
  await call('set_threads', { threads: [{ id: 'kite', title: 'Kite' }, { id: 'garden', title: 'Garden' }] })
  const title = (id: string) => (hub.db.query('SELECT title FROM thread_meta WHERE id = ?').get(id) as any)?.title
  const id = /id: (\d+)/.exec((await call('reply', { text: 'New string', notify: false })).text)![1]
  expect((await call('topic', { id: 'kite', title: 'Kite 2', state: 'archived', messages: [`#${id}`, 99999] })).text).toBe('topic kite: 1 of 2 messages moved in, title "Kite 2", state archived')
  expect((hub.db.query('SELECT thread FROM messages WHERE id = ?').get(Number(id)) as any).thread).toBe('kite')
  expect((await call('topic', { id: 'kite', state: 'open' })).text).toBe('topic kite: title "Kite 2", state open')
  expect(title('garden')).toBe('Garden')
  for (const [args, says] of [[{ id: 'kite' }, 'title, state or messages is required'], [{ title: 'x' }, 'id is required'], [{ id: 'kite', messages: ['x'] }, 'messages[0] must be an id']] as const) {
    const r = await call('topic', args as any)
    expect([r.failed, r.text.includes(says)]).toEqual([true, true])
  }
})

test('approve can stay quiet', async () => {
  const pushed: any[] = []
  const h = startHub({ sendPush: (p: any) => { pushed.push(p) } } as any)
  const c = new Client({ name: 'test-host', version: '0.0.0' })
  try {
    await c.connect(new StdioClientTransport({
      command: 'bun', args: [join(import.meta.dir, '..', 'channel', 'server.ts')], stderr: 'ignore',
      env: { ...process.env, HUB_URL: h.hub.url, HUB_TOKEN_FILE: join(h.dataDir, 'agent.token'), HUB_INBOUND: 'off', MCP_PROTOCOL_NEGOTIATION: 'legacy' } as Record<string, string>,
    }))
    await c.callTool({ name: 'approve', arguments: { prompt: 'Quiet?', notify: false } })
    await c.callTool({ name: 'approve', arguments: { prompt: 'Loud?' } })
    expect(pushed.map(p => p.body)).toEqual(['Loud?'])
  } finally { await c.close(); h.hub.stop() }
})
