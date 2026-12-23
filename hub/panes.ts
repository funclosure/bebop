// Panes: agent sessions running in a terminal multiplexer, seen and answered from the PWA.
// The provider is the only part that knows the multiplexer (herdr: https://herdr.dev);
// the watcher and the HTTP side only see the generic Pane shape below.
import { existsSync, readdirSync } from 'fs'
import { basename, join } from 'path'
import type { ShellBackend, ShellProbe, Shareable } from './shells'

export type PaneStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown'
export type Pane = {
  id: string; title: string; agent: string; status: PaneStatus; cwd: string | null; project: string | null; focused: boolean
  /** When the hub last saw its status or title change (ms), or first saw it. The app orders sessions by it. */
  changed?: number
  /** As last seen: its multiplexer, or this one session, isn't answering right now. */
  stale?: boolean
  /** The multiplexer that listed it (combinedProvider). */
  from?: string
}
/** Whether a multiplexer answers. `since`: when it stopped, `next_try`: when it's asked again, if not at the next poll (ms). */
export type ProviderState = { name: string; ok: boolean; error: string | null; since: number | null; next_try: number | null }
export type ListOpts = { retry?: boolean; full?: boolean }

export interface PaneProvider {
  /** As the app and the log call it. */
  name?: string
  /** True for this multiplexer's pane ids. */
  owns?(id: string): boolean
  /** `retry`: the user is looking, so a multiplexer left alone after a failure is tried now (at most every 5 s).
   *  `full`: read what is otherwise kept for a while (which panes there are, a quiet one's status). */
  list(opts?: ListOpts): Promise<Pane[]>
  /** One pane, asked now and without the others: right before a write. Null when it isn't there or
   *  runs no agent; throws when it can't tell. Without it the provider's own list is taken. */
  check?(id: string): Promise<Pane | null>
  /** True for a pane that is there but doesn't answer, while others do. */
  stuck?(id: string): boolean
  /** When a multiplexer left alone after a failure is asked again (ms), null while it answers. */
  nextTry?(): number | null
  /** The pane's screen and recent scrollback, at most `lines` lines (the last ones). Plain
   *  text, or with `ansi` its SGR escapes (colors, bold…) kept and every other escape removed. */
  screen(id: string, lines: number, opts?: { ansi?: boolean }): Promise<string>
  keys(id: string, keys: string[]): Promise<void>
  prompt(id: string, text: string): Promise<void>
  /** Literal text typed into the pane, no Enter; works while a dialog is up (its text field). */
  text(id: string, text: string): Promise<void>
  /** The agent's process id, when the multiplexer knows it (finds its transcript). */
  agentPid?(id: string): Promise<number | null>
}

/** A refusal or failure from the provider: `agent_not_found` only when the session is really gone,
 *  `unreachable` when its multiplexer isn't answering. `code` is passed to the client (e.g. agent_blocked). */
export class PaneError extends Error {
  constructor(public code: string, message: string) { super(message) }
}

/** The only keys the PWA may send. Anything else is refused before the provider sees it. */
export const PANE_KEYS = new Set(['1', '2', '3', '4', '5', '6', '7', '8', '9', 'y', 'n', 'enter', 'esc', 'tab', 'shift+tab', 'up', 'down', 'left', 'right', 'space', 'backspace'])
export const PANE_MAX_KEYS = 8
export const PANE_PROMPT_MAX = 4000
/** Typed text may not carry control characters: Enter, Esc and the rest go as keys. */
export const PANE_TEXT_BAD = /[\x00-\x1f\x7f-\x9f]/

const STATUSES = new Set<PaneStatus>(['idle', 'working', 'blocked', 'done', 'unknown'])
const ANSI = /\x1b\[[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()*+#][0-9A-Za-z]|\x1b[@-_]/g
const SGR = /^\x1b\[[0-9;:]*m$/
const TRAILING = /(?:\s|\x1b\[[0-9;:]*m)+$/

export const stripAnsi = (s: string) => s.replace(ANSI, '')
/** Removes every escape except SGR (`ESC [ … m`: colors and text attributes). */
export const keepSgr = (s: string) => s.replace(ANSI, m => (SGR.test(m) ? m : ''))

/**
 * No trailing whitespace on a line, no trailing blank lines, the last `lines` lines.
 * Plain text by default; with `ansi`, SGR escapes are kept (each line ends reset, so
 * a line can be styled on its own) and every other escape is removed.
 */
export function tidyScreen(raw: string, lines: number, ansi = false): string {
  const clean = (ansi ? keepSgr(raw) : stripAnsi(raw)).replace(/\r/g, '')
  const rows = clean.split('\n').map(l => {
    if (!ansi) return l.replace(/\s+$/, '')
    const t = l.replace(TRAILING, '')
    return t && /\x1b/.test(t) ? t + '\x1b[0m' : t
  })
  while (rows.length && !stripAnsi(rows[rows.length - 1])) rows.pop()
  return rows.slice(-lines).join('\n')
}

/** `herdr agent list` output → panes. Entries without an agent (plain shells) are dropped. */
export function parseHerdrList(out: unknown): Pane[] {
  const agents = (out as any)?.result?.agents
  if (!Array.isArray(agents)) throw new PaneError('bad_output', 'unexpected agent list output')
  return agents.filter(a => a && typeof a.pane_id === 'string' && a.agent).map(a => {
    const cwd = typeof a.cwd === 'string' && a.cwd ? a.cwd : null
    return {
      id: a.pane_id,
      title: String(a.terminal_title_stripped || a.agent || a.pane_id),
      agent: String(a.agent),
      status: STATUSES.has(a.agent_status) ? a.agent_status : 'unknown',
      cwd,
      project: cwd ? basename(cwd) : null,
      focused: !!a.focused,
    }
  })
}

export type Runner = (argv: string[], env: Record<string, string>, timeoutMs: number) => Promise<{ code: number; stdout: string; stderr: string }>

/** Runs a command (argv array, never a shell string) and kills it after the timeout. */
export const spawnRunner: Runner = async (argv, env, timeoutMs) => {
  const p = Bun.spawn(argv, { env: { ...process.env, ...env }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  // One that ignores the first signal is killed outright, and what it started may still hold the
  // pipes open: nobody waits for those.
  let t: ReturnType<typeof setTimeout>
  const late = new Promise<never>((_, no) => {
    t = setTimeout(() => {
      p.kill(); setTimeout(() => { if (p.exitCode == null) p.kill(9) }, 1000).unref()
      no(new PaneError('timeout', `timed out after ${timeoutMs} ms`))
    }, timeoutMs)
  })
  try {
    const [stdout, stderr, code] = await Promise.race([late, Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])])
    return { code, stdout, stderr }
  } finally { clearTimeout(t!) }
}

export function herdrProvider(o: { bin: string; socket?: string; timeoutMs?: number; run?: Runner; shells?: () => Set<string> }): PaneProvider {
  const run = o.run ?? spawnRunner
  const env: Record<string, string> = o.socket ? { HERDR_SOCKET_PATH: o.socket } : {}
  const timeout = o.timeoutMs ?? 5000

  // herdr prints JSON on stdout, errors included: {"error":{"code","message"}} with a non-zero exit.
  async function call(args: string[], expectJson = true): Promise<any> {
    const r = await run([o.bin, ...args], env, timeout)
    let parsed: any = null
    try { parsed = JSON.parse(r.stdout) } catch {}
    if (r.code !== 0 && !parsed?.error) try { parsed = JSON.parse(r.stderr) } catch {} // `agent read` prints its errors there
    if (parsed?.error) throw new PaneError(String(parsed.error.code ?? 'error'), String(parsed.error.message ?? 'herdr error'))
    if (r.code !== 0) throw new PaneError('failed', (r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}`)
    if (!expectJson) return r.stdout
    if (parsed == null) throw new PaneError('bad_output', 'herdr did not print JSON')
    return parsed
  }

  const isShell = (id: string) => !!o.shells?.().has(id)
  return {
    name: 'herdr',
    owns: id => !parseRexPaneId(id),
    async list() {
      const agents = parseHerdrList(await call(['agent', 'list']))
      const shells = o.shells?.() ?? new Set<string>()
      if (!shells.size) return agents
      // The hub's own shells (opened or shared, hub/shells.ts): plain panes, so not in the agent list.
      const have = new Set(agents.map(a => a.id))
      const panes = ((await call(['pane', 'list']).catch(() => null))?.result?.panes ?? []).filter((p: any) => shells.has(p?.pane_id) && !have.has(p.pane_id))
      const extra = await Promise.all(panes.map(async (p: any): Promise<Pane> => {
        const pi = (await call(['pane', 'process-info', '--pane', p.pane_id]).catch(() => null))?.result?.process_info
        const fg = pi?.foreground_processes?.[0]?.pid
        const cwd = p.foreground_cwd || p.cwd || null
        return { id: p.pane_id, title: cwd ? basename(cwd) : p.pane_id, agent: 'shell', status: pi ? (fg == null || fg === pi.shell_pid ? 'idle' : 'working') : 'unknown', cwd, project: cwd ? basename(cwd) : null, focused: !!p.focused }
      }))
      return [...agents, ...extra]
    },
    // `recent` = the visible screen plus the scrollback above it, so a tall phone screen fills up.
    async screen(id, lines, opts) {
      const ansi = !!opts?.ansi
      const read = (source: string) => call([isShell(id) ? 'pane' : 'agent', 'read', id, '--source', source, '--lines', String(lines), '--format', ansi ? 'ansi' : 'text'], false)
      // While a dialog is up in an alternate-screen session (newer Claude Code), herdr can't
      // scroll for the history and refuses; the visible screen still holds the dialog.
      const out = await read('recent').catch(e => { if (e instanceof PaneError && e.code === 'agent_not_idle') return read('visible'); throw e })
      return tidyScreen(out, lines, ansi)
    },
    // `pane send-*` print nothing on success (the agent commands print JSON).
    // One process, and herdr's alone: nothing in Rex can hold it up.
    async check(id) { return (await this.list()).find(p => p.id === id) ?? null },
    async keys(id, keys) { await (isShell(id) ? call(['pane', 'send-keys', id, ...keys], false) : call(['agent', 'send-keys', id, ...keys])) },
    // The text is the first positional after the target, so a leading '-' is not read as an option.
    // A shell has no agent to prompt: the line is typed, then Enter.
    async prompt(id, text) {
      if (isShell(id)) {
        await call(['pane', 'send-text', id, text], false)
        await call(['pane', 'send-keys', id, 'enter'], false).catch(e => { throw new PaneError('typed', `typed, but Enter failed: ${e?.message ?? e}`) })
        return
      }
      await call(['agent', 'prompt', id, text])
    },
    // `pane send-text` types it as is (no Enter, no blocked check); a leading '-' is text here too.
    async text(id, text) { await call(['pane', 'send-text', id, text], false) },
  }
}

// ---------- Rex (https://superlogical.com/rex) ----------
// A pane is a terminal block running an agent. Its id carries the session too, since a paste
// goes through the server API, which needs both: `rex:<session uuid>:<block uuid>`.

const REX_ID = /^rex:([0-9a-f-]{36}):([0-9a-f-]{36})$/
/** The hub's key names → Rex's key binding syntax. */
const REX_KEYS: Record<string, string> = { esc: 'escape' }
/** Claude Code's spinner or status glyph at the start of a terminal title. */
const TITLE_GLYPH = /^[^\p{L}\p{N}]+\s+/u

/**
 * Rex's CLI inside its app's server bundle (`<versions>/<build>/Rex Server.app/Contents/MacOS/rex`):
 * the newest numbered build that has it, else `Current`. Rex 1.0 installs each update as a folder
 * of its own (Versions/2275) and leaves `Current` behind on an old build, whose CLI doesn't match
 * the server. Looked up when the hub starts and again each time Rex fails (rexCli), so the hub
 * follows Rex's server to a newer build.
 */
export function rexBundledCli(versions: string): string | undefined {
  const cli = (v: string) => join(versions, v, 'Rex Server.app/Contents/MacOS/rex')
  let builds: string[] = []
  try { builds = readdirSync(versions).filter(n => /^\d+$/.test(n)).sort((a, b) => Number(b) - Number(a)) } catch {}
  return [...builds, 'Current'].map(cli).find(p => existsSync(p))
}

/** The CLI to run. Called with `again` after a failure, it's looked up anew. */
export type RexBin = (again?: boolean) => string
export function rexCli(find: () => string | undefined): RexBin {
  let bin = find() ?? 'rex'
  return again => (again ? bin = find() ?? bin : bin)
}
const asBin = (b: string | RexBin): RexBin => (typeof b === 'string' ? () => b : b)

/** At most `n` of the calls given to it run at a time; the rest wait their turn. */
function limiter(n: number) {
  let active = 0
  const queue: (() => void)[] = []
  return async <T>(f: () => Promise<T>): Promise<T> => {
    if (active < n) active++
    else await new Promise<void>(r => queue.push(r)) // the slot is handed over, not counted again
    try { return await f() } finally { const next = queue.shift(); if (next) next(); else active-- }
  }
}

export const rexPaneId = (session: string, block: string) => `rex:${session.replace(/^session:/, '')}:${block.replace(/^block:/, '')}`
export function parseRexPaneId(id: string): { session: string; block: string } | null {
  const m = REX_ID.exec(id)
  return m ? { session: `session:${m[1]}`, block: `block:${m[2]}` } : null
}

/** The status a block's programs reported (OSC 7501), from the current foreground program only. */
export function rexStatus(status: any, process: any): PaneStatus {
  const pid = process?.foreground?.pid
  const recs = (Array.isArray(status?.records) ? status.records : [])
    .filter((r: any) => r && !r.id && (r.owner == null || pid == null || r.owner.pid === pid))
  const s = recs[0]?.state
  if (s === 'error') return 'idle'
  return STATUSES.has(s) ? s : 'unknown'
}

/**
 * The agent running in the foreground, from the block's `process` result; null for a shell.
 * A launcher script (a companion's `bin/<name>`: zsh running claude as its child) is the
 * foreground program, so Claude Code's own status report counts too: a record from the
 * foreground program whose app is claude-code.
 */
export function rexAgent(process: any, status?: any): string | null {
  const f = process?.foreground
  if (!f) return null
  const names = [f.argv0, f.invoked_path && basename(String(f.invoked_path))].filter(Boolean).map(String)
  if (names.includes('claude')) return 'claude'
  const recs = Array.isArray(status?.records) ? status.records : []
  const own = recs.filter((r: any) => r && !r.id && (r.owner == null || r.owner.pid === f.pid))
  return own.some((r: any) => r.app === 'claude-code' || r.effective_app === 'claude-code') ? 'claude' : null
}

/** Rex's `--format vt` moves the cursor right (`ESC [ n C`) in place of runs of spaces. */
export const rexVtSpaces = (s: string) => s.replace(/\x1b\[(\d*)C/g, (_, n) => ' '.repeat(Math.min(Number(n || 1), 1000)))

const cwdOf = (proc: any): string | null => (typeof proc?.foreground?.cwd === 'string' && proc.foreground.cwd ? proc.foreground.cwd : null)

/** A Rex pane that is one of the hub's own shells (hub/shells.ts): idle at its prompt, working while a command runs. */
function rexShellPane(id: string, session: { label?: string }, proc: any): Pane {
  const cwd = cwdOf(proc)
  const childPid = proc?.child?.pid, fgPid = proc?.foreground?.pid
  return {
    id,
    title: (cwd ? basename(cwd) : '') || String(session.label ?? '').replace(/^bebop-shell-/, '') || 'terminal',
    agent: 'shell',
    status: childPid != null && fgPid === childPid ? 'idle' : proc?.foreground ? 'working' : 'unknown',
    cwd,
    project: cwd ? basename(cwd) : null,
    focused: false,
  }
}

/** How long a session's blocks, a block's title, an agent's process (its pid and folder) and that a
 *  block is a plain shell are kept before Rex is asked again. */
const REX_RECHECK_MS = 30_000
/** A working or waiting agent's status is asked every list; a quiet one's only this often. */
const REX_QUIET_MS = 9_000
const QUIET = new Set<PaneStatus>(['idle', 'done', 'unknown'])
/** Rex failing (down, or answering every block with an error) waits this long before the next list, doubling up to REX_WAIT_MAX_MS. */
const REX_WAIT_MS = 5_000, REX_WAIT_MAX_MS = 5 * 60_000
/** One block that doesn't answer while the others do is left alone the same way, up to this long. */
const REX_STUCK_MAX_MS = 60_000
/** How long sessions that stopped answering stay on the list, as last seen. */
export const PANE_KEEP_MS = 10 * 60_000
/** What the CLI prints when Rex isn't running, which must never read as "that session is gone". */
const REX_NO_ANSWER = /no such file|connection refused|dial unix|broken pipe|connection reset/i
const rexErrorCode = (msg: string) => REX_NO_ANSWER.test(msg) ? 'unreachable' : /not.?found|no such|unknown block/i.test(msg) ? 'agent_not_found' : 'failed'
const isGone = (e: unknown) => e instanceof PaneError && e.code === 'agent_not_found'

/**
 * Rex's agent sessions. Each read is a `rex` process, so the list asks as little as it can: at most
 * 4 at a time, 2 of them for the list and 2 for what the user does (one a session), so a session that
 * hangs holds up neither the other sessions' keys nor, for long, the list. Which blocks there are, a
 * block's title and its process are asked every 30 s only (the title also when the status changes, the
 * process when the status goes missing), a quiet agent's status every 9 s, a busy one's every time. None at
 * all while Rex is failing: after a failed list (Rex down, or every block call answered with an
 * error, as a 0.1 CLI did against the 1.0 server) the next ones fail at once for 5 s, then 10, 20…
 * up to 5 min, so nothing retries in a tight loop. One block that doesn't answer among others that do
 * keeps its place as last seen (`stale`), and is asked again after 5 s, 10… up to a minute. Every block call names its session (`-s`): Rex 1.0
 * doesn't find a block from outside its session without it.
 */
export function rexProvider(o: { bin: string | RexBin; timeoutMs?: number; run?: Runner; shells?: () => Set<string>; now?: () => number }): PaneProvider {
  const run = o.run ?? spawnRunner
  const bin = asBin(o.bin)
  const timeout = o.timeoutMs ?? 5000
  const now = o.now ?? Date.now
  const listing = limiter(2), typing = limiter(2)
  const turns = new Map<string, ReturnType<typeof limiter>>()
  /** For a call the user waits for: one at a time a session. */
  const forUser = (id: string) => <T>(f: () => Promise<T>) => {
    let turn = turns.get(id)
    if (!turn) { if (turns.size > 200) turns.clear(); turns.set(id, turn = limiter(1)) }
    return turn(() => typing(f))
  }
  let down: { until: number; wait: number; error: PaneError; /** The last list. */ tried: number; /** The last screen that failed since. */ missed: number } | null = null
  const titles = new Map<string, { at: number; title: any }>()
  const agentProcs = new Map<string, { at: number; proc: any; agent: string }>()
  const plainShells = new Map<string, number>()
  const last = new Map<string, { at: number; pane: Pane }>() // each session as last read
  const blocksOf = new Map<string, { at: number; blocks: any[] }>()
  const states = new Map<string, { at: number; pid: unknown; status: PaneStatus }>()
  const typed = new Map<string, number>() // when the user last wrote to it
  const stuck = new Map<string, { until: number; wait: number }>()

  async function call(args: string[], expectJson = true, gate: <T>(f: () => Promise<T>) => Promise<T> = listing): Promise<any> {
    const r = await gate(() => run([bin(), '--autostart=false', ...args], {}, timeout))  // never let a poll restart Rex (it kills every session in it)
    if (r.code !== 0) {
      const msg = (r.stderr || r.stdout).trim().replace(/^Error:\s*/, '')
      throw new PaneError(rexErrorCode(msg), msg.split('\n')[0].slice(0, 300) || `exit ${r.code}`)
    }
    if (!expectJson) return r.stdout
    try { return JSON.parse(r.stdout) } catch { throw new PaneError('bad_output', 'rex did not print JSON') }
  }
  const target = (id: string) => {
    const t = parseRexPaneId(id)
    if (!t) throw new PaneError('agent_not_found', `not a Rex pane: ${id}`)
    return t
  }
  /** `-s <session> -b <block>`, for every call aimed at one block. */
  const at = (t: { session: string; block: string }) => ['-s', t.session, '-b', t.block]
  const keyName = (k: string) => REX_KEYS[k] ?? k

  /** A session that didn't answer this time, as last seen: Rex still names its block, so it hasn't ended. */
  function asSeen(id: string): Pane | null {
    const l = last.get(id)
    return l ? { ...l.pane, stale: true } : null
  }

  /** One block as a pane, null when it isn't one. `asked` counts the blocks Rex was asked about (and
   *  the sessions whose block list failed): when every one of them failed, the list fails. */
  async function blockPane(session: { session_id: string; label?: string }, block: any, seen: Set<string>, asked: { n: number }, t: number, full: boolean): Promise<Pane | null> {
    if (block?.creator_name !== 'com.superlogical.terminal' || typeof block.block_id !== 'string') return null
    const id = rexPaneId(session.session_id, block.block_id)
    seen.add(id)
    const ours = !!o.shells?.().has(id)
    const shellAt = plainShells.get(id), recheck = full ? REX_QUIET_MS : REX_RECHECK_MS
    if (!ours && shellAt != null && t - shellAt < recheck) return null
    if (now() < (stuck.get(id)?.until ?? 0)) return asSeen(id)
    const b = ['block', 'call', ...at({ session: session.session_id, block: block.block_id })]
    asked.n++
    const known = agentProcs.get(id)
    let proc: any, status: any = null, agent: string | null
    const kept = !ours && !!known && t - known.at < recheck
    if (kept) ({ proc, agent } = known!)
    else {
      proc = await call([...b, 'process'])
      agent = rexAgent(proc)
      if (!agent && proc?.foreground) { // a launcher script around claude? its status report says
        status = await call([...b, 'program_status']).catch(e => { if (known && !isGone(e)) throw e; return null }) // no answer doesn't make it a plain shell
        agent = rexAgent(proc, status)
      }
      if (agent) agentProcs.set(id, { at: t, proc, agent }); else agentProcs.delete(id)
    }
    if (!agent) {
      // A plain shell shows only if the hub opened it; every other one stays hidden.
      if (ours) return rexShellPane(id, session, proc)
      plainShells.set(id, t)
      return null
    }
    plainShells.delete(id)
    const pid = proc?.foreground?.pid, was = states.get(id)
    let state = was?.status
    if (status || full || !was || was.pid !== pid || !QUIET.has(was.status) || t - was.at >= REX_QUIET_MS || t - (typed.get(id) ?? -Infinity) < REX_QUIET_MS) {
      state = rexStatus(status ?? await call([...b, 'program_status']), proc)
      states.set(id, { at: t, pid, status: state })
      // Its status is gone: most likely the agent is too, and the kept process is out of date.
      if (kept && state === 'unknown' && was && was.status !== 'unknown') { agentProcs.delete(id); return blockPane(session, block, seen, asked, t, full) }
    }
    let title = titles.get(id)
    if (!title || t - title.at >= REX_RECHECK_MS || state !== was?.status) {
      title = { at: t, title: await call([...b, 'title']).catch(() => title?.title ?? null) }
      titles.set(id, title)
    }
    const cwd = cwdOf(proc)
    const name = String(title.title?.title ?? '').replace(TITLE_GLYPH, '').trim()
    return {
      id,
      title: name && name !== 'Claude Code' ? name : (session.label || agent),
      agent,
      status: state!,
      cwd,
      project: cwd ? basename(cwd) : null,
      focused: false,
    }
  }

  async function listOnce(full: boolean): Promise<Pane[]> {
    const t = now()
    const sessions = (await call(['api', 'call', 'session.list']))?.sessions
    if (!Array.isArray(sessions)) throw new PaneError('bad_output', 'unexpected session list output')
    const seen = new Set<string>(), asked = { n: 0 }
    let failed = 0, firstError = ''
    const fail = (e: unknown) => { failed++; firstError ||= String((e as Error)?.message ?? e); return null }
    const silent: string[] = [] // blocks that didn't answer
    const readBlocks = async (s: any) => {
      const blocks = (await call(['api', 'call', 'session.list_blocks', JSON.stringify({ session_id: s.session_id })]).catch(e => { asked.n++; return fail(e) }))?.blocks
      if (Array.isArray(blocks)) blocksOf.set(s.session_id, { at: t, blocks }); else blocksOf.delete(s.session_id)
      return blocks
    }
    const per = await Promise.all(sessions.map(async (s: any) => {
      const kept = blocksOf.get(s.session_id)
      let old = !full && !!kept && t - kept.at < REX_RECHECK_MS // the blocks as listed a while ago
      let blocks = old ? kept!.blocks : await readBlocks(s)
      if (!Array.isArray(blocks)) { // its sessions as last seen
        const mine = [...last.keys()].filter(id => parseRexPaneId(id)!.session === s.session_id)
        for (const id of mine) seen.add(id)
        return mine.map(asSeen)
      }
      const read = async (b: any): Promise<Pane | null> => {
        const id = rexPaneId(s.session_id, String(b?.block_id))
        const rests = now() < (stuck.get(id)?.until ?? 0) // not asked this time: that says nothing about it
        try {
          const pane = await blockPane(s, b, seen, asked, t, full)
          if (!pane?.stale && !rests) { stuck.delete(id); if (pane) last.set(id, { at: now(), pane }); else last.delete(id) }
          return pane
        } catch (e) {
          if (old && isGone(e)) { asked.n--; throw e } // closed since: the blocks are listed again
          fail(e)
          if (isGone(e)) { last.delete(id); return null }
          silent.push(id)
          return asSeen(id)
        }
      }
      const got = await Promise.allSettled(blocks.map(read))
      if (got.every(r => r.status === 'fulfilled')) return got.map(r => (r as PromiseFulfilledResult<Pane | null>).value)
      const done = new Map(blocks.map((b: any, i: number) => [b?.block_id, got[i]] as const))
      old = false
      blocks = await readBlocks(s)
      return Promise.all((Array.isArray(blocks) ? blocks : []).map((b: any) => {
        const r = done.get(b?.block_id)
        return r?.status === 'fulfilled' ? r.value : read(b)
      }))
    }))
    for (const id of blocksOf.keys()) if (!sessions.some((s: any) => s.session_id === id)) blocksOf.delete(id)
    for (const m of [titles, agentProcs, plainShells, states, typed, last, stuck]) for (const id of m.keys()) if (!seen.has(id)) m.delete(id)
    // Every question answered with an error: Rex is broken for the hub, not one block gone.
    if (asked.n > 0 && failed === asked.n) throw new PaneError('failed', `every Rex block call failed: ${firstError}`)
    for (const id of silent) {
      const wait = Math.min((stuck.get(id)?.wait ?? REX_WAIT_MS / 2) * 2, REX_STUCK_MAX_MS)
      stuck.set(id, { until: now() + wait, wait })
    }
    return per.flat().filter((p): p is Pane => !!p)
  }

  /** What runs in a block, asked now. The process comes last, so as little as possible comes between it and the typing. */
  async function inside(id: string) {
    const b = ['block', 'call', ...at(target(id))]
    try {
      const status = await call([...b, 'program_status'], true, forUser(id))
      return { status, proc: await call([...b, 'process'], true, forUser(id)) }
    } catch (e) { throw down && isGone(e) ? new PaneError('unreachable', (e as Error).message) : e } // a Rex in trouble can't say what's gone
  }

  /**
   * Right before typing: an agent must still be in front, asked now (the list keeps a process for
   * 30 s). After Claude quit, the text would run as a command in the shell it left behind. One of
   * the hub's own shells has none, and was checked by hub/shells.ts. Gives the block's status.
   */
  async function inFront(id: string): Promise<PaneStatus> {
    const { status, proc } = await inside(id)
    if (o.shells?.().has(id)) return rexStatus(status, proc)
    if (!rexAgent(proc, status)) {
      agentProcs.delete(id)
      throw new PaneError('agent_not_found', 'the agent in this session has ended')
    }
    typed.set(id, now()) // its status is about to change
    return rexStatus(status, proc)
  }

  // A paste event through the server API: the text goes in a JSON argument, never as an option.
  async function paste(id: string, text: string) {
    const t = target(id)
    await call(['api', 'call', 'block.event', JSON.stringify({ session_id: t.session, block_id: t.block, event: { type: 'paste', payload: { text } } })], true, forUser(id))
  }

  return {
    name: 'Rex',
    owns: id => !!parseRexPaneId(id),
    nextTry: () => (down ? down.until : null),
    stuck: id => stuck.has(id),
    async list(opts) {
      const early = !!down && now() < down.until // asked before the wait is over: if this fails too, it goes on as it was
      if (down && early && !(opts?.retry && now() - down.tried >= REX_WAIT_MS)) throw down.error
      try {
        const panes = await listOnce(!!opts?.full)
        down = null
        return panes
      } catch (e) {
        const wait = down ? Math.min(down.wait * 2, REX_WAIT_MAX_MS) : REX_WAIT_MS
        const error = e instanceof PaneError ? e : new PaneError('failed', String((e as Error)?.message ?? e))
        bin(true)
        if (down && early) Object.assign(down, { error, tried: now() })
        else down = { until: now() + wait, wait, error, tried: now(), missed: down?.missed ?? -Infinity }
        throw error
      }
    },
    async check(id) {
      if (!parseRexPaneId(id)) return null
      const got = await inside(id).catch(e => { if (isGone(e)) return null; throw e })
      stuck.delete(id)
      if (down) down.until = now() // it answers: the next list needn't wait
      const agent = got && rexAgent(got.proc, got.status)
      if (!got || !agent) {
        agentProcs.delete(id)
        return got && o.shells?.().has(id) ? rexShellPane(id, {}, got.proc) : null
      }
      agentProcs.set(id, { at: now(), proc: got.proc, agent })
      const cwd = cwdOf(got.proc)
      return { id, title: last.get(id)?.pane.title ?? agent, agent, status: rexStatus(got.status, got.proc), cwd, project: cwd ? basename(cwd) : null, focused: false }
    },
    async screen(id, lines, opts) {
      const ansi = !!opts?.ansi
      // The app asks for an open session's screen every 1.5 s: while Rex is failing, one that failed isn't tried again for 5 s.
      if (down && now() - down.missed < REX_WAIT_MS) throw new PaneError('unreachable', 'Rex isn’t answering')
      const out = await call(['capture', ...at(target(id)), '--format', ansi ? 'vt' : 'text'], false, forUser(id)).catch(e => {
        if (!down) throw e
        down.missed = now()
        throw isGone(e) ? new PaneError('unreachable', e.message) : e // a Rex in trouble can't say what's gone
      })
      return tidyScreen(ansi ? rexVtSpaces(out) : out, lines, ansi)
    },
    async keys(id, keys) {
      await inFront(id)
      await call(['send-key', ...at(target(id)), ...keys.map(keyName)], false, forUser(id))
    },
    // Like herdr's `agent prompt`: refused while a dialog is up, else pasted and sent with Enter.
    async prompt(id, text) {
      const t = target(id)
      if (await inFront(id) === 'blocked') throw new PaneError('agent_blocked', 'a dialog is waiting for an answer')
      await paste(id, text).catch(e => { throw e?.code === 'timeout' ? new PaneError('maybe', 'no answer: it may have been typed') : e })
      // Typed but not sent is the worst of both: Enter gets a second try, then the app is told which half happened.
      const enter = () => call(['send-key', ...at(t), 'enter'], false, forUser(id))
      // Not after a timeout: the first may have arrived, and a second would answer the dialog that came up since.
      await enter().catch(e => { if (e?.code === 'timeout') throw e; return enter() }).catch(e => { throw new PaneError('typed', `typed, but Enter failed: ${e?.message ?? e}`) })
    },
    async text(id, text) { await inFront(id); await paste(id, text) },
    async agentPid(id) {
      const known = agentProcs.get(id)
      const pid = (known && (down || now() - known.at < REX_RECHECK_MS) ? known.proc : await call(['block', 'call', ...at(target(id)), 'process'], true, forUser(id)))?.foreground?.pid
      return Number.isInteger(pid) && pid > 0 ? pid : null
    },
  }
}

/** Shells in Rex (hub/shells.ts): a new one is a Rex session running a login zsh started
 *  directly (no Rex shell around it) through `env -i`, so only the given environment reaches it. */
export function rexShellBackend(o: { bin: string | RexBin; timeoutMs?: number; run?: Runner }): ShellBackend {
  const run = o.run ?? spawnRunner
  const bin = asBin(o.bin)
  const timeout = o.timeoutMs ?? 10000
  async function call(args: string[]): Promise<string> {
    const r = await run([bin(), '--autostart=false', ...args], {}, timeout)  // never let a poll restart Rex (it kills every session in it)
    if (r.code !== 0) throw new PaneError(rexErrorCode(r.stderr), (r.stderr || r.stdout).trim().replace(/^Error:\s*/, '').split('\n')[0].slice(0, 300) || `exit ${r.code}`)
    return r.stdout
  }
  const processOf = async (id: string) => {
    const t = parseRexPaneId(id)
    if (!t) throw new PaneError('agent_not_found', `not a Rex pane: ${id}`)
    return JSON.parse(await call(['block', 'call', '-s', t.session, '-b', t.block, 'process']))
  }
  return {
    name: 'rex',
    owns: id => REX_ID.test(id),
    async open({ label, cwd, env }) {
      const vars = Object.entries(env).map(([k, v]) => `${k}=${v}`)
      const out = JSON.parse(await call(['new', label, '--cwd', cwd, '--json', '--shell', 'none', '--', '/usr/bin/env', '-i', ...vars, '/bin/zsh', '-l']))
      const block = out?.initial_windows?.[0]?.block_ids?.[0]
      if (typeof out?.session_id !== 'string' || typeof block !== 'string') throw new PaneError('bad_output', 'rex new did not name its session')
      const id = rexPaneId(out.session_id, block)
      let pid: unknown = null
      for (let i = 0; i < 20 && !Number.isInteger(pid); i++) {
        pid = (await processOf(id).catch(() => null))?.child?.pid
        if (!Number.isInteger(pid)) await Bun.sleep(100)
      }
      if (!Number.isInteger(pid)) { await call(['kill', out.session_id]).catch(() => {}); throw new PaneError('failed', 'the shell did not start') }
      return { id, pid: pid as number }
    },
    async probe(id) {
      const p = await processOf(id).catch(e => { if (e instanceof PaneError && e.code === 'agent_not_found') return null; throw e })
      return Number.isInteger(p?.child?.pid) ? { pid: p.child.pid, agent: rexAgent(p) != null, busy: Number.isInteger(p.foreground?.pid) && p.foreground.pid !== p.child.pid } : null
    },
    async close(id) {
      const t = parseRexPaneId(id)
      if (t) await call(['kill', t.session])
    },
    async shareable() {
      const sessions = JSON.parse(await call(['api', 'call', 'session.list']))?.sessions ?? []
      const out: Shareable[] = []
      for (const sess of sessions) {
        const blocks = JSON.parse(await call(['api', 'call', 'session.list_blocks', JSON.stringify({ session_id: sess.session_id })]).catch(() => '{}'))?.blocks ?? []
        for (const b of blocks) {
          if (b?.creator_name !== 'com.superlogical.terminal') continue
          const id = rexPaneId(sess.session_id, b.block_id)
          const p = await processOf(id).catch(() => null)
          if (!p || rexAgent(p) || !Number.isInteger(p.child?.pid)) continue
          out.push({ id, cwd: p.foreground?.cwd ?? p.child?.cwd ?? null, title: String(sess.label ?? 'shell'), pid: p.child.pid })
        }
      }
      return out
    },
  }
}

const AGENT_NAMES = /^(claude|codex|gemini|opencode|pi|aider|amp|cursor-agent)$/
/** A herdr pane's process info → its shell pid, and whether an agent runs in front of it. */
export function herdrProbe(info: any): ShellProbe | null {
  const pi = info?.result?.process_info
  if (!Number.isInteger(pi?.shell_pid)) return null
  const fg = Array.isArray(pi.foreground_processes) ? pi.foreground_processes : []
  const agent = fg.some((f: any) => [f?.argv0, f?.name, Array.isArray(f?.argv) ? basename(String(f.argv[0] ?? '')) : ''].some(n => AGENT_NAMES.test(String(n ?? ''))))
  return { pid: pi.shell_pid, agent, busy: fg.some((f: any) => Number.isInteger(f?.pid) && f.pid !== pi.shell_pid) }
}

/** A word typed into a shell, quoted so it stays one word. */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** Shells in herdr: a new one is a tab (no focus) whose shell then execs a login zsh through
 *  `env -i`; the pid stays the same, so it is recorded before. */
export function herdrShellBackend(o: { bin: string; socket?: string; timeoutMs?: number; run?: Runner }): ShellBackend {
  const run = o.run ?? spawnRunner
  const env: Record<string, string> = o.socket ? { HERDR_SOCKET_PATH: o.socket } : {}
  const timeout = o.timeoutMs ?? 10000
  async function call(args: string[]): Promise<any> {
    const r = await run([o.bin, ...args], env, timeout)
    let parsed: any = null
    try { parsed = JSON.parse(r.stdout) } catch {}
    if (parsed?.error) throw new PaneError(/not_found/.test(String(parsed.error.code)) ? 'agent_not_found' : String(parsed.error.code ?? 'error'), String(parsed.error.message ?? 'herdr error'))
    if (r.code !== 0) throw new PaneError('failed', (r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}`)
    return parsed
  }
  const probe = async (id: string) => {
    try { return herdrProbe(await call(['pane', 'process-info', '--pane', id])) } catch (e) {
      if (e instanceof PaneError && e.code === 'agent_not_found') return null
      throw e
    }
  }
  return {
    name: 'herdr',
    owns: id => /^w[\w-]*:p[\w-]+$/.test(id),
    async open({ label, cwd, env: vars }) {
      const out = await call(['tab', 'create', '--cwd', cwd, '--label', label, '--no-focus'])
      const id = out?.result?.root_pane?.pane_id, tab = out?.result?.tab?.tab_id ?? out?.result?.root_pane?.tab_id
      if (typeof id !== 'string') throw new PaneError('bad_output', 'herdr tab create did not name its pane')
      let p: ShellProbe | null = null
      for (let i = 0; i < 20 && !p; i++) { p = await probe(id).catch(() => null); if (!p) await Bun.sleep(100) }
      if (!p) { if (tab) await call(['tab', 'close', tab]).catch(() => {}); throw new PaneError('failed', 'the shell did not start') }
      // exec keeps the pid: the same process becomes a login zsh with only these variables.
      const line = ['exec', '/usr/bin/env', '-i', ...Object.entries(vars).map(([k, v]) => shq(`${k}=${v}`)), '/bin/zsh', '-l'].join(' ')
      await call(['pane', 'run', id, line])
      return { id, pid: p.pid }
    },
    probe,
    async close(id) {
      const tab = (await call(['pane', 'get', id]).catch(() => null))?.result?.pane?.tab_id
      if (tab) await call(['tab', 'close', tab]); else await call(['pane', 'close', id])
    },
    async shareable() {
      const [panes, agents] = await Promise.all([call(['pane', 'list']), call(['agent', 'list']).catch(() => null)])
      const agentIds = new Set((agents?.result?.agents ?? []).map((a: any) => a?.pane_id))
      const out: Shareable[] = []
      for (const p of panes?.result?.panes ?? []) {
        if (typeof p?.pane_id !== 'string' || agentIds.has(p.pane_id)) continue
        const pr = await probe(p.pane_id).catch(() => null)
        if (!pr || pr.agent) continue
        out.push({ id: p.pane_id, cwd: p.foreground_cwd || p.cwd || null, title: String(p.terminal_title_stripped || p.pane_id), pid: pr.pid })
      }
      return out
    },
  }
}

/**
 * The multiplexers as one: the lists are joined, and each pane goes to the provider that listed it.
 * One that fails keeps its panes as last seen (`stale`) for PANE_KEEP_MS, so a slow answer never
 * looks like its sessions ended; the other's aren't touched.
 */
export function combinedProvider(providers: PaneProvider[], now: () => number = Date.now) {
  const sources = providers.map(p => ({ p, name: p.name ?? 'sessions', answered: false, panes: [] as Pane[], since: null as number | null, error: null as string | null }))
  type Source = typeof sources[number]
  const owner = new Map<string, Source>()
  const sourceOf = (id: string) => owner.get(id) ?? sources.find(s => s.p.owns?.(id))
  async function find(id: string) {
    if (!sourceOf(id)) await combined.list()
    const s = sourceOf(id)
    if (!s) throw new PaneError('agent_not_found', `no such pane: ${id}`)
    return s.p
  }
  const combined = {
    async list(opts?: ListOpts) {
      const results = await Promise.allSettled(sources.map(s => s.p.list(opts)))
      results.forEach((r, i) => {
        const s = sources[i]
        if (r.status === 'fulfilled') {
          Object.assign(s, { answered: true, since: null, error: null, panes: r.value.map(p => ({ ...p, from: s.name })) })
          for (const [id, o] of owner) if (o === s) owner.delete(id)
          for (const p of s.panes) owner.set(p.id, s)
        } else {
          s.since ??= now()
          s.error = String(r.reason?.message ?? r.reason)
          s.panes = now() - s.since < PANE_KEEP_MS ? s.panes.map(p => ({ ...p, stale: true })) : []
        }
      })
      // None has ever answered: there is nothing to show, not even an empty list.
      if (sources.every(s => s.error != null && !s.answered)) throw (results[0] as PromiseRejectedResult).reason
      return sources.flatMap(s => s.panes)
    },
    states: (): ProviderState[] => sources.map(s => ({ name: s.name, ok: s.error == null, error: s.error, since: s.since, next_try: s.error == null ? null : s.p.nextTry?.() ?? null })),
    /** The provider that isn't answering, for a pane that isn't on the list: it may still be there. */
    silent(id: string): string | null {
      const s = sourceOf(id)
      return (s ? [s] : sources).find(s => s.error != null || s.p.stuck?.(id))?.name ?? null
    },
    /** One pane, asked of its own multiplexer only. */
    async check(id: string): Promise<Pane | null> {
      const p = await find(id).catch(e => { if (isGone(e)) return null; throw e })
      return p && (p.check ? p.check(id) : (await p.list()).find(x => x.id === id) ?? null)
    },
    async screen(id: string, lines: number, opts?: { ansi?: boolean }) { return (await find(id)).screen(id, lines, opts) },
    async keys(id: string, keys: string[]) { return (await find(id)).keys(id, keys) },
    async prompt(id: string, text: string) { return (await find(id)).prompt(id, text) },
    async text(id: string, text: string) { return (await find(id)).text(id, text) },
    async agentPid(id: string) { const p = await find(id); return p.agentPid ? p.agentPid(id) : null },
  }
  return combined satisfies PaneProvider
}

/**
 * Polls the provider, tells the hub when the list or a multiplexer's state changed (one that stops
 * answering, or is back, is logged once), and when a pane went into
 * `blocked` (at most once per pane per `pushGapMs`: one that comes sooner is told when the
 * gap ends, if it still waits then). The first answer of each multiplexer is a baseline: panes
 * already blocked when the hub starts don't ping. A pane that stopped answering (`stale`) is
 * remembered, also once it's off the list: coming back in the same state is no news.
 */
export function createPaneWatcher(o: {
  provider: PaneProvider & { states?(): ProviderState[] }
  /** True while any SSE client is connected: poll every midMs, else slowMs. */
  watched: () => boolean
  /** True while the user looks at the sessions: poll every fastMs. */
  viewing?: () => boolean
  onChange: (panes: Pane[], updated: number) => void
  onBlocked: (pane: Pane) => void
  fastMs?: number
  midMs?: number
  slowMs?: number
  pushGapMs?: number
  now?: () => number
  log?: (m: string) => void
}) {
  const now = o.now ?? Date.now
  const fastMs = o.fastMs ?? 3000, slowMs = o.slowMs ?? 15000, gap = o.pushGapMs ?? 2 * 60 * 1000
  const midMs = o.midMs ?? Math.min(Math.max(fastMs, 6000), slowMs)
  let panes: Pane[] = []
  let updated = 0
  const known = new Set<string>() // the multiplexers that have answered ('' for a provider that is only one)
  const away = new Map<string, Pane>() // off the list while not answering, as last seen
  let lastErr = ''
  const lastPush = new Map<string, number>()
  const owed = new Set<string>() // blocked again inside the gap: told when it ends, if still blocked
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false

  const failing = new Map<string, number>() // the multiplexers not answering, since when
  let stateSig = ''
  /** Logs a multiplexer that stopped answering or is back; true when what the app shows of them changed. */
  function noteStates(): boolean {
    const states = o.provider?.states?.()
    if (!states) return false
    for (const s of states) {
      const since = failing.get(s.name)
      if (!s.ok && since == null) { failing.set(s.name, s.since ?? now()); o.log?.(`hub: panes: ${s.name} isn't answering: ${s.error}`) }
      if (s.ok && since != null) { failing.delete(s.name); o.log?.(`hub: panes: ${s.name} answers again, after ${Math.round((now() - since) / 1000)} s`) }
    }
    const was = stateSig
    stateSig = JSON.stringify(states.map(s => [s.name, s.ok, s.next_try]))
    return stateSig !== was
  }

  /** Takes a fresh list (from a poll or a request) and works out what changed. */
  function observe(next: Pane[]) {
    const states = o.provider?.states?.()
    for (const p of panes) if (p.stale) away.set(p.id, p)
    const prev = new Map([...away, ...panes.map(p => [p.id, p] as const)])
    for (const p of next) away.delete(p.id)
    while (away.size > 200) away.delete(away.keys().next().value!)
    updated = now()
    next = next.map(p => {
      const old = prev.get(p.id)
      return { ...p, changed: old && old.status === p.status && old.title === p.title ? old.changed : updated }
    })
    const changed = noteStates() || JSON.stringify(next) !== JSON.stringify(panes)
    panes = next
    if (known.size) {
      const blocked = next.filter(p => p.status === 'blocked')
      for (const id of owed) if (!away.has(id) && !blocked.some(p => p.id === id)) owed.delete(id)
      for (const p of blocked) {
        if (p.stale || (states && !known.has(p.from ?? ''))) continue
        if (prev.get(p.id)?.status === 'blocked' && !owed.has(p.id)) continue
        const t = lastPush.get(p.id)
        if (t != null && updated - t < gap) { owed.add(p.id); continue }
        owed.delete(p.id)
        lastPush.set(p.id, updated)
        o.onBlocked(p)
      }
    }
    for (const name of states ? states.filter(s => s.ok).map(s => s.name) : ['']) known.add(name)
    if (changed) o.onChange(panes, updated)
  }

  // Callers at the same time share one list; one that wants a full list doesn't settle for less.
  let inflight: Promise<Pane[]> | null = null, inflightFull = false
  async function refresh(opts?: ListOpts): Promise<Pane[]> {
    while (inflight && opts?.full && !inflightFull) await inflight.catch(() => {})
    if (!inflight) {
      inflightFull = !!opts?.full
      const p = Promise.resolve().then(() => o.provider.list(opts)).then(next => {
        lastErr = ''
        observe(next)
        return panes
      }, e => {
        if (noteStates()) o.onChange(panes, updated)
        throw e
      }).finally(() => { inflight = null }) // cleared before any caller sees the result
      inflight = p
    }
    return inflight
  }

  async function tick(opts?: ListOpts) {
    try { await refresh(opts) } catch (e) {
      if (o.provider.states) return // logged by noteStates
      const m = String((e as Error).message ?? e)
      if (m !== lastErr) o.log?.(`hub: panes: ${m}`) // once per distinct error, not every poll
      lastErr = m
    }
  }

  // One timer at a time: a newer schedule() (from wake) makes an older loop stop after its tick.
  let gen = 0
  function schedule(ms: number, opts?: ListOpts) {
    clearTimeout(timer)
    const g = ++gen
    timer = setTimeout(async () => {
      await tick(opts)
      if (g === gen && !stopped) schedule(o.viewing?.() ? fastMs : o.watched() ? midMs : slowMs)
    }, ms)
  }

  return {
    tick, refresh, observe,
    current: () => ({ panes, updated }),
    /** Poll now (the app just connected), or `ms` from now, so it does not wait out the slow interval. */
    wake(ms = 0, opts: ListOpts = { retry: true }) { if (!stopped) schedule(ms, opts) },
    start() { stopped = false; schedule(0) },
    stop() { stopped = true; clearTimeout(timer) },
  }
}
