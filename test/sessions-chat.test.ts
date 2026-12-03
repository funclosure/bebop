// Sessions as chat: a Claude session's turns come from its transcript, read live from where the
// last read ended (the tail), so turns typed at the desk or from the phone show up as they're written.
import { test, expect, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { readTranscript, readTranscriptAfter, projectSlug } from '../hub/transcript'
import { startHub } from './helpers'
import type { Pane, PaneProvider } from '../hub/panes'

const SID = '5d1f0c1e-2b7a-4c55-9a3e-6f1d2c3b4a59'
const SID2 = 'a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d'
const line = (o: any) => JSON.stringify(o)
const user = (text: any) => line({ type: 'user', timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: text } })
const asst = (content: any[]) => line({ type: 'assistant', timestamp: '2026-12-01T10:00:01Z', message: { role: 'assistant', content } })
const texts = (items: any[]) => items.map(i => i.text)

test('the newest page ends after the last complete line; the tail reads on from there', () => {
  const p = join(mkdtempSync(join(tmpdir(), 'tail-')), 't.jsonl')
  writeFileSync(p, [user('q1'), asst([{ type: 'text', text: 'a1' }])].join('\n') + '\n{"type":"user","mess') // a line still being written
  const page = readTranscript(p)
  expect(texts(page.items)).toEqual(['q1', 'a1'])
  const whole = readFileSync(p)
  expect(page.end).toBe(whole.lastIndexOf(0x0a) + 1)
  // Nothing new yet: the half-written line waits.
  expect(readTranscriptAfter(p, page.end)).toEqual({ items: [], end: page.end, errors: [], more: false })
  // It's finished, then a tool call (an error) and a reply: all read, oldest first.
  appendFileSync(p, 'age":{"role":"user","content":"q2"}}\n' + [
    asst([{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'bun test' } }]),
    user([{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'fail' }]),
    asst([{ type: 'text', text: 'a2' }]),
  ].join('\n') + '\n')
  const t = readTranscriptAfter(p, page.end)
  expect(texts(t.items)).toEqual(['q2', 'Bash: bun test', 'a2'])
  expect(t.items[1]).toMatchObject({ kind: 'tool', tid: 't1', error: true })
  expect(t.errors).toEqual(['t1'])
  expect(t.end).toBe(readFileSync(p).length)
  expect(t.more).toBe(false)
})

test('the tail: a result in a later read names its call; a budget reads in parts; an overlong line is skipped; a shorter file restarts', () => {
  const p = join(mkdtempSync(join(tmpdir(), 'tail-')), 't.jsonl')
  writeFileSync(p, asst([{ type: 'tool_use', id: 't9', name: 'Read', input: { file_path: '/a' } }]) + '\n')
  const a = readTranscriptAfter(p, 0)
  expect(a.items[0]).toMatchObject({ tid: 't9' })
  expect(a.items[0].error).toBeUndefined()
  appendFileSync(p, user([{ type: 'tool_result', tool_use_id: 't9', is_error: true, content: 'no' }]) + '\n')
  const b = readTranscriptAfter(p, a.end)
  expect(b.items).toEqual([])
  expect(b.errors).toEqual(['t9']) // the app marks the call it already shows
  // In parts: a small budget stops after a complete line and says there's more.
  appendFileSync(p, [user('q1'), user('q2'), user('q3')].join('\n') + '\n')
  let at = b.end, got: string[] = [], reads = 0
  for (;;) { const r = readTranscriptAfter(p, at, { budget: 140 }); got.push(...texts(r.items)); at = r.end; reads++; if (!r.more) break }
  expect(got).toEqual(['q1', 'q2', 'q3'])
  expect(reads).toBeGreaterThan(1)
  // A line longer than the budget is stepped over, not read.
  const big = user('x'.repeat(5000))
  appendFileSync(p, big + '\n' + user('after') + '\n')
  const skip = readTranscriptAfter(p, at, { budget: 1000 })
  expect(skip.items).toEqual([])
  expect(skip.more).toBe(true)
  expect(texts(readTranscriptAfter(p, skip.end).items)).toEqual(['after'])
  // An offset past the end (the file was rewritten): start again from the newest page.
  expect(readTranscriptAfter(p, 10 ** 9)).toMatchObject({ restart: true, items: [] })
})

// ---------- the API ----------

const claude = mkdtempSync(join(tmpdir(), 'claude-dir-'))
mkdirSync(join(claude, 'sessions'))
const work = mkdtempSync(join(tmpdir(), 'work-'))
const proj = join(work, 'shuttle'), home = join(work, 'faye')
mkdirSync(proj); mkdirSync(home)
mkdirSync(join(claude, 'projects', projectSlug(proj)), { recursive: true })
const file = join(claude, 'projects', projectSlug(proj), `${SID}.jsonl`)
writeFileSync(file, [user('first'), asst([{ type: 'text', text: 'reply one' }])].join('\n') + '\n')
const session = { pid: 4343, sessionId: SID, cwd: proj }
writeFileSync(join(claude, 'sessions', '4343.json'), JSON.stringify(session))
let now = 1_000_000
const panes: Pane[] = [
  { id: 'rex:s', title: 'shuttle', agent: 'claude', status: 'idle', cwd: proj, project: 'shuttle', focused: false },
  { id: 'rex:f', title: 'faye', agent: 'claude', status: 'idle', cwd: home, project: 'faye', focused: false },
]
let pidCalls = 0
const prompts: string[] = [], sentKeys: string[][] = []
const provider: PaneProvider = {
  async list() { return panes },
  async screen() { return '' },
  async keys(_id, keys) { sentKeys.push(keys) }, async prompt(_id, text) { prompts.push(text) }, async text() {},
  async agentPid(id) { pidCalls++; return id === 'rex:s' ? 4343 : null },
}
const h = startHub({ paneProvider: provider, claudeDir: claude, paneTiming: { fastMs: 60_000, slowMs: 60_000, now: () => now } })
afterAll(() => h.hub.stop())

test('GET /api/panes/:id/history?after= is the live tail of the same session; another session answers reset', async () => {
  const first = await (await h.user('/api/panes/rex%3As/history')).json()
  expect(texts(first.items)).toEqual(['first', 'reply one'])
  expect(first.end).toBe(readFileSync(file).length)
  const tail = (after: number, sid = SID) => h.user(`/api/panes/rex%3As/history?after=${after}&session=${sid}`).then(r => r.json())
  expect((await tail(first.end)).items).toEqual([])
  appendFileSync(file, [user('typed at the desk'), asst([{ type: 'text', text: 'reply two' }])].join('\n') + '\n')
  const t = await tail(first.end)
  expect(t.session).toBe(SID)
  expect(texts(t.items)).toEqual(['typed at the desk', 'reply two'])
  expect(t.end).toBe(readFileSync(file).length)
  // A cursor from another session (the pane was /clear'ed): reset, and the app reads the newest page.
  expect(await tail(t.end, SID2)).toEqual({ id: 'rex:s', session: SID, reset: true })
})

test('the tail looks up which file a session writes at most every 5 s', async () => {
  const calls = pidCalls
  for (let i = 0; i < 4; i++) await h.user(`/api/panes/rex%3As/history?after=0&session=${SID}`)
  expect(pidCalls).toBe(calls) // still the lookup from the test before
  now += 6000
  await h.user(`/api/panes/rex%3As/history?after=0&session=${SID}`)
  expect(pidCalls).toBe(calls + 1)
})

test('the companion\'s own session says so in the pane list (Sessions shows only its screen)', async () => {
  expect((await h.agent('/agent/companion', { method: 'POST', body: JSON.stringify({ folder: home }) })).status).toBe(200)
  const list = (await (await h.user('/api/panes')).json()).panes
  expect(list.find((p: any) => p.id === 'rex:f').companion).toBe(true)
  expect(list.find((p: any) => p.id === 'rex:s').companion).toBeUndefined()
})

// ---------- the app ----------

import { workingLine } from '../web/session.js'
const web = (f: string) => Bun.file(join(import.meta.dir, '..', 'web', f)).text()
const body = (src: string, name: string) => { const i = src.indexOf(name); return src.slice(i, src.indexOf('\n}\n', i)) }

test('the working line comes off the screen: verb and detail, "esc to interrupt" left out', () => {
  // As captured from a Claude Code session in Rex (the lines under it: a tip, the prompt box, the status lines).
  const screen = [
    '⏺ Showing the bottom of this pane\'s screen as plain text',
    '  ⎿  $ rex capture -b block:… --format text',
    '',
    '✽ Burrowing… (1m 48s · ↓ 9.7k tokens)',
    '  ⎿  Tip: Use /btw to ask a side question without interrupting Claude',
    '─'.repeat(60),
    '❯ ',
    '─'.repeat(60),
    '  Opus 5.5 | ██░░░░░░░░ 24% | master',
    '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt',
  ].join('\n')
  expect(workingLine(screen)).toEqual({ verb: 'Burrowing…', detail: '1m 48s · ↓ 9.7k tokens' })
  expect(workingLine('✻ Running PostToolUse hooks… (3s · esc to interrupt)')).toEqual({ verb: 'Running PostToolUse hooks…', detail: '3s' })
  expect(workingLine('· Thinking…')).toEqual({ verb: 'Thinking…', detail: '' })
  // Not a working line: a list item, a line far above the bottom, nothing at all.
  expect(workingLine('* Loading the page twice, then caching it')).toBeNull()
  expect(workingLine(['✻ Thinking… (2s)', ...Array(20).fill('output')].join('\n'))).toBeNull()
  expect(workingLine('')).toBeNull()
})

test('a Claude session opens as chat at its newest turns; the companion\'s own and other agents keep the screen', async () => {
  const app = await web('app.js')
  expect(app).toContain("const chatable = p => p?.agent === 'claude' && !p.companion")
  const open = body(app, 'function openPane(')
  expect(open).toContain("panes.view = panes.chat ? 'chat' : 'screen'")
  expect(open).toContain('if (panes.chat) loadEarlier() // the newest turns, at once')
  // No transcript after all: back to the screen.
  expect(body(app, 'async function loadEarlier(')).toContain("if (e.status === 404 && panes.chat && !hs.count) { panes.chat = false; panes.view = 'screen'")
  // The newest page sets where the tail reads on from; an older page doesn't.
  expect(body(app, 'async function loadEarlier(')).toContain('if (newest) hs.end = r.end ?? null')
})

test('the chat follows the transcript on the screen\'s poll; a /clear starts over; a failed call is marked when its result comes', async () => {
  const app = await web('app.js')
  expect(body(app, 'async function pollPaneScreen(')).toContain('const tail = pollTail()')
  const tail = body(app, 'async function pollTail(')
  expect(tail).toContain('qs({ after: hs.end, session: hs.session })')
  expect(tail).toContain('if (r.reset || r.restart)')
  expect(tail).toContain('appendHist(r.items)')
  expect(tail).toContain('.ph-tool[data-tid="${CSS.escape(tid)}"]')
  // Tool calls that go on from the last run join it, folding past three.
  const append = body(app, 'function appendHist(')
  expect(append).toContain("last?.matches('.ph-toolrun, details.ph-tools')")
  expect(append).toContain('else if (n > 3) last.replaceWith(')
})

test('the screen is a peek: Screen / Chat, the working line, and a dialog with no card shows the screen', async () => {
  const app = await web('app.js'), html = await web('index.html'), css = await web('style.css')
  // A dialog with no card counts only on a screen read while blocked (the list can say blocked first).
  expect(app).toContain("const chatShown = () => panes.chat && !panes.gone && panes.view === 'chat' && !(panes.status === 'blocked' && panes.screenStatus === 'blocked' && !panes.dialog)")
  expect(body(app, 'async function pollPaneScreen(')).toContain('panes.screenStatus = s.status')
  // The newest line stays in view when the box shrinks (a card arrives, the keyboard), the view
  // switches, or the working line comes or goes; sending from the chat shows no toast over the bubble.
  expect(app).toContain('  if (panes.stick) paneToBottom() // the chat too')
  expect(body(app, 'function renderPaneView(')).toContain('if (was !== chat && stick)')
  expect(body(app, 'function renderWorking(')).toContain('if (on !== had && panes.stick)')
  expect(app).toContain('if (!chatShown()) toast(S.paneSent, 1200)')
  expect(app).toContain('if (moved) panes.stick = el.scrollHeight - el.scrollTop - el.clientHeight < 40')
  expect(body(app, 'function renderPaneText(')).toContain('if (chatShown()) return')
  expect(body(app, 'function renderWorking(')).toContain("chatShown() && panes.status === 'working'")
  expect(body(app, 'function renderWorking(')).toContain('workingLine(stripSgr(panes.raw))')
  expect(html).toContain('id="pane-view-btn"')
  expect(html).toContain('id="pane-working"')
  expect(html.indexOf('id="pane-now"')).toBeLessThan(html.indexOf('id="pane-lines"'))
  expect(css).toContain('.pane-screen.chat .pane-lines, .pane-screen.chat .pane-now { display: none; }')
  expect((await web('sw.js'))).toContain("'session.js'")
})

test('while a chat session works, the composer stays on and a prompt queues (Stop only with an empty line)', async () => {
  const app = await web('app.js'), strings = await web('strings.js')
  const chrome = body(app, 'function refreshPaneChrome(')
  expect(chrome).toContain('paneInput.disabled = panes.gone || ((blocked || card) && !typing)\n')
  expect(chrome).toContain('busy ? S.paneQueueHint')
  expect(strings).toContain("paneQueueHint: 'Queue a message'")
  expect(strings).not.toContain('paneWorkingHint')
  expect(app).toContain('&& !paneInput.value.trim() && !panes.atts.length')
})

test('the composer turned off reads as secondary, not red (it works, or a dialog waits)', async () => {
  const css = await web('style.css')
  expect(css).toContain('#pane-prompt:disabled::placeholder { color: var(--muted); }')
  expect(css).not.toMatch(/#pane-prompt[^{]*\{[^}]*var\(--alert\)/)
})

// ---------- Esc, Stop and pictures ----------

import { picturesOf } from '../web/session.js'
const post = (path: string, body: any) => h.user(path, { method: 'POST', headers: { 'x-hub-action': '1' }, body: JSON.stringify(body) })
async function upload(name: string, type: string, bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])) {
  const fd = new FormData()
  fd.append('file', new File([bytes], name, { type }))
  return (await (await fetch(h.hub.url + '/api/upload', { method: 'POST', body: fd })).json())[0]
}

test('pictures go with a prompt as their paths on the hub, one "Picture:" line each; the chat shows them, not the paths', async () => {
  const a = await upload('shot.png', 'image/png'), b = await upload('photo.jpg', 'image/jpeg')
  expect((await post('/api/panes/rex%3As/prompt', { text: 'What is wrong here?', files: [a.id, b.id] })).status).toBe(200)
  const sent = prompts.at(-1)!
  const [text, pics] = sent.split('\n\n')
  expect(text).toBe('What is wrong here?')
  const lines = pics.split('\n')
  expect(lines).toHaveLength(2)
  expect(lines[0]).toMatch(new RegExp(`^Picture: /.*/files/${a.id}\\.png$`))
  expect(lines[1]).toMatch(new RegExp(`^Picture: /.*/files/${b.id}\\.jpg$`))
  // The path is the hub's own copy, absolute, and the file is there.
  expect(await Bun.file(lines[0].slice('Picture: '.length)).exists()).toBe(true)
  // A picture alone (no words) is a prompt too.
  expect((await post('/api/panes/rex%3As/prompt', { text: '', files: [a.id] })).status).toBe(200)
  expect(prompts.at(-1)).toMatch(/^Picture: \//)
  // The chat reads them back as pictures.
  expect(picturesOf(sent)).toEqual({ text: 'What is wrong here?', pictures: [a.id, b.id] })
  expect(picturesOf(prompts.at(-1))).toEqual({ text: '', pictures: [a.id] })
  expect(picturesOf('Picture: a word, not a path')).toEqual({ text: 'Picture: a word, not a path', pictures: [] })
  expect(picturesOf('Look at Picture: /x/files/abcdefghijklmnop.png in the middle\nand more')).toMatchObject({ pictures: [] })
})

test('only pictures uploaded to the hub, at most four; an empty prompt without one is refused', async () => {
  const doc = await upload('notes.txt', 'text/plain', new TextEncoder().encode('hi'))
  const pic = await upload('p.png', 'image/png')
  const n = prompts.length
  expect((await post('/api/panes/rex%3As/prompt', { text: 'x', files: [doc.id] })).status).toBe(400)
  expect((await post('/api/panes/rex%3As/prompt', { text: 'x', files: ['nope-nope-nope-1'] })).status).toBe(400)
  expect((await post('/api/panes/rex%3As/prompt', { text: 'x', files: Array(5).fill(pic.id) })).status).toBe(400)
  expect((await post('/api/panes/rex%3As/prompt', { text: '  ' })).status).toBe(400)
  expect(prompts.length).toBe(n)
})

test('Esc: the key goes to the open session (after a sheet, search, the viewer or a recording); Stop is its button while it works, not right after a send', async () => {
  const app = await web('app.js'), html = await web('index.html'), css = await web('style.css')
  // The session's Esc, before the narrow window's "close the view".
  const esc = app.indexOf("panes.open && !$('pane-screen').hidden && !panes.shell && !panes.gone && !state.viewerOpen && !e.isComposing) { e.preventDefault(); if (!e.repeat) sendPaneEsc() }")
  expect(esc).toBeGreaterThan(app.indexOf('openSheets.at(-1).hide()'))
  expect(esc).toBeGreaterThan(app.indexOf('closeSearch() }'))
  expect(esc).toBeLessThan(app.indexOf('!wide.matches && !state.viewerOpen && !e.isComposing) { e.preventDefault(); closePanes() }'))
  expect(body(app, 'async function sendPaneEsc(')).toContain("paneWrite('keys', { keys: ['esc'] })")
  // Stop: while it works, a moment after a send at the earliest; the form's submit sends Esc.
  expect(app).toContain("const stopShown = () => panes.chat && !panes.gone && panes.status === 'working' && !panes.dialog && Date.now() - panes.sentAt > STOP_GUARD_MS")
  expect(app).toContain("if ($('pane-send').classList.contains('stop')) return sendPaneEsc()")
  expect(app).toContain('panes.sentAt = Date.now()')
  expect(css).toContain('.pane-prompt .send.stop::before')
  // Pictures: the photo button (pictures only), pasting, and the ids sent with the prompt.
  expect(html).toContain('<input type="file" id="pane-file-input" accept="image/*" multiple hidden>')
  expect(app).toContain("await paneWrite('prompt', files.length ? { text, files } : { text })")
  expect(app).toContain("$('pane-attach').hidden = !panes.chat || panes.gone || paneInput.disabled")
  expect(body(app, 'function histNodes(')).toContain('picturesOf(it.text)')
})

test('an interruption (Esc while it worked, or on a dialog) is a note in the chat, not a prompt', () => {
  const p = join(mkdtempSync(join(tmpdir(), 'tail-')), 't.jsonl')
  writeFileSync(p, [
    user('Run the tests'),
    line({ type: 'user', timestamp: '2026-12-01T10:00:02Z', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }),
    line({ type: 'user', timestamp: '2026-12-01T10:00:03Z', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]\n' }] } }),
  ].join('\n') + '\n')
  expect(readTranscriptAfter(p, 0).items.map(i => [i.kind, i.text])).toEqual([['user', 'Run the tests'], ['note', 'Interrupted'], ['note', 'Interrupted']])
})

// ---------- the queue, the suggestion, no key rows in the chat ----------

import { inputBox } from '../web/session.js'

test('the queue: sent while it works, a message waits (enqueue) until taken mid-turn (remove, then a queued_command) or as the next turn (dequeue)', () => {
  const p = join(mkdtempSync(join(tmpdir(), 'q-')), 't.jsonl')
  const q = (operation: string, content?: string) => line({ type: 'queue-operation', operation, timestamp: '2026-12-01T11:21:23Z', ...(content != null ? { content } : {}) })
  writeFileSync(p, [
    user('Build it'),
    q('enqueue', 'and queue the message instead of waiting'),
    q('enqueue', '<cross-session-message from="uds:/x" from-name="ada-1">ready when you are</cross-session-message>'),
    q('remove', 'and queue the message instead of waiting'),
    line({ type: 'attachment', timestamp: '2026-12-01T11:22:02Z', attachment: { type: 'queued_command', prompt: [{ type: 'text', text: 'and queue the message instead of waiting' }, { type: 'image', source: {} }] } }),
    q('dequeue'),
    user('Another Claude session sent a message:\n<cross-session-message from="uds:/x" from-name="ada-1">ready when you are</cross-session-message>'),
  ].join('\n') + '\n')
  const items = readTranscriptAfter(p, 0).items
  expect(items.map(i => [i.kind, i.op ?? '', i.text, i.name ?? ''])).toEqual([
    ['user', '', 'Build it', ''],
    ['queue', 'enqueue', 'and queue the message instead of waiting', ''],
    ['queue', 'enqueue', 'ready when you are', 'ada-1'],
    ['queue', 'remove', 'and queue the message instead of waiting', ''],
    ['user', '', 'and queue the message instead of waiting\n\n[image]', ''],
    ['queue', 'dequeue', '', ''],
    ['peer', '', 'ready when you are', 'ada-1'],
  ])
  // Queue records don't count as turns when paging back.
  expect(readTranscript(p, { limit: 1 }).items.at(-1)).toMatchObject({ kind: 'peer' })
})

test('the app keeps the queue from those and shows it under the chat, marked Queued', async () => {
  const app = await web('app.js'), html = await web('index.html')
  const apply = body(app, 'function applyQueue(')
  expect(apply).toContain("if (it.op === 'enqueue') panes.queue.push(")
  expect(apply).toContain("else if (it.op === 'dequeue') panes.queue.shift()")
  expect(apply).toContain('panes.queue.findIndex(q => q.text === it.text)')
  expect(app).toContain('if (newest) applyQueue(r.items)')
  expect(body(app, 'async function pollTail(')).toContain('applyQueue(r.items)')
  expect(body(app, 'function histNodes(')).toContain("if (it.kind === 'queue') continue")
  expect(html.indexOf('id="pane-queued"')).toBeGreaterThan(html.indexOf('id="pane-hist"'))
  expect(html.indexOf('id="pane-queued"')).toBeLessThan(html.indexOf('id="pane-lines"'))
})

test('the suggested next prompt is the dim text in Claude Code\'s input box; typed text is not', () => {
  const rule = '─'.repeat(60)
  const screen = (input: string) => ['⏺ Done.', '', rule, input, rule, '  Opus 5.5 | ███░░░░░░░ 31% | main', '  ⏵⏵ auto mode on (shift+tab to cycle)'].join('\n')
  // As captured from idle Claude Code sessions in Rex (with the hub's colour handling).
  expect(inputBox(screen('❯\u00a0\x1b[0m\x1b[2mclean up the worktrees\x1b[0m'))).toEqual({ suggestion: 'clean up the worktrees', typed: '' })
  expect(inputBox(screen('❯\u00a0'))).toEqual({ suggestion: '', typed: '' })
  expect(inputBox(screen('❯ half a sentence typed at the desk'))).toEqual({ suggestion: '', typed: 'half a sentence typed at the desk' })
  // A suggestion that wraps onto a second line of the box.
  const two = ['x', rule, '❯ \x1b[2mdelete the stock investing domain\x1b[0m', '  \x1b[2mfor me\x1b[0m', rule, 'status'].join('\n')
  expect(inputBox(two)?.suggestion).toBe('delete the stock investing domain for me')
  // No box in view (a dialog, a pager): nothing.
  expect(inputBox(' ❯ 1. Yes\n   2. No')).toBeNull()
})

test('the chat has no key rows (the screen keeps them); the suggestion goes in with a tap or Tab', async () => {
  const app = await web('app.js'), html = await web('index.html')
  const chrome = body(app, 'function refreshPaneChrome(')
  expect(chrome).toContain('const keys = keysShown() && !chatShown()')
  expect(chrome).toContain('kb.hidden = chatShown()')
  expect(chrome).toContain('inputBox(panes.raw)?.suggestion')
  expect(html).toContain('id="pane-suggest"')
  expect(app).toContain("if (e.key === 'Tab' && !e.shiftKey && !paneInput.value && !$('pane-suggest').hidden) { e.preventDefault(); return takeSuggestion() }")
  expect(body(app, 'function takeSuggestion(')).toContain('paneInput.value = panes.suggestion')
})

// ---------- file diffs on the screen, folded ----------

import { parseAnsi, layoutScreen, diffBlocks } from '../web/term.js'

test('a file diff on the screen is one folded block: numbered +/- rows on a background, their wrapped lines and the unchanged lines between', () => {
  // As Claude Code draws an edit in Rex (colours as captured: green on dark green for an added line).
  const add = (n: string, t: string) => `     \x1b[0m\x1b[38;2;80;200;80m\x1b[48;2;2;40;0m${n} +\x1b[0m\x1b[38;2;248;248;242m\x1b[48;2;2;40;0m${t}\x1b[0m`
  const del = (n: string, t: string) => `     \x1b[0m\x1b[38;2;220;90;90m\x1b[48;2;60;0;0m${n} -\x1b[0m\x1b[38;2;248;248;242m\x1b[48;2;60;0;0m${t}\x1b[0m`
  const screen = [
    '⏺ Update(notes/brief.md)',
    '  ⎿  Updated notes/brief.md with 3 additions and 1 removal',
    '       28  ## Built',
    del(' 29', 'Old line'),
    add(' 29', '- **Showing.** The owner picks a window or a tab, and a bar at the top says so; the'),
    add('    ', 'browser\'s own Stop sharing works too.'),
    '       30  ',
    add(' 31', '## Checked'),
    '      33          await untilShown(page, () => document.getElementById(',
    "           'wall').hidden)", // an unchanged line it wrapped: no number, deeper
    '      ...',
    '      40  ## Not checked',
    add(' 41', ''),
    '',
    '⏺ The brief is updated.',
    '  - 3 tests pass', // a list line is not a diff
  ].join('\n')
  const rows = layoutScreen(parseAnsi(screen)).rows
  const blocks = diffBlocks(rows)
  expect(blocks).toHaveLength(1)
  const [b] = blocks
  expect(b).toMatchObject({ added: 3, removed: 1 }) // both hunks, across the "..." between them
  const text = (r: any) => r.spans.map((s: any) => s.t).join('')
  expect(text(rows[b.start])).toBe('28  ## Built')
  expect(text(rows[b.end])).toMatch(/^41 \+/)
  expect(text(rows[b.start - 1])).toMatch(/Updated notes\/brief\.md/)
  // Lines with no change in them, or no background, are no diff.
  expect(diffBlocks(layoutScreen(parseAnsi('  12  plain numbered line\n  13  another')).rows)).toEqual([])
  expect(diffBlocks(layoutScreen(parseAnsi('  + a plain plus line\n  - a plain minus line')).rows)).toEqual([])
})

test('the screen folds each diff, closed at first, and keeps the ones opened across its refreshes', async () => {
  const app = await web('app.js'), strings = await web('strings.js')
  const render = body(app, 'function renderPaneText(')
  expect(render).toContain('const diffs = new Map(diffBlocks(rows).map(b => [b.start, b]))')
  expect(render).toContain("h('details', { class: 'tdiff', open: panes.diffOpen.has(key),")
  expect(render).toContain('S.paneDiff(d.added, d.removed)')
  expect(strings).toContain('paneDiff: (added, removed) =>')
})
