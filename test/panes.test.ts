import { test, expect, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync, chmodSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { startHub, readSSE } from './helpers'
import { parseHerdrList, tidyScreen, keepSgr, herdrProvider, spawnRunner, createPaneWatcher, PaneError, type Pane, type PaneProvider } from '../hub/panes'

const herdrList = {
  id: 'cli:agent:list',
  result: {
    agents: [
      { agent: 'claude', agent_status: 'blocked', cwd: '/work/proj-a', pane_id: 'w1:p1', terminal_title_stripped: 'alpha', focused: true },
      { agent: 'claude', agent_status: 'working', cwd: '/work/proj-b', pane_id: 'w1:p2', terminal_title_stripped: '', focused: false },
      { agent: 'codex', agent_status: 'strange', cwd: '', pane_id: 'w1:p3', terminal_title_stripped: 'gamma' },
      { agent: null, agent_status: 'unknown', cwd: '/work', pane_id: 'w1:p4' }, // a plain shell
    ],
  },
}

test('provider: herdr agent list is parsed; shells are dropped, odd statuses become unknown', () => {
  const panes = parseHerdrList(herdrList)
  expect(panes.map(p => p.id)).toEqual(['w1:p1', 'w1:p2', 'w1:p3'])
  expect(panes[0]).toEqual({ id: 'w1:p1', title: 'alpha', agent: 'claude', status: 'blocked', cwd: '/work/proj-a', project: 'proj-a', focused: true })
  expect(panes[1].title).toBe('claude') // no title: falls back to the agent
  expect(panes[2]).toMatchObject({ status: 'unknown', cwd: null, project: null, focused: false })
  expect(() => parseHerdrList({ error: 'x' })).toThrow(PaneError)
})

test('provider: screen text is ANSI-stripped, right-trimmed, trailing blanks dropped, last N lines', () => {
  const raw = '\x1b[1mone\x1b[0m  \r\ntwo\n\x1b]0;title\x07three\n\n  \n'
  expect(tidyScreen(raw, 60)).toBe('one\ntwo\nthree')
  expect(tidyScreen(raw, 2)).toBe('two\nthree')
})

test('provider: with ansi, SGR escapes are kept and every line that has one ends reset', () => {
  const raw = '\x1b[0m\x1b[38;2;153;153;153mgrey \x1b[0m  \r\n\x1b]0;title\x07\x1b[?25lplain\x1b[2K\n\x1b[1m\x1b[0m   \n'
  expect(tidyScreen(raw, 60, true)).toBe('\x1b[0m\x1b[38;2;153;153;153mgrey\x1b[0m\nplain')
  expect(keepSgr('\x1b[31mred\x1b[K\x1b[0m\x1b(B')).toBe('\x1b[31mred\x1b[0m')
})

test('provider: argv arrays, socket env, JSON errors become PaneError codes', async () => {
  const calls: { argv: string[]; env: Record<string, string> }[] = []
  let reply = { code: 0, stdout: JSON.stringify(herdrList), stderr: '' }
  const p = herdrProvider({ bin: '/opt/herdr', socket: '/s/h.sock', run: async (argv, env) => { calls.push({ argv, env }); return reply } })
  expect((await p.list()).length).toBe(3)
  expect(calls[0]).toEqual({ argv: ['/opt/herdr', 'agent', 'list'], env: { HERDR_SOCKET_PATH: '/s/h.sock' } })

  reply = { code: 0, stdout: 'screen\n\n', stderr: '' }
  expect(await p.screen('w1:p1', 10)).toBe('screen')
  expect(calls[1].argv).toEqual(['/opt/herdr', 'agent', 'read', 'w1:p1', '--source', 'recent', '--lines', '10', '--format', 'text'])
  reply = { code: 0, stdout: '\x1b[1mbold\x1b[0m\n', stderr: '' }
  expect(await p.screen('w1:p1', 10, { ansi: true })).toBe('\x1b[1mbold\x1b[0m')
  expect(calls[2].argv.at(-1)).toBe('ansi')
  calls.splice(1, 1)

  // A blocked alternate-screen pane can't give its history: the visible screen instead.
  const replies = [{ code: 1, stdout: '', stderr: '{"error":{"code":"agent_not_idle","message":"cannot read 150 lines while w1:p1 is blocked"}}' },{ code: 0, stdout: 'dialog\n', stderr: '' }]
  const q = herdrProvider({ bin: '/opt/herdr', run: async argv => { calls.push({ argv, env: {} }); return replies.shift()! } })
  expect(await q.screen('w1:p1', 150)).toBe('dialog')
  expect(calls.slice(-2).map(c => c.argv[5])).toEqual(['recent', 'visible'])
  calls.splice(-2, 2)

  reply = { code: 0, stdout: '{"id":"x","result":{"type":"ok"}}', stderr: '' }
  await p.keys('w1:p1', ['shift+tab', 'enter'])
  await p.prompt('w1:p1', '--wait; rm -rf /')
  expect(calls[2].argv).toEqual(['/opt/herdr', 'agent', 'send-keys', 'w1:p1', 'shift+tab', 'enter'])
  expect(calls[3].argv).toEqual(['/opt/herdr', 'agent', 'prompt', 'w1:p1', '--wait; rm -rf /'])
  await p.text('w1:p1', '-x my answer')
  expect(calls[4].argv).toEqual(['/opt/herdr', 'pane', 'send-text', 'w1:p1', '-x my answer'])

  reply = { code: 1, stdout: '{"error":{"code":"agent_blocked","message":"agent is blocked"},"id":"x"}', stderr: '' }
  const e = await p.prompt('w1:p1', 'hi').catch(x => x)
  expect(e).toBeInstanceOf(PaneError)
  expect(e.code).toBe('agent_blocked')

  reply = { code: 2, stdout: '', stderr: 'boom' }
  expect((await p.list().catch(x => x)).code).toBe('failed')
})

test('provider: a hung CLI is killed after the timeout', async () => {
  const t0 = Date.now()
  const e = await spawnRunner(['sleep', '5'], {}, 200).catch(x => x)
  expect(e.code).toBe('timeout')
  expect(Date.now() - t0).toBeLessThan(2000)
})

test('watcher: a push on the transition into blocked, at most one per pane per gap; the first poll is a baseline', () => {
  let clock = 1_000_000
  const pushed: string[] = []
  const changes: number[] = []
  const w = createPaneWatcher({
    provider: null as unknown as PaneProvider, watched: () => false,
    onChange: (l, u) => changes.push(u), onBlocked: p => pushed.push(p.id),
    pushGapMs: 120_000, now: () => clock,
  })
  const pane = (id: string, status: Pane['status']): Pane => ({ id, title: id, agent: 'claude', status, cwd: null, project: null, focused: false })

  w.observe([pane('a', 'blocked'), pane('b', 'idle')]) // baseline: 'a' was already blocked
  expect(pushed).toEqual([])
  clock += 3000; w.observe([pane('a', 'blocked'), pane('b', 'blocked')])
  expect(pushed).toEqual(['b'])
  clock += 3000; w.observe([pane('a', 'blocked'), pane('b', 'blocked')]) // still blocked: no new push
  expect(pushed).toEqual(['b'])
  expect(changes.length).toBe(2) // unchanged list: no broadcast
  clock += 3000; w.observe([pane('a', 'idle'), pane('b', 'working')])
  clock += 3000; w.observe([pane('a', 'blocked'), pane('b', 'blocked')]) // 'b' again within 2 min: throttled
  expect(pushed).toEqual(['b', 'a'])
  clock += 120_000; w.observe([pane('a', 'idle'), pane('b', 'idle')])
  clock += 3000; w.observe([pane('a', 'idle'), pane('b', 'blocked')])
  expect(pushed).toEqual(['b', 'a', 'b'])
  clock += 3000; w.observe([pane('a', 'idle'), pane('b', 'blocked'), pane('c', 'blocked')]) // a new pane, already blocked
  expect(pushed).toEqual(['b', 'a', 'b', 'c'])
})

test('watcher: a second question inside the gap is told when the gap ends, once, and only if it still waits', () => {
  let clock = 1_000
  const pushed: [string, number][] = []
  const w = createPaneWatcher({ provider: null as unknown as PaneProvider, watched: () => false, onChange: () => {}, onBlocked: p => pushed.push([p.id, clock]), pushGapMs: 120_000, now: () => clock })
  const see = (at: number, a: Pane['status'] | null, b: Pane['status']) => {
    clock = at
    w.observe(([['a', a], ['b', b]] as const).filter(x => x[1]).map(([id, status]) => ({ id, title: id, agent: 'claude', status: status!, cwd: null, project: null, focused: false })))
  }
  see(1_000, 'idle', 'idle')
  see(2_000, 'blocked', 'blocked')
  expect(pushed.splice(0)).toEqual([['a', 2_000], ['b', 2_000]])
  see(20_000, 'working', 'working')
  see(40_000, 'blocked', 'blocked')   // both ask again, too soon
  see(60_000, 'blocked', 'working')   // b is answered before the gap ends
  see(121_000, 'blocked', 'working')
  expect(pushed).toEqual([])
  see(122_000, 'blocked', 'working')
  see(500_000, 'blocked', 'working')  // told once
  expect(pushed.splice(0)).toEqual([['a', 122_000]])
  // The late one starts a gap of its own. A session that is gone is owed nothing.
  see(510_000, 'idle', 'idle'); see(520_000, 'blocked', 'idle')
  expect(pushed.splice(0)).toEqual([['a', 520_000]])
  see(530_000, 'idle', 'idle'); see(540_000, 'blocked', 'idle'); see(550_000, null, 'idle'); see(700_000, 'idle', 'idle')
  expect(pushed).toEqual([])
})

test('watcher: each pane carries when its state or title last changed (the app sorts by it)', () => {
  let clock = 5_000
  const w = createPaneWatcher({ provider: null as unknown as PaneProvider, watched: () => false, onChange: () => {}, onBlocked: () => {}, now: () => clock })
  const pane = (id: string, status: Pane['status'], title = id): Pane => ({ id, title, agent: 'claude', status, cwd: null, project: null, focused: false })
  w.observe([pane('a', 'idle'), pane('b', 'idle')])
  const at = () => Object.fromEntries(w.current().panes.map(p => [p.id, p.changed]))
  expect(at()).toEqual({ a: 5_000, b: 5_000 })
  clock = 8_000; w.observe([pane('a', 'working'), pane('b', 'idle')])
  expect(at()).toEqual({ a: 8_000, b: 5_000 })
  clock = 9_000; w.observe([pane('a', 'working'), pane('b', 'idle', 'b: new task')])
  expect(at()).toEqual({ a: 8_000, b: 9_000 })
  clock = 12_000; w.observe([pane('a', 'working'), pane('b', 'idle', 'b: new task'), pane('c', 'idle')])
  expect(at()).toEqual({ a: 8_000, b: 9_000, c: 12_000 })
})

test('watcher: callers at the same time share one list; a full one is not shared with less', async () => {
  let lists = 0
  const asked: boolean[] = []
  let release: () => void = () => {}
  const provider = { async list(opts?: any) { lists++; asked.push(!!opts?.full); await new Promise<void>(r => { release = r }); return [] } } as unknown as PaneProvider
  const w = createPaneWatcher({ provider, watched: () => false, onChange: () => {}, onBlocked: () => {} })
  const all = Promise.all([w.refresh(), w.refresh()])
  await Bun.sleep(0)
  const full = Promise.all([w.refresh({ full: true }), w.refresh({ full: true })])
  release(); await all
  expect(lists).toBe(1)
  await Bun.sleep(0); release(); await full
  expect(asked).toEqual([false, true]) // one more for the two that wanted everything
  // A failed list is not kept: the next caller asks again.
  const failing = createPaneWatcher({ provider: { async list() { lists++; throw new PaneError('failed', 'down') } } as unknown as PaneProvider, watched: () => false, onChange: () => {}, onBlocked: () => {} })
  expect(await failing.refresh().catch(e => e.message)).toBe('down')
  expect(await failing.refresh().catch(e => e.message)).toBe('down')
  expect(lists).toBe(4)
})

test('watcher: every 3 s only while the user looks at sessions, 6 s with the app open, 15 s without', async () => {
  let watched = false, viewing = false, lists = 0
  const provider = { async list() { lists++; return [] } } as unknown as PaneProvider
  const w = createPaneWatcher({ provider, watched: () => watched, viewing: () => viewing, onChange: () => {}, onBlocked: () => {}, fastMs: 20, midMs: 80, slowMs: 400 })
  const during = async () => { w.wake(); lists = 0; await Bun.sleep(390); return lists }
  try {
    w.start()
    const slow = await during(); watched = true
    const mid = await during(); viewing = true
    const fast = await during()
    expect(slow).toBe(1)
    expect(mid).toBeGreaterThan(2); expect(mid).toBeLessThan(7)
    expect(fast).toBeGreaterThan(8)
  } finally { w.stop() }
})

// ---------- the HTTP side, with a fake provider ----------
function fakeProvider() {
  const state = {
    panes: parseHerdrList(herdrList),
    calls: [] as { op: string; id: string; arg?: unknown }[],
    blocked: false,
  }
  const provider: PaneProvider = {
    async list() { return state.panes.map(p => ({ ...p })) },
    async screen(id, lines, opts) { state.calls.push({ op: 'screen', id, arg: lines }); return opts?.ansi ? `\x1b[1mscreen\x1b[0m of ${id}` : `screen of ${id}` },
    async keys(id, keys) { state.calls.push({ op: 'keys', id, arg: keys }) },
    async prompt(id, text) {
      if (state.blocked) throw new PaneError('agent_blocked', 'agent is blocked')
      state.calls.push({ op: 'prompt', id, arg: text })
    },
    async text(id, text) { state.calls.push({ op: 'text', id, arg: text }) },
  }
  return { state, provider }
}

const fake = fakeProvider()
const pushes: any[] = []
const { hub, user } = startHub({ paneProvider: fake.provider, sendPush: p => { pushes.push(p) }, paneTiming: { fastMs: 50, slowMs: 50 } })
afterAll(() => hub.stop())
const act = (path: string, body: unknown, headers: Record<string, string> = { 'x-hub-action': '1' }) =>
  user(path, { method: 'POST', body: JSON.stringify(body), headers })
const enc = encodeURIComponent

test('panes off: /api/panes* are 404 and config says so', async () => {
  const h = startHub()
  try {
    expect((await h.user('/api/panes')).status).toBe(404)
    expect((await h.user('/api/panes/w1:p1/screen')).status).toBe(404)
    expect((await (await h.user('/api/config')).json()).panes).toBe(false)
  } finally { h.hub.stop() }
  expect((await (await user('/api/config')).json()).panes).toBe(true)
})

test('panes: list and screen; an unknown pane is 404', async () => {
  const list = await (await user('/api/panes')).json()
  expect(list.panes.map((p: Pane) => p.id)).toEqual(['w1:p1', 'w1:p2', 'w1:p3'])
  expect(typeof list.updated).toBe('string')

  const s = await (await user(`/api/panes/${enc('w1:p1')}/screen?lines=999`)).json()
  expect(s).toMatchObject({ id: 'w1:p1', text: 'screen of w1:p1', status: 'blocked' })
  expect(fake.state.calls.at(-1)).toEqual({ op: 'screen', id: 'w1:p1', arg: 400 })
  expect(s.ansi).toBeUndefined()
  const a = await (await user(`/api/panes/${enc('w1:p1')}/screen?ansi=1`)).json()
  expect(a).toMatchObject({ text: 'screen of w1:p1', ansi: '\x1b[1mscreen\x1b[0m of w1:p1' })

  expect((await user('/api/panes/w9:p9/screen')).status).toBe(404)
  expect((await act('/api/panes/w9:p9/keys', { keys: ['enter'] })).status).toBe(404)
  expect((await act('/api/panes/w1:p4/keys', { keys: ['enter'] })).status).toBe(404) // a shell, not an agent
})

test('panes: a screen asked for again and again does not list every session each time; a new pane is found at once; a write asks again', async () => {
  const f = fakeProvider()
  let lists = 0
  const provider: PaneProvider = { ...f.provider, list: async () => { lists++; return f.provider.list() } }
  const h = startHub({ paneProvider: provider, paneTiming: { fastMs: 600_000, slowMs: 600_000 } })
  try {
    await Bun.sleep(30) // the watcher's first poll
    await (await h.user('/api/panes')).json()
    const n = lists
    for (let i = 0; i < 5; i++) expect((await h.user(`/api/panes/${enc('w1:p1')}/screen`)).status).toBe(200)
    expect(lists).toBe(n)
    f.state.panes.push({ ...f.state.panes[0], id: 'w1:p9' }) // a session (or a shell) that just opened
    expect((await h.user(`/api/panes/${enc('w1:p9')}/screen`)).status).toBe(200)
    expect(lists).toBe(n + 1)
    const keys = await h.user(`/api/panes/${enc('w1:p1')}/keys`, { method: 'POST', body: JSON.stringify({ keys: ['enter'] }), headers: { 'x-hub-action': '1' } })
    expect(keys.status).toBe(200)
    expect(lists).toBe(n + 2)
  } finally { h.hub.stop() }
})

test('panes: writes need X-Hub-Action and a JSON content type', async () => {
  const before = fake.state.calls.length
  expect((await act('/api/panes/w1:p1/keys', { keys: ['enter'] }, {})).status).toBe(403)
  expect((await act('/api/panes/w1:p1/keys', { keys: ['enter'] }, { 'x-hub-action': '1', 'content-type': 'text/plain' })).status).toBe(403)
  expect((await act('/api/panes/w1:p1/keys', { keys: ['enter'] }, { 'x-hub-action': 'yes' })).status).toBe(403)
  expect(fake.state.calls.length).toBe(before)
})

test('panes: only allowlisted keys, at most 8', async () => {
  const before = fake.state.calls.length
  for (const keys of [['ctrl+c'], ['enter', 'q'], [], Array(9).fill('down'), 'enter', [1]]) {
    expect((await act('/api/panes/w1:p1/keys', { keys })).status).toBe(400)
  }
  expect(fake.state.calls.length).toBe(before)
  expect((await act('/api/panes/w1:p1/keys', { keys: ['2', 'shift+tab', 'esc', 'enter'] })).status).toBe(200)
  expect(fake.state.calls.at(-1)).toEqual({ op: 'keys', id: 'w1:p1', arg: ['2', 'shift+tab', 'esc', 'enter'] })
})

test('panes: prompt is 1-4000 chars; agent_blocked reaches the client', async () => {
  expect((await act('/api/panes/w1:p2/prompt', { text: '   ' })).status).toBe(400)
  expect((await act('/api/panes/w1:p2/prompt', { text: 'x'.repeat(4001) })).status).toBe(400)
  expect((await act('/api/panes/w1:p2/prompt', { text: 'x'.repeat(4000) })).status).toBe(200)
  fake.state.blocked = true
  const r = await act('/api/panes/w1:p2/prompt', { text: 'go' })
  expect(r.status).toBe(409)
  expect((await r.json()).code).toBe('agent_blocked')
  fake.state.blocked = false
})

test('panes: text is typed even while a dialog is up; no control characters', async () => {
  fake.state.blocked = true
  try {
    expect((await act('/api/panes/w1:p2/text', { text: 'my own answer' })).status).toBe(200)
    expect(fake.state.calls.at(-1)).toEqual({ op: 'text', id: 'w1:p2', arg: 'my own answer' })
    for (const text of ['', '  ', 'two\nlines', 'esc\x1b[A', 'x'.repeat(4001), 5]) {
      expect((await act('/api/panes/w1:p2/text', { text })).status).toBe(400)
    }
    expect((await act('/api/panes/w1:p4/text', { text: 'hi' })).status).toBe(404) // a shell, not an agent
    expect((await act('/api/panes/w1:p2/text', { text: 'hi' }, {})).status).toBe(403)
    const row = hub.db.query(`SELECT * FROM pane_actions WHERE action = 'text' ORDER BY id DESC LIMIT 1`).get() as any
    expect(row).toMatchObject({ pane: 'w1:p2', payload: '"my own answer"' })
  } finally { fake.state.blocked = false }
})

test('panes: every write is kept in pane_actions', async () => {
  await act('/api/panes/w1:p2/prompt', { text: 'audit me' })
  const row = hub.db.query(`SELECT * FROM pane_actions WHERE action = 'prompt' ORDER BY id DESC LIMIT 1`).get() as any
  expect(row).toMatchObject({ pane: 'w1:p2', title: 'claude', action: 'prompt', payload: '"audit me"', login: 'local' })
  const keys = hub.db.query(`SELECT * FROM pane_actions WHERE action = 'keys' ORDER BY id DESC LIMIT 1`).get() as any
  expect(JSON.parse(keys.payload)).toEqual(['2', 'shift+tab', 'esc', 'enter'])
})

test('panes: SSE panes event on a change; a push when one becomes blocked', async () => {
  const res = await user('/api/events')
  const p = readSSE(res, e => e.some(x => x.event === 'panes' && x.data.panes.some((q: Pane) => q.id === 'w1:p2' && q.status === 'blocked')))
  await Bun.sleep(100)
  fake.state.panes[1].status = 'blocked'
  const ev = await p
  expect(ev.some(x => x.event === 'panes')).toBe(true)
  const push = pushes.find(x => x.pane === 'w1:p2')
  expect(push).toMatchObject({ title: 'claude', body: 'Waiting for you', tag: 'pane:w1:p2', url: '/?pane=w1%3Ap2' })
  fake.state.panes[1].status = 'working'
})

test('panes: the real runner against a stub herdr binary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-herdr-'))
  const bin = join(dir, 'herdr')
  writeFileSync(join(dir, 'list.json'), JSON.stringify(herdrList))
  writeFileSync(bin, `#!/bin/sh
printf '%s|' "$HERDR_SOCKET_PATH" "$@" >> "${dir}/argv"; echo >> "${dir}/argv"
case "$2" in
  list) cat "${dir}/list.json" ;;
  read) printf 'hello\\n\\n' ;;
  *) echo '{"id":"x","result":{"type":"ok"}}' ;;
esac
`)
  chmodSync(bin, 0o755)
  const h = startHub({ herdrBin: bin, herdrSocket: '/tmp/fake.sock' })
  try {
    expect((await (await h.user('/api/panes')).json()).panes.length).toBe(3)
    expect((await (await h.user('/api/panes/w1:p1/screen')).json()).text).toBe('hello')
    const r = await h.user('/api/panes/w1:p1/keys', { method: 'POST', body: JSON.stringify({ keys: ['1'] }), headers: { 'x-hub-action': '1' } })
    expect(r.status).toBe(200)
    const argv = readFileSync(join(dir, 'argv'), 'utf8')
    expect(argv).toContain('/tmp/fake.sock|agent|send-keys|w1:p1|1|')
  } finally { h.hub.stop() }
})

test('panes: an answer reaches only the question it was for; two writes to a session never overlap', async () => {
  // @ts-ignore: plain JS module shared with the PWA
  const { parseDialog, questionKey } = await import('../web/dialog.js')
  const ask = (cmd: string, focus = 1) => ['─'.repeat(60), ' Bash command', '', `   ${cmd}`, '', ' Do you want to proceed?', ` ${focus === 1 ? '❯' : ' '} 1. Yes`, ` ${focus === 2 ? '❯' : ' '} 2. No`, '', ' Esc to cancel'].join('\n')
  const f = fakeProvider()
  let screen = ask('ls'), busy = 0, most = 0
  const provider: PaneProvider = {
    ...f.provider,
    screen: async () => screen,
    keys: async (id, keys) => { most = Math.max(most, ++busy); await Bun.sleep(15); busy--; f.state.calls.push({ op: 'keys', id, arg: keys }) },
  }
  const h = startHub({ paneProvider: provider, paneTiming: { fastMs: 600_000, slowMs: 600_000 } })
  const send = (body: unknown) => h.user(`/api/panes/${enc('w1:p1')}/keys`, { method: 'POST', body: JSON.stringify(body), headers: { 'x-hub-action': '1' } })
  const sent = () => f.state.calls.filter(c => c.op === 'keys').length
  const seen = questionKey(parseDialog(ask('ls')))
  try {
    expect(seen).not.toBe('')
    expect((await send({ keys: ['1'], expect: seen })).status).toBe(200)
    screen = ask('ls', 2) // the focus moved: the same question, but arrows would count from the wrong place
    expect((await send({ keys: ['1'], expect: seen })).status).toBe(200)
    expect((await send({ keys: ['down', 'enter'], expect: seen, cursor: 1 })).status).toBe(409)
    expect(sent()).toBe(2)
    for (const now of [ask('git push --force'), 'working on it…']) { // another command, or no question at all
      screen = now
      const r = await send({ keys: ['1'], expect: seen })
      expect(r.status).toBe(409)
      expect((await r.json()).code).toBe('question_changed')
    }
    expect(sent()).toBe(2)
    await Promise.all([send({ keys: ['up'] }), send({ keys: ['down'] }), send({ keys: ['enter'] })]) // the key bar: no question named
    expect(sent()).toBe(5)
    expect(most).toBe(1)
  } finally { h.hub.stop() }
})

test('panes: while its multiplexer isn\'t answering, a session is there or unreachable (503), never "not found"', async () => {
  const f = fakeProvider()
  let down = false, clock = Date.now()
  const provider: PaneProvider = { ...f.provider, name: 'Kite', list: async () => { if (down) throw new PaneError('timeout', 'slow'); return f.provider.list() } }
  const h = startHub({ paneProvider: provider, paneTiming: { fastMs: 600_000, slowMs: 600_000, now: () => clock } })
  const screen = (id = 'w1:p1') => h.user(`/api/panes/${enc(id)}/screen`)
  const keys = () => h.user(`/api/panes/${enc('w1:p1')}/keys`, { method: 'POST', body: JSON.stringify({ keys: ['1'] }), headers: { 'x-hub-action': '1' } })
  const list = async () => (await (await h.user('/api/panes')).json()).panes
  try {
    expect((await list()).length).toBe(3)
    down = true; clock += 60_000
    const kept = await list()
    expect(kept.map((p: Pane) => [p.id, p.stale])).toEqual([['w1:p1', true], ['w1:p2', true], ['w1:p3', true]])
    expect((await screen()).status).toBe(200) // the session itself may well answer
    expect((await keys()).status).not.toBe(404)
    clock += 11 * 60_000
    expect(await list()).toEqual([])
    const r = await screen()
    expect(r.status).toBe(503)
    expect(await r.json()).toEqual({ error: 'Kite isn’t answering', code: 'unreachable' })
    expect((await keys()).status).toBe(504)
    down = false
    expect((await screen('w9:p9')).status).toBe(404) // it answers: that one is gone
    expect((await screen()).status).toBe(200)
  } finally { h.hub.stop() }
})

test('panes: the list says which multiplexer isn\'t answering, also when none ever has', async () => {
  const f = fakeProvider()
  let down = true
  const provider: PaneProvider = { ...f.provider, name: 'Kite', list: async () => { if (down) throw new PaneError('failed', '/secret/path: refused'); return f.provider.list() } }
  const h = startHub({ paneProvider: provider, paneTiming: { fastMs: 600_000, slowMs: 600_000 } })
  try {
    const r = await h.user('/api/panes')
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ panes: [], updated: null, providers: [{ name: 'Kite', ok: false, since: expect.any(Number), next_try: null }] })
    down = false
    const b = await (await h.user('/api/panes')).json()
    expect(b.panes.length).toBe(3)
    expect(b.providers).toEqual([{ name: 'Kite', ok: true, since: null, next_try: null }])
  } finally { h.hub.stop() }
})
