import { test, expect } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { startHub } from './helpers'
import { rexProvider, rexBundledCli, combinedProvider, createPaneWatcher, rexCli, rexShellBackend, PANE_KEEP_MS, rexStatus, rexAgent, rexVtSpaces, rexPaneId, parseRexPaneId, PaneError, type Pane, type PaneProvider, type Runner } from '../hub/panes'

const S = 'session:01a1a1c7-8977-7b0c-a168-25b49b93a925'
const B1 = 'block:01a1a1c7-8977-7bc7-a5a7-51aa30da369d'
const B2 = 'block:01a1a1c7-0000-7bc7-a5a7-51aa30da369d'
const claude = { foreground: { pid: 7, argv0: 'claude', invoked_path: '/u/.local/bin/claude', name: '2.1.317', cwd: '/work/proj-r' } }
const zsh = { foreground: { pid: 8, argv0: '-zsh', name: 'zsh', cwd: '/work' } }

/** A fake rex CLI: answers by argv, records every call. */
function fakeRex(over: Record<string, { code?: number; stdout: string; stderr?: string }> = {}) {
  const calls: string[][] = []
  const run: Runner = async argv => {
    if (argv[1] !== '--autostart=false') throw new Error('rex called without --autostart=false: a poll must never restart Rex')
    const a = argv.slice(2)
    calls.push(a)
    const key = a.join(' ')
    for (const [k, v] of Object.entries(over)) if (key.startsWith(k)) return { code: v.code ?? 0, stdout: v.stdout, stderr: v.stderr ?? '' }
    // Rex 1.0 finds a block from outside its session only when the session is named.
    const bi = a.indexOf('-b')
    if (bi >= 0 && !(a[bi - 2] === '-s' && a[bi - 1] === S)) return { code: 1, stdout: '', stderr: `Error: block target "${a[bi + 1]}" not found` }
    if (key === 'api call session.list') return { code: 0, stdout: JSON.stringify({ sessions: [{ session_id: S, label: 'board' }] }), stderr: '' }
    if (key.startsWith('api call session.list_blocks')) return { code: 0, stdout: JSON.stringify({ blocks: [
      { block_id: B1, creator_name: 'com.superlogical.terminal' },
      { block_id: B2, creator_name: 'com.superlogical.terminal' },
      { block_id: 'block:x', creator_name: 'com.superlogical.onboarding' },
    ] }), stderr: '' }
    if (key === `block call -s ${S} -b ${B1} process`) return { code: 0, stdout: JSON.stringify(claude), stderr: '' }
    if (key === `block call -s ${S} -b ${B2} process`) return { code: 0, stdout: JSON.stringify(zsh), stderr: '' }
    if (key === `block call -s ${S} -b ${B1} program_status`) return { code: 0, stdout: JSON.stringify({ records: [{ state: 'blocked', kind: 'question', owner: { pid: 7 } }] }), stderr: '' }
    if (key === `block call -s ${S} -b ${B1} title`) return { code: 0, stdout: '{"title":"✳ Tea or coffee"}', stderr: '' }
    return { code: 0, stdout: '{}', stderr: '' }
  }
  return { calls, run }
}

test('rex: pane ids carry session and block, and nothing else parses', () => {
  const id = rexPaneId(S, B1)
  expect(id).toBe('rex:01a1a1c7-8977-7b0c-a168-25b49b93a925:01a1a1c7-8977-7bc7-a5a7-51aa30da369d')
  expect(id.length).toBeLessThanOrEqual(100)
  expect(parseRexPaneId(id)).toEqual({ session: S, block: B1 })
  for (const bad of ['w1:p1', 'rex:x:y', `${id};rm`, `rex:${'0'.repeat(36)}`]) expect(parseRexPaneId(bad)).toBeNull()
})

test('rex: status comes from the foreground program; stale, unknown and error records are handled', () => {
  expect(rexStatus({ records: [{ state: 'working', owner: { pid: 7 } }] }, claude)).toBe('working')
  expect(rexStatus({ records: [{ state: 'blocked', owner: { pid: 99 } }] }, claude)).toBe('unknown') // an earlier program's report
  expect(rexStatus({ records: [{ id: 'build', state: 'working' }] }, claude)).toBe('unknown') // child records don't count
  expect(rexStatus({ records: [{ state: 'error' }] }, claude)).toBe('idle')
  expect(rexStatus({ records: [] }, claude)).toBe('unknown')
  expect(rexAgent(claude)).toBe('claude')
  expect(rexAgent(zsh)).toBeNull()
  expect(rexAgent({})).toBeNull()
  // A launcher script (zsh running claude as its child): Claude Code's own report says so.
  const cc = { records: [{ state: 'blocked', app: 'claude-code', effective_app: 'claude-code', owner: { pid: 8 } }] }
  expect(rexAgent(zsh, cc)).toBe('claude')
  expect(rexAgent(zsh, { records: [{ state: 'done', app: 'claude-code', owner: { pid: 99 } }] })).toBeNull() // an earlier claude, gone
  expect(rexAgent(zsh, { records: [{ state: 'working', app: 'other', owner: { pid: 8 } }] })).toBeNull()
})

test('rex: a companion started by its launcher script is listed as a claude pane, its prompt as blocked', async () => {
  const f = fakeRex({ [`block call -s ${S} -b ${B2} program_status`]: { stdout: JSON.stringify({ records: [{ state: 'blocked', app: 'claude-code', owner: { pid: 8 } }] }) } })
  const list = await rexProvider({ bin: '/opt/rex', run: f.run }).list()
  expect(list.map(p => [p.id, p.agent, p.status, p.project])).toEqual([
    [rexPaneId(S, B1), 'claude', 'blocked', 'proj-r'],
    [rexPaneId(S, B2), 'claude', 'blocked', 'work'],
  ])
})

test('rex: cursor-right runs become spaces', () => {
  expect(rexVtSpaces('\x1b[5Ca\x1b[Cb')).toBe('     a b')
})

test('rex: list keeps agent blocks only, with title, status and project', async () => {
  const f = fakeRex()
  const list = await rexProvider({ bin: '/opt/rex', run: f.run }).list()
  expect(list).toEqual([{ id: rexPaneId(S, B1), title: 'Tea or coffee', agent: 'claude', status: 'blocked', cwd: '/work/proj-r', project: 'proj-r', focused: false }])
})

test('rex: screen, keys, text and prompt use argv arrays; prompt is refused under a dialog', async () => {
  const f = fakeRex({ capture: { stdout: '\x1b[1mQ\x1b[0m\r\n\x1b[2C1.\x1b[1CTea\r\n\r\n' } })
  const p = rexProvider({ bin: '/opt/rex', run: f.run })
  const id = rexPaneId(S, B1)
  expect(await p.screen(id, 10, { ansi: true })).toBe('\x1b[1mQ\x1b[0m\n  1. Tea')
  expect(f.calls.at(-1)).toEqual(['capture', '-s', S, '-b', B1, '--format', 'vt'])
  await p.keys(id, ['esc', '2', 'shift+tab'])
  expect(f.calls.at(-1)).toEqual(['send-key', '-s', S, '-b', B1, 'escape', '2', 'shift+tab'])
  await p.text(id, '-x answer')
  const ev = f.calls.at(-1)!
  expect(ev.slice(0, 3)).toEqual(['api', 'call', 'block.event'])
  expect(JSON.parse(ev[3])).toEqual({ session_id: S, block_id: B1, event: { type: 'paste', payload: { text: '-x answer' } } })
  const e = await p.prompt(id, 'hi').catch(x => x)
  expect(e).toBeInstanceOf(PaneError)
  expect(e.code).toBe('agent_blocked')
  expect(await p.screen('w1:p1', 5).catch(x => x.code)).toBe('agent_not_found')
})

test('rex: prompt pastes then presses Enter when the agent is not blocked', async () => {
  const f = fakeRex({ [`block call -s ${S} -b ${B1} program_status`]: { stdout: '{"records":[{"state":"idle","owner":{"pid":7}}]}' } })
  await rexProvider({ bin: '/opt/rex', run: f.run }).prompt(rexPaneId(S, B1), 'go')
  expect(f.calls.slice(-2).map(c => c[0] === 'api' ? c[2] : c.join(' '))).toEqual(['block.event', `send-key -s ${S} -b ${B1} enter`])
})

test('rex: nothing is typed once the agent has ended, though the list still names it', async () => {
  let clock = 0, now: unknown = claude
  const f = fakeRex()
  const run: Runner = async (argv, env, t) => argv.slice(2).join(' ') === `block call -s ${S} -b ${B1} process` ? { code: 0, stdout: JSON.stringify(now), stderr: '' } : f.run(argv, env, t)
  const p = rexProvider({ bin: '/opt/rex', run, now: () => clock })
  const id = rexPaneId(S, B1)
  await p.list()
  now = zsh // Claude quit: its shell is in front
  clock = 5000
  expect((await p.list()).map(x => x.id)).toEqual([id]) // the kept process says claude for up to 30 s
  const before = f.calls.length
  for (const type of [() => p.prompt(id, 'rm -rf build'), () => p.text(id, 'make'), () => p.keys(id, ['enter'])])
    expect(await type().catch(e => e.code)).toBe('agent_not_found')
  expect(f.calls.slice(before).filter(c => c[0] === 'send-key' || c[2] === 'block.event')).toEqual([])
  expect(await p.list()).toEqual([]) // and it is off the list at once
  // One of the hub's own shells has no agent to look for.
  const q = rexProvider({ bin: '/opt/rex', run, now: () => clock, shells: () => new Set([id]) })
  await q.prompt(id, 'ls'); await q.keys(id, ['ctrl+c'])
  expect(f.calls.at(-1)).toEqual(['send-key', '-s', S, '-b', B1, 'ctrl+c'])
})

test('rex: typed but not sent: Enter is tried twice, then the app is told which half happened', async () => {
  const f = fakeRex({ [`block call -s ${S} -b ${B1} program_status`]: { stdout: JSON.stringify({ records: [{ state: 'idle', owner: { pid: 7 } }] }) } }), id = rexPaneId(S, B1)
  let fails = 1
  const run: Runner = async (argv, env, t) => { const r = await f.run(argv, env, t); return argv[2] === 'send-key' && fails-- > 0 ? { code: 1, stdout: '', stderr: 'Error: busy' } : r }
  const p = rexProvider({ bin: '/opt/rex', run })
  await p.list()
  const typed = () => f.calls.filter(c => c[2] === 'block.event').length
  await p.prompt(id, 'go on'); expect(typed()).toBe(1)
  fails = 2
  await expect(p.prompt(id, 'go on')).rejects.toMatchObject({ code: 'typed' }); expect(typed()).toBe(2)
})

test('rex: after a timeout nothing is sent twice, and the app is told it may be there', async () => {
  const f = fakeRex({ [`block call -s ${S} -b ${B1} program_status`]: { stdout: JSON.stringify({ records: [{ state: 'idle', owner: { pid: 7 } }] }) } }), id = rexPaneId(S, B1)
  let hang = 'send-key'
  const run: Runner = async (argv, env, t) => { const r = await f.run(argv, env, t); if (argv[2] === hang || argv[4] === hang) throw new PaneError('timeout', 'timed out'); return r }
  const p = rexProvider({ bin: '/opt/rex', run })
  await p.list()
  const count = (what: string) => f.calls.filter(c => c[0] === what || c[2] === what).length
  await expect(p.prompt(id, 'go on')).rejects.toMatchObject({ code: 'typed' }); expect(count('send-key')).toBe(1)
  hang = 'block.event'
  await expect(p.prompt(id, 'go on')).rejects.toMatchObject({ code: 'maybe' }); expect(count('send-key')).toBe(1)
})

test('rex: a session that hangs from the hub’s start stays "not answering", list after list, and is asked less and less', async () => {
  let clock = 0, asks = 0
  const f = fakeRex(), id = rexPaneId(S, B1)
  const run: Runner = async (argv, env, t) => { if (argv.includes('call') && argv.includes(B1)) { asks++; throw new PaneError('timeout', 'timed out') } return f.run(argv, env, t) }
  const p = rexProvider({ bin: '/opt/rex', run, now: () => clock })
  const seen: boolean[] = []
  for (; clock < 60_000; clock += 3000) { await p.list().catch(() => {}); seen.push(p.stuck!(id)) }
  expect(seen.every(Boolean)).toBe(true)
  expect(asks).toBeLessThan(12)
})

test('rex: a CLI failure becomes a PaneError', async () => {
  const f = fakeRex({ 'api call session.list': { code: 1, stdout: '', stderr: 'Error: dial unix: connection refused\nmore' } })
  const e = await rexProvider({ bin: '/opt/rex', run: f.run }).list().catch(x => x)
  expect(e).toBeInstanceOf(PaneError)
  expect(e.message).toBe('dial unix: connection refused')
})

test('combined: lists are joined, actions go to the provider that listed the pane, one failing provider is skipped', async () => {
  const mk = (ids: string[], log: string[], fail = false): PaneProvider => ({
    async list() { if (fail) throw new PaneError('failed', 'down'); return ids.map(id => ({ id, title: id, agent: 'claude', status: 'idle', cwd: null, project: null, focused: false }) as Pane) },
    async screen(id) { log.push(`screen ${id}`); return id },
    async keys(id) { log.push(`keys ${id}`) },
    async prompt(id) { log.push(`prompt ${id}`) },
    async text(id) { log.push(`text ${id}`) },
  })
  const la: string[] = [], lb: string[] = []
  const c = combinedProvider([mk(['w1:p1'], la), mk(['rex:a'], lb)])
  expect((await c.list()).map(p => p.id)).toEqual(['w1:p1', 'rex:a'])
  await c.keys('rex:a', ['1'])
  await c.screen('w1:p1', 5)
  expect(la).toEqual(['screen w1:p1'])
  expect(lb).toEqual(['keys rex:a'])
  expect(await c.prompt('nope', 'x').catch(e => e.code)).toBe('agent_not_found')

  const d = combinedProvider([mk(['w1:p1'], []), mk([], [], true)])
  expect((await d.list()).map(p => p.id)).toEqual(['w1:p1'])
  const all = combinedProvider([mk([], [], true), mk([], [], true)])
  expect(await all.list().catch(e => e.message)).toBe('down')
})

test('rex: agentPid is the foreground program of the block (its transcript is found by it)', async () => {
  const f = fakeRex()
  const p = rexProvider({ bin: '/opt/rex', run: f.run })
  expect(await p.agentPid!(rexPaneId(S, B1))).toBe(7)
  expect(f.calls.at(-1)).toEqual(['block', 'call', '-s', S, '-b', B1, 'process'])
  const g = fakeRex({ [`block call -s ${S} -b ${B1} process`]: { stdout: '{}' } })
  expect(await rexProvider({ bin: '/opt/rex', run: g.run }).agentPid!(rexPaneId(S, B1))).toBeNull()
  const c = combinedProvider([rexProvider({ bin: '/opt/rex', run: f.run }), { list: async () => [], screen: async () => '', keys: async () => {}, prompt: async () => {}, text: async () => {} }])
  await c.list()
  expect(await c.agentPid!(rexPaneId(S, B1))).toBe(7)
})

test('rex: the CLI comes from the newest numbered build of the server bundle, else Current', () => {
  const v = mkdtempSync(join(tmpdir(), 'rex-versions-'))
  const cli = (b: string) => join(v, b, 'Rex Server.app/Contents/MacOS/rex')
  const put = (b: string) => { mkdirSync(join(cli(b), '..'), { recursive: true }); writeFileSync(cli(b), '') }
  expect(rexBundledCli(join(v, 'missing'))).toBeUndefined()
  expect(rexBundledCli(v)).toBeUndefined()
  put('Current')
  expect(rexBundledCli(v)).toBe(cli('Current'))
  put('2275'); put('999') // 999 < 2275 as numbers, though not as text
  mkdirSync(join(v, '3000')) // a newer build folder without the CLI in it yet
  mkdirSync(join(v, 'Old-1'))
  expect(rexBundledCli(v)).toBe(cli('2275'))
})

test('rex: every call aimed at a block names its session', async () => {
  const f = fakeRex()
  const p = rexProvider({ bin: '/opt/rex', run: f.run })
  const id = rexPaneId(S, B1)
  expect((await p.list()).map(x => x.id)).toEqual([id])
  await p.screen(id, 5); await p.keys(id, ['1']); await p.agentPid!(id)
  await p.prompt(id, 'x').catch(() => {})
  const aimed = f.calls.filter(c => c.includes('-b'))
  expect(aimed.length).toBeGreaterThan(5)
  for (const c of aimed) expect(c.slice(c.indexOf('-b') - 2, c.indexOf('-b'))).toEqual(['-s', S])
})

test('rex: when every block call fails, the list fails and Rex is left alone for 5 s, then 10, 20… up to 5 min', async () => {
  let clock = 0, broken = true
  const f = fakeRex()
  const run: Runner = async (argv, env, t) => broken && argv.includes('block') && argv.includes('call')
    ? (f.calls.push(argv.slice(2)), { code: 1, stdout: '', stderr: 'Error: block target "block:x" not found' })
    : f.run(argv, env, t)
  const p = rexProvider({ bin: '/opt/rex', run, now: () => clock })
  const e = await p.list().catch(x => x)
  expect(e).toBeInstanceOf(PaneError)
  expect(e.message).toBe('every Rex block call failed: block target "block:x" not found')
  const asked = f.calls.length
  for (const t of [1000, 4999]) { clock = t; expect(await p.list().catch(x => x.message)).toBe(e.message) }
  expect(f.calls.length).toBe(asked) // not asked again while waiting
  clock = 5000; await p.list().catch(() => {})
  expect(f.calls.length).toBeGreaterThan(asked) // asked again, failed again: now 10 s
  const again = f.calls.length
  clock = 14_999; await p.list().catch(() => {})
  expect(f.calls.length).toBe(again)
  clock = 15_000; broken = false
  expect((await p.list()).map(x => x.id)).toEqual([rexPaneId(S, B1)]) // back: the wait starts over
  broken = true; clock = 15_001
  await p.list().catch(() => {})
  const n = f.calls.length
  clock = 20_000; await p.list().catch(() => {})
  expect(f.calls.length).toBe(n)
  clock = 20_001; await p.list().catch(() => {})
  expect(f.calls.length).toBeGreaterThan(n)
  // Rex not running at all: the same.
  const g = fakeRex({ 'api call session.list': { code: 1, stdout: '', stderr: 'Error: dial unix: connection refused' } })
  let c2 = 0
  const q = rexProvider({ bin: '/opt/rex', run: g.run, now: () => c2 })
  for (let i = 0; i < 50; i++) await q.list().catch(() => {})
  expect(g.calls.length).toBe(1)
  // The wait stops growing at 5 min.
  for (let i = 0; i < 12; i++) { c2 += 5 * 60_000; await q.list().catch(() => {}) }
  expect(g.calls.length).toBe(13)
})

test('rex: one block gone among others is not a failure', async () => {
  const f = fakeRex({ [`block call -s ${S} -b ${B2} process`]: { code: 1, stdout: '', stderr: 'Error: block target not found' } })
  const p = rexProvider({ bin: '/opt/rex', run: f.run })
  expect((await p.list()).map(x => x.id)).toEqual([rexPaneId(S, B1)])
  expect((await p.list()).map(x => x.id)).toEqual([rexPaneId(S, B1)])
})

test('rex: at most four rex processes at a time, however many blocks', async () => {
  const blocks = Array.from({ length: 30 }, (_, i) => ({ block_id: `block:${String(i).padStart(8, '0')}-0000-7bc7-a5a7-51aa30da369d`, creator_name: 'com.superlogical.terminal' }))
  let active = 0, most = 0
  const f = fakeRex({ 'api call session.list_blocks': { stdout: JSON.stringify({ blocks }) } })
  const run: Runner = async (argv, env, t) => {
    active++; most = Math.max(most, active)
    await Bun.sleep(1)
    try { return argv.includes('-b') ? { code: 0, stdout: JSON.stringify(claude), stderr: '' } : await f.run(argv, env, t) } finally { active-- }
  }
  const p = rexProvider({ bin: '/opt/rex', run })
  const [list] = await Promise.all([p.list(), ...blocks.map(b => p.screen(rexPaneId(S, b.block_id), 5))]) // the list, and the user everywhere at once
  expect(list.length).toBe(30)
  expect(most).toBe(4)
})

test('rex: a title, an agent\'s process, a session\'s blocks and that a block is a plain shell are asked again only every 30 s; a waiting agent\'s status every time', async () => {
  let clock = 0
  const f = fakeRex()
  const p = rexProvider({ bin: '/opt/rex', run: f.run, now: () => clock })
  const count = (what: string, b: string) => f.calls.filter(c => c.join(' ') === `block call -s ${S} -b ${b} ${what}`).length
  await p.list()
  clock = 3000; await p.list()
  clock = 6000; await p.list()
  expect(count('title', B1)).toBe(1)
  expect(count('process', B1)).toBe(1)
  expect(count('program_status', B1)).toBe(3) // the agent's state every time
  expect(count('process', B2)).toBe(1) // the plain shell once
  clock = 29_000; await p.list()
  expect(count('title', B1) + count('process', B1) + count('process', B2)).toBe(3)
  expect(f.calls.filter(c => c[2] === 'session.list_blocks').length).toBe(1)
  clock = 30_000; await p.list()
  expect(f.calls.filter(c => c[2] === 'session.list_blocks').length).toBe(2)
  expect(count('title', B1)).toBe(2)
  expect(count('process', B1)).toBe(2)
  expect(count('process', B2)).toBe(2)
  // A shell the hub opened is read every time (its state shows).
  const hub = new Set([rexPaneId(S, B2)])
  const g = fakeRex()
  const q = rexProvider({ bin: '/opt/rex', run: g.run, now: () => clock, shells: () => hub })
  await q.list(); await q.list()
  expect(g.calls.filter(c => c.join(' ') === `block call -s ${S} -b ${B2} process`).length).toBe(2)
})

// ---------- a multiplexer that doesn't answer for a while ----------
/** A provider in memory: its panes, and whether it answers. */
function fakeSide(name: string, prefix: string, panes: [string, Pane['status']][]) {
  const side = { panes, down: false, lists: 0 }
  const provider: PaneProvider = {
    name, owns: id => id.startsWith(prefix),
    async list() {
      side.lists++
      if (side.down) throw new PaneError('timeout', 'timed out after 5000 ms')
      return side.panes.map(([id, status]) => ({ id, title: id, agent: 'claude', status, cwd: null, project: null, focused: false }))
    },
    screen: async () => '', keys: async () => {}, prompt: async () => {}, text: async () => {},
  }
  return { side, provider }
}

test('one slow answer keeps every session, marked stale, and nothing is pushed again when it is back', async () => {
  let clock = 1_000
  const rex = fakeSide('Rex', 'rex:', [['rex:a', 'blocked'], ['rex:b', 'blocked'], ['rex:c', 'idle']]), herdr = fakeSide('herdr', 'w', [['w1:p1', 'working']])
  const pushed: string[] = []
  const w = createPaneWatcher({ provider: combinedProvider([herdr.provider, rex.provider], () => clock), watched: () => true, onChange: () => {}, onBlocked: p => pushed.push(p.id), now: () => clock })
  const at = async (t: number) => { clock = t; await w.refresh(); return w.current().panes.map(p => `${p.id}${p.stale ? ' stale' : ''}`) }
  const all = ['w1:p1', 'rex:a', 'rex:b', 'rex:c']
  expect(await at(1_000)).toEqual(all)
  const changed = w.current().panes.map(p => p.changed)
  rex.side.down = true
  expect(await at(3_600_000)).toEqual(['w1:p1', 'rex:a stale', 'rex:b stale', 'rex:c stale'])
  rex.side.down = false
  expect(await at(3_606_000)).toEqual(all)
  expect(pushed).toEqual([])
  expect(w.current().panes.map(p => p.changed)).toEqual(changed) // "waiting since" doesn't start over
  // Gone for longer than they're kept: off the list, and still no news when it comes back the same.
  rex.side.down = true
  await at(4_000_000)
  expect(await at(4_000_000 + PANE_KEEP_MS)).toEqual(['w1:p1'])
  rex.side.down = false
  rex.side.panes = [['rex:a', 'blocked'], ['rex:c', 'blocked']] // b was answered and closed meanwhile, c asks something new
  expect(await at(5_000_000)).toEqual(['w1:p1', 'rex:a', 'rex:c'])
  expect(pushed).toEqual(['rex:c'])
})

test('Rex answering for the first time after the hub started is a baseline too; what blocks after that is pushed', async () => {
  let clock = 0
  const rex = fakeSide('Rex', 'rex:', [['rex:a', 'blocked'], ['rex:b', 'working']]), herdr = fakeSide('herdr', 'w', [])
  rex.side.down = true
  const pushed: string[] = []
  const w = createPaneWatcher({ provider: combinedProvider([herdr.provider, rex.provider], () => clock), watched: () => true, onChange: () => {}, onBlocked: p => pushed.push(p.id), now: () => clock })
  await w.refresh()
  clock = 10_000; rex.side.down = false; await w.refresh()
  expect(pushed).toEqual([])
  clock = 13_000; rex.side.panes[1][1] = 'blocked'; herdr.side.panes = [['w1:p1', 'blocked']]; await w.refresh()
  expect(pushed).toEqual(['w1:p1', 'rex:b'])
})

test('rex: one session that doesn\'t answer keeps its place, and is left alone for 5 s, then 10', async () => {
  let clock = 0, hung = false
  const cc = { stdout: JSON.stringify({ records: [{ state: 'idle', app: 'claude-code', owner: { pid: 8 } }] }) }
  const f = fakeRex({ [`block call -s ${S} -b ${B2} program_status`]: cc })
  const tries: number[] = []
  const run: Runner = async (argv, env, t) => {
    if (hung && argv.includes(B1)) { tries.push(clock); throw new PaneError('timeout', 'timed out after 5000 ms') }
    return f.run(argv, env, t)
  }
  const p = rexProvider({ bin: '/opt/rex', run, now: () => clock })
  const list = async (t: number) => { clock = t; return (await p.list()).map(x => `${x.title}${x.stale ? ' stale' : ''}`) }
  expect(await list(0)).toEqual(['Tea or coffee', 'board'])
  hung = true
  for (const t of [3_000, 6_000, 9_000, 12_000, 15_000, 18_000, 21_000]) expect(await list(t)).toEqual(['Tea or coffee stale', 'board'])
  expect(tries).toEqual([3_000, 9_000, 21_000])
  hung = false
  expect(await list(41_000)).toEqual(['Tea or coffee', 'board'])
  hung = true
  await list(44_000)
  expect(await list(41_000 + PANE_KEEP_MS)).toEqual(['Tea or coffee stale', 'board']) // however long: Rex still names it, so it hasn't ended
})

test('rex: a session whose launcher hides Claude isn\'t taken for a plain shell when its status is slow', async () => {
  let clock = 0, hung = false
  const cc = JSON.stringify({ records: [{ state: 'blocked', app: 'claude-code', owner: { pid: 8 } }] })
  const f = fakeRex({ [`block call -s ${S} -b ${B2} program_status`]: { stdout: cc } })
  const run: Runner = async (argv, env, t) => { if (hung && argv.includes(B2) && argv.includes('program_status')) throw new PaneError('timeout', 'slow'); return f.run(argv, env, t) }
  const p = rexProvider({ bin: '/opt/rex', run, now: () => clock })
  expect((await p.list()).length).toBe(2)
  hung = true; clock = 60_000
  expect((await p.list()).map(x => [x.status, !!x.stale])).toEqual([['blocked', false], ['blocked', true]])
})

test('rex: "not running" is never read as "that session is gone"; a screen that failed isn\'t asked again for 5 s', async () => {
  let clock = 0
  const over: Record<string, { code: number; stdout: string; stderr: string }> = {}
  const f = fakeRex(over)
  const p = rexProvider({ bin: '/opt/rex', run: f.run, now: () => clock })
  const id = rexPaneId(S, B1)
  await p.list()
  for (const k of ['api', 'block', 'capture']) over[k] = { code: 1, stdout: '', stderr: 'Error: dial unix /tmp/x.sock: connect: no such file or directory' }
  expect(await p.screen(id, 5).catch(e => e.code)).toBe('unreachable')
  await p.list().catch(() => {})
  over.capture.stderr = 'Error: block target not found' // a Rex in trouble can't say what's gone
  const n = f.calls.length
  for (const t of [10, 1_500, 3_000, 4_500]) { clock = t; expect(await p.screen(id, 5).catch(e => e.code)).toBe('unreachable') }
  expect(f.calls.length).toBe(n + 1)
  clock = 5_010; await p.screen(id, 5).catch(() => {})
  expect(f.calls.length).toBe(n + 2)
})

test('a multiplexer that stops answering is logged once, and once when it is back; the app is told both times', async () => {
  let clock = 0
  const rex = fakeSide('Rex', 'rex:', [['rex:a', 'idle']]), herdr = fakeSide('herdr', 'w', [['w1:p1', 'idle']])
  const log: string[] = [], told: string[] = []
  const provider = combinedProvider([herdr.provider, rex.provider], () => clock)
  const w = createPaneWatcher({ provider, watched: () => true, onChange: () => told.push(provider.states().filter(s => !s.ok).map(s => s.name).join()), onBlocked: () => {}, now: () => clock, log: m => log.push(m) })
  await w.tick()
  rex.side.down = true
  for (const t of [10_000, 13_000, 16_000, 19_000]) { clock = t; await w.tick() }
  expect(provider.states()[1]).toEqual({ name: 'Rex', ok: false, error: 'timed out after 5000 ms', since: 10_000, next_try: null })
  rex.side.down = false; clock = 45_000; await w.tick()
  clock = 48_000; await w.tick()
  expect(log).toEqual(['hub: panes: Rex isn\'t answering: timed out after 5000 ms', 'hub: panes: Rex answers again, after 35 s'])
  expect(told).toEqual(['', 'Rex', ''])
  // None answering from the start: said just the same.
  const both = combinedProvider([rex.provider], () => clock), l2: string[] = []
  rex.side.down = true
  const w2 = createPaneWatcher({ provider: both, watched: () => true, onChange: () => l2.push('told'), onBlocked: () => {}, now: () => clock, log: m => l2.push(m) })
  await w2.tick(); await w2.tick()
  expect(l2).toEqual(['hub: panes: Rex isn\'t answering: timed out after 5000 ms', 'told'])
})

test('rex: the user looking tries it before the wait is over, at most every 5 s, and the wait doesn\'t grow by it', async () => {
  let clock = 0
  const f = fakeRex({ 'api call session.list': { code: 1, stdout: '', stderr: 'Error: dial unix: connection refused' } })
  const p = rexProvider({ bin: '/opt/rex', run: f.run, now: () => clock })
  const at = async (t: number, retry = false) => { clock = t; await p.list({ retry }).catch(() => {}); return f.calls.length }
  expect(await at(0)).toBe(1); expect(await at(5_000)).toBe(2); expect(await at(15_000)).toBe(3) // next: 35 s
  expect(p.nextTry!()).toBe(35_000)
  expect(await at(16_000, true)).toBe(3)
  expect(await at(20_000, true)).toBe(4)
  expect(await at(21_000, true)).toBe(4)
  expect(await at(34_000)).toBe(4)
  expect(await at(35_000)).toBe(5)
  expect(p.nextTry!()).toBe(75_000)
})

test('rex: after a failure the CLI is looked up again, so a Rex update needs no hub restart', async () => {
  let clock = 0, build = '100', server = '100'
  const f = fakeRex(), used: string[] = []
  const run: Runner = async (argv, env, t) => { used.push(argv[0]); return argv[0] === `/v/${server}` ? f.run(argv, env, t) : { code: 1, stdout: '', stderr: 'Error: block target not found' } }
  const p = rexProvider({ bin: rexCli(() => `/v/${build}`), run, now: () => clock })
  expect((await p.list()).length).toBe(1)
  build = '200' // installed, the server still runs the old one: the CLI that works stays
  clock = 3_000; expect((await p.list()).length).toBe(1)
  server = '200'
  clock = 6_000; expect(await p.list().catch(e => e.code)).toBe('agent_not_found')
  clock = 11_000; expect((await p.list()).length).toBe(1)
  expect([...new Set(used)]).toEqual(['/v/100', '/v/200'])
})

test('rex: a shell is not taken for closed when Rex isn\'t running', async () => {
  const run: Runner = async () => ({ code: 1, stdout: '', stderr: 'Error: dial unix /tmp/x.sock: connect: no such file or directory' })
  expect(await rexShellBackend({ bin: '/opt/rex', run }).probe(rexPaneId(S, B1)).catch(e => e.code)).toBe('unreachable')
})

/** A Rex with `n` sessions of one Claude each. Every process takes `ms`; one aimed at a session in `hung` times out after 2 s. */
function bigRex(n: number, ms = 0) {
  const uuid = (i: number, k: string) => `${String(i).padStart(8, '0')}-0000-7bc7-a5a7-${k.repeat(12)}`
  const rex = { calls: [] as string[], hung: new Set<string>(), states: Array.from({ length: n }, () => 'working' as string), ids: Array.from({ length: n }, (_, i) => `rex:${uuid(i, 'a')}:${uuid(i, 'b')}`) }
  const run: Runner = async argv => {
    const a = argv.slice(2), key = a.join(' '), i = rex.ids.findIndex((_, i) => key.includes(uuid(i, 'a')))
    rex.calls.push(key)
    if (a.includes('-b') && rex.hung.has(rex.ids[i])) { await Bun.sleep(2000); throw new PaneError('timeout', 'timed out') }
    if (ms) await Bun.sleep(ms)
    const out = key === 'api call session.list' ? { sessions: rex.ids.map((_, i) => ({ session_id: `session:${uuid(i, 'a')}`, label: `s${i}` })) }
      : key.startsWith('api call session.list_blocks') ? { blocks: [{ block_id: `block:${uuid(i, 'b')}`, creator_name: 'com.superlogical.terminal' }] }
      : a.at(-1) === 'process' ? claude : a.at(-1) === 'program_status' ? { records: [{ state: rex.states[i], owner: { pid: 7 } }] } : { title: `Session ${i}` }
    return { code: 0, stdout: JSON.stringify(out), stderr: '' }
  }
  return { rex, run }
}

test('a tap asks its own session only: one that hangs doesn\'t hold up the others', async () => {
  const { rex, run } = bigRex(10, 10)
  const h = startHub({ paneProvider: rexProvider({ bin: '/opt/rex', run }), paneTiming: { fastMs: 600_000, slowMs: 600_000 } })
  const tap = async (i: number) => {
    const t = performance.now()
    const r = await h.user(`/api/panes/${encodeURIComponent(rex.ids[i])}/keys`, { method: 'POST', body: JSON.stringify({ keys: ['1'] }), headers: { 'x-hub-action': '1' } })
    return { status: r.status, ms: performance.now() - t }
  }
  try {
    await h.user('/api/panes')
    rex.calls.length = 0
    expect((await tap(1)).status).toBe(200)
    expect(rex.calls.length).toBeLessThanOrEqual(5) // was a whole list and 3 more
    expect(rex.calls.filter(c => !c.includes(rex.ids[1].split(':')[2]))).toEqual([])
    rex.hung.add(rex.ids[0])
    const list = h.user('/api/panes'), stuck = tap(0) // both waiting on the one that hangs
    await Bun.sleep(100)
    const ok = await tap(2)
    expect(ok.status).toBe(200)
    expect(ok.ms).toBeLessThan(1000)
    expect((await stuck).status).toBe(504)
    expect(((await (await list).json()) as any).panes.length).toBe(10)
  } finally { h.hub.stop() }
})

test('rex: a minute of lists with 10 sessions starts far fewer processes than one per question', async () => {
  const minute = async (everyMs: number, busy: number) => {
    let clock = 0
    const { rex, run } = bigRex(10)
    rex.states = rex.states.map((_, i) => (i < busy ? 'working' : 'idle'))
    const p = rexProvider({ bin: '/opt/rex', run, now: () => clock })
    await p.list(); rex.calls.length = 0
    for (clock = everyMs; clock <= 60_000; clock += everyMs) await p.list()
    return rex.calls.length
  }
  // Before: 500 at 3 s, whatever the sessions did.
  expect(await minute(3_000, 10)).toBe(280)
  expect(await minute(3_000, 3)).toBeLessThan(200)
  expect(await minute(6_000, 3)).toBeLessThan(150)
  expect(await minute(15_000, 3)).toBeLessThan(120)
})

test('rex: what is kept never hides news for long: a write, a session gone, a new one, Claude restarted', async () => {
  let clock = 0
  const { rex, run } = bigRex(3)
  rex.states = ['idle', 'idle', 'idle']
  const p = rexProvider({ bin: '/opt/rex', run, now: () => clock })
  const list = async (t: number, full = false) => { clock = t; return (await p.list({ full })).map(x => x.status) }
  expect(await list(0)).toEqual(['idle', 'idle', 'idle'])
  rex.states[0] = 'working'; rex.states[1] = 'working'
  await p.prompt(rex.ids[0], 'go')
  expect(await list(3_000)).toEqual(['working', 'idle', 'idle']) // the one just written to is asked at once
  expect(await list(9_000)).toEqual(['working', 'working', 'idle']) // the others within 9 s
  rex.states[2] = 'blocked'
  expect(await list(10_000, true)).toEqual(['working', 'working', 'blocked']) // or when the user opens Sessions

  // One session, its block closed and another opened between two reads of its blocks.
  let block = B1, pid = 7
  const f = fakeRex()
  const one: Runner = async (argv, env, t) => {
    const key = argv.slice(2).join(' ')
    if (key.startsWith('api call session.list_blocks')) return { code: 0, stdout: JSON.stringify({ blocks: [{ block_id: block, creator_name: 'com.superlogical.terminal' }] }), stderr: '' }
    if (argv.includes('-b') && !argv.includes(block)) return { code: 1, stdout: '', stderr: 'Error: block target not found' }
    if (key.endsWith('process')) return { code: 0, stdout: JSON.stringify({ foreground: { ...claude.foreground, pid } }), stderr: '' }
    if (key.endsWith('program_status')) return { code: 0, stdout: JSON.stringify({ records: [{ state: 'working', owner: { pid } }] }), stderr: '' }
    return f.run(argv, env, t)
  }
  clock = 0
  const q = rexProvider({ bin: '/opt/rex', run: one, now: () => clock })
  expect((await q.list()).map(x => x.id)).toEqual([rexPaneId(S, B1)])
  block = B2; clock = 3_000
  expect((await q.list()).map(x => x.id)).toEqual([rexPaneId(S, B2)]) // not taken for Rex failing
  pid = 9; clock = 6_000 // Claude quit and started again: its reports come from another process
  expect((await q.list()).map(x => x.status)).toEqual(['working'])
  expect(await q.agentPid!(rexPaneId(S, B2))).toBe(9)
})
