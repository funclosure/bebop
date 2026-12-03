// Transcripts: the earlier turns of a Claude Code session, read from its own transcript file.
// A session that draws on the alternate screen only ever shows one screen through its
// multiplexer, so the Sessions view loads what came before from here, a page at a time,
// going back from the end of the file (transcripts reach hundreds of MB).
import { openSync, readSync, closeSync, fstatSync, readFileSync, readdirSync, existsSync } from 'fs'
import { join } from 'path'

export type TranscriptItem = {
  /** user: a prompt; assistant: a reply; tool: one tool call, in one line; peer: another
   *  session's message (`name` is who sent it); note: compaction, a background task;
   *  queue: a message sent while the session worked, waiting its turn (`op`: enqueue, with its
   *  text; dequeue, the oldest taken as the next turn; remove, the one with this text taken
   *  mid-turn or dropped). The app keeps the queue from these; they aren't shown as turns. */
  kind: 'user' | 'assistant' | 'tool' | 'peer' | 'note' | 'queue'
  op?: 'enqueue' | 'dequeue' | 'remove'
  text: string
  ts?: string
  name?: string
  /** A tool call whose result was an error. */
  error?: boolean
  /** The text was cut at TEXT_MAX. */
  cut?: boolean
  /** A tool call's id: its result (an error) can come in a later read than the call. */
  tid?: string
}
/** `end`: where the page stops, after the file's last complete line for the newest page (the live tail reads on from there). */
export type TranscriptPage = { items: TranscriptItem[]; next: number | null; end: number }
/**
 * What was written after a byte offset (the live tail): `end` is where to read on from (after the last
 * complete line), `errors` the tool calls whose results in this read were errors (their calls may be
 * in an earlier read), `more` that the read stopped at its budget. `restart`: the file is shorter than
 * the offset (rewritten): read the newest page again.
 */
export type TranscriptTail = { items: TranscriptItem[]; end: number; errors: string[]; more: boolean; restart?: true }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const TEXT_MAX = 8000
const TOOL_MAX = 160
const LINE_MAX = 4 << 20 // a longer line (an image, a huge tool result) is skipped unread
const CHUNK = 256 << 10

/** Claude Code's folder name for a project: every character but letters and digits is a '-'. */
export const projectSlug = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, '-')

const isAlive = (pid: number) => {
  try { process.kill(pid, 0); return true } catch (e: any) { return e?.code === 'EPERM' }
}
const readJson = (path: string) => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null } }

/**
 * The transcript of the Claude Code process `pid` (from `<claudeDir>/sessions/<pid>.json`,
 * which Claude Code keeps current, so a /clear or /resume moves with it). Without a pid,
 * the one live session started in `cwd`; none or several → null, never a guess.
 */
export function findTranscript(o: { claudeDir: string; pid?: number | null; cwd?: string | null; alive?: (pid: number) => boolean }): { session: string; path: string } | null {
  const alive = o.alive ?? isAlive
  let rec: any = null
  if (o.pid != null && Number.isInteger(o.pid) && o.pid > 0) rec = readJson(join(o.claudeDir, 'sessions', `${o.pid}.json`))
  if (!rec && o.cwd) {
    let names: string[] = []
    try { names = readdirSync(join(o.claudeDir, 'sessions')).filter(n => /^\d+\.json$/.test(n)) } catch {}
    const live = names.map(n => readJson(join(o.claudeDir, 'sessions', n)))
      .filter(r => r && r.cwd === o.cwd && Number.isInteger(r.pid) && alive(r.pid))
    if (live.length === 1) rec = live[0]
  }
  const session = rec?.sessionId
  if (typeof session !== 'string' || !UUID.test(session)) return null
  const file = `${session}.jsonl`
  const projects = join(o.claudeDir, 'projects')
  const cwd = typeof rec.cwd === 'string' ? rec.cwd : o.cwd
  if (cwd) {
    const p = join(projects, projectSlug(cwd), file)
    if (existsSync(p)) return { session, path: p }
  }
  let dirs: string[] = []
  try { dirs = readdirSync(projects) } catch {}
  for (const d of dirs) {
    const p = join(projects, d, file)
    if (existsSync(p)) return { session, path: p }
  }
  return null
}

/** The file's lines from `end` back to the start, newest first, each with the byte offset it starts at. Too long → `line` null. */
export function* linesBackward(fd: number, end: number, chunk = CHUNK, maxLine = LINE_MAX): Generator<{ line: string | null; start: number }> {
  let pos = end
  let parts: Buffer[] = [], len = 0, tooLong = false
  const take = (head: Buffer) => {
    if (tooLong) return null
    const s = Buffer.concat([head, ...parts]).toString('utf8')
    return s
  }
  while (pos > 0) {
    const size = Math.min(chunk, pos)
    pos -= size
    const buf = Buffer.alloc(size)
    readSync(fd, buf, 0, size, pos)
    let curEnd = size
    for (let i = size - 1; i >= 0; i--) {
      if (buf[i] !== 0x0a) continue
      const head = buf.subarray(i + 1, curEnd)
      if (len + head.length > maxLine) tooLong = true
      if (len + head.length > 0) yield { line: take(head), start: pos + i + 1 }
      parts = []; len = 0; tooLong = false
      curEnd = i
    }
    const rest = buf.subarray(0, curEnd)
    if (len + rest.length > maxLine) { tooLong = true; parts = []; len = 0 }
    else if (!tooLong && rest.length) { parts.unshift(Buffer.from(rest)); len += rest.length }
  }
  if (len > 0 || tooLong) yield { line: tooLong ? null : Buffer.concat(parts).toString('utf8'), start: 0 }
}

const cut = (s: string, max: number) => s.length > max ? { text: s.slice(0, max).trimEnd() + '…', cut: true } : { text: s }
const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g
const tidy = (s: string) => s.replace(REMINDER, '').trim()

function userText(s: string, meta: boolean, ts?: string): TranscriptItem[] {
  // As a turn it has the lead-in; in the queue (sent while the session worked) it doesn't.
  const peer = /^(?:Another Claude session sent a message:\s*)?<cross-session-message\b([^>]*)>([\s\S]*?)<\/cross-session-message>/.exec(s)
  if (peer) {
    const name = /from-name="([^"]*)"/.exec(peer[1])?.[1] || 'another session'
    return [{ kind: 'peer', name, ts, ...cut(peer[2].trim(), TEXT_MAX) }]
  }
  if (meta) return [] // image notes, skill bodies, reminders: not something anyone typed
  // Esc while it worked (or on a dialog): Claude Code writes this as a prompt; it's a note.
  if (/^\s*\[Request interrupted by user(?: for tool use)?\]\s*$/.test(s)) return [{ kind: 'note', ts, text: 'Interrupted' }]
  if (/^\s*<local-command-(stdout|stderr|caveat)>/.test(s)) return []
  const task = /^\s*<task-notification>([\s\S]*?)<\/task-notification>/.exec(s)
  if (task) {
    const summary = /<summary>([\s\S]*?)<\/summary>/.exec(task[1])?.[1]?.trim()
    return [{ kind: 'note', ts, ...cut(summary ? `Background task: ${summary}` : 'Background task update', TOOL_MAX * 2) }]
  }
  const cmd = /<command-name>([^<]*)<\/command-name>/.exec(s)
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(s)?.[1]?.trim() ?? ''
    return [{ kind: 'user', ts, ...cut(`${cmd[1].trim()} ${args}`.trim(), TEXT_MAX) }]
  }
  const channel = /<channel\b[^>]*>([\s\S]*?)<\/channel>/.exec(s)
  const text = tidy(channel ? channel[1] : s)
  return text ? [{ kind: 'user', ts, ...cut(text, TEXT_MAX) }] : []
}

const SUMMARY_KEYS = ['description', 'command', 'file_path', 'notebook_path', 'path', 'pattern', 'url', 'query', 'skill', 'subject', 'prompt', 'to', 'message', 'text']
/** One line for a tool call: its name and the input that says most (a description, a command, a path). */
export function toolLine(name: string, input: any): string {
  const m = /^mcp__(.+?)__(.+)$/.exec(name)
  const label = m ? `${m[2]} (${m[1].replace(/^claude_ai_/, '').replace(/_/g, ' ')})` : name
  let what = ''
  for (const k of SUMMARY_KEYS) {
    const v = input?.[k]
    if (typeof v === 'string' && v.trim()) { what = v.trim().split('\n')[0].replace(/\s+/g, ' '); break }
  }
  return cut(what ? `${label}: ${what}` : label, TOOL_MAX).text
}

/** A prompt's content (a string, or blocks: text, pictures, tool results) → what the view shows of it. */
function promptItems(c: any, meta: boolean, ts: string | undefined, errors: Set<string>): TranscriptItem[] {
  if (typeof c === 'string') return userText(c, meta, ts)
  if (!Array.isArray(c)) return []
  const texts: string[] = []
  let images = 0
  for (const b of c) {
    if (b?.type === 'tool_result') { if (b.is_error && typeof b.tool_use_id === 'string') errors.add(b.tool_use_id) }
    else if (b?.type === 'text' && typeof b.text === 'string') texts.push(b.text)
    else if (b?.type === 'image') images++
  }
  if (meta || (!texts.length && !images)) return []
  const joined = texts.join('\n\n')
  if (texts.length && !images) return userText(joined, false, ts)
  const text = [tidy(joined), images ? (images === 1 ? '[image]' : `[${images} images]`) : ''].filter(Boolean).join('\n\n')
  return [{ kind: 'user', ts, ...cut(text, TEXT_MAX) }]
}

/** One transcript line → what the Sessions view shows of it (often nothing). */
export function itemsOf(rec: any, errors: Set<string>): TranscriptItem[] {
  if (!rec || typeof rec !== 'object' || rec.isSidechain) return []
  const ts = typeof rec.timestamp === 'string' ? rec.timestamp : undefined
  if (rec.type === 'system') return rec.subtype === 'compact_boundary' ? [{ kind: 'note', text: 'Conversation compacted', ts }] : []
  const c = rec.message?.content
  if (rec.type === 'user') {
    if (rec.isCompactSummary || rec.isVisibleInTranscriptOnly) return []
    return promptItems(c, !!rec.isMeta, ts, errors)
  }
  // Sent while it worked: Claude Code queues it (enqueue, with its text), then takes the oldest as
  // the next turn (dequeue; that turn is an ordinary prompt) or takes it in mid-turn (remove; it
  // comes as a queued_command attachment below).
  if (rec.type === 'queue-operation') {
    const op = rec.operation
    if (op === 'dequeue') return [{ kind: 'queue', op, text: '', ts }]
    if (op !== 'enqueue' && op !== 'remove') return []
    const it = promptItems(rec.content, false, ts, new Set())[0]
    return it && (it.kind === 'user' || it.kind === 'peer') ? [{ kind: 'queue', op, text: it.text, ...(it.name ? { name: it.name } : {}), ts }] : []
  }
  if (rec.type === 'attachment' && rec.attachment?.type === 'queued_command') return promptItems(rec.attachment.prompt, false, ts, errors)
  if (rec.type === 'assistant' && Array.isArray(c)) {
    const out: TranscriptItem[] = []
    for (const b of c) {
      if (b?.type === 'text' && typeof b.text === 'string') {
        const t = b.text.trim()
        if (t && t !== '(no content)') out.push({ kind: 'assistant', ts, ...cut(t, TEXT_MAX) })
      } else if (b?.type === 'tool_use' && typeof b.name === 'string') {
        out.push({ kind: 'tool', ts, text: toolLine(b.name, b.input), ...(typeof b.id === 'string' ? { tid: b.id } : {}), ...(errors.has(b.id) ? { error: true } : {}) })
      }
    }
    return out
  }
  return []
}

/**
 * The page of the transcript that ends at byte `before` (default: the end of the file),
 * oldest first: at least `limit` prompts and replies (back to the prompt that starts the
 * turn), with the tool calls and notes between them. `next` is the offset to pass as `before` for the page before it; null at the start.
 * At most `budget` bytes are read per page, so a page can come back short (but `next` moves).
 */
export function readTranscript(path: string, o: { before?: number | null; limit?: number; budget?: number } = {}): TranscriptPage {
  const limit = Math.min(Math.max(o.limit ?? 20, 1), 100)
  const budget = o.budget ?? (32 << 20)
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    // The newest page stops after the last complete line: one still being written is read later, whole.
    const end = o.before == null ? completeEnd(fd, size) : Math.min(Math.max(0, Math.floor(o.before)), size)
    const errors = new Set<string>()
    const pages: TranscriptItem[][] = []
    let count = 0, next: number | null = end, turn = false
    for (const { line, start } of linesBackward(fd, end)) {
      next = start
      turn = false
      if (line) {
        let rec: any = null
        try { rec = JSON.parse(line) } catch {} // a line still being written, or not JSON
        const items = itemsOf(rec, errors)
        if (items.length) {
          pages.push(items)
          count += items.filter(i => i.kind !== 'tool' && i.kind !== 'note' && i.kind !== 'queue').length
          turn = items[0].kind === 'user' || items[0].kind === 'peer'
        }
      }
      // A page starts at a prompt, so a turn isn't split (unless one runs on very long).
      if ((count >= limit && turn) || count >= limit * 3 || end - start >= budget) break
    }
    if (next === 0) next = null
    return { items: pages.reverse().flat(), next, end }
  } finally { closeSync(fd) }
}

/** The offset after the file's last newline (0 if it has none): where its complete lines end. */
export function completeEnd(fd: number, size: number, chunk = CHUNK): number {
  let pos = size
  while (pos > 0) {
    const len = Math.min(chunk, pos)
    pos -= len
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, pos)
    const i = buf.lastIndexOf(0x0a)
    if (i >= 0) return pos + i + 1
  }
  return 0
}

/** The offset of the first newline at or after `from`, or -1 (a line still being written). */
function nextNewline(fd: number, from: number, size: number, chunk = CHUNK): number {
  for (let pos = from; pos < size; pos += chunk) {
    const len = Math.min(chunk, size - pos)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, pos)
    const i = buf.indexOf(0x0a)
    if (i >= 0) return pos + i
  }
  return -1
}

/**
 * The live tail: the items in the complete lines written after byte `after`, oldest first,
 * reading at most `budget` bytes (a longer stretch comes back with `more`). A line longer
 * than the budget is skipped unread; a line still being written waits for the next read.
 */
export function readTranscriptAfter(path: string, after: number, o: { budget?: number; maxLine?: number } = {}): TranscriptTail {
  const budget = Math.max(o.budget ?? (4 << 20), 1), maxLine = o.maxLine ?? LINE_MAX
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    const from = Math.max(0, Math.floor(after))
    if (from > size) return { items: [], end: completeEnd(fd, size), errors: [], more: false, restart: true }
    const len = Math.min(budget, size - from)
    if (len <= 0) return { items: [], end: from, errors: [], more: false }
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, from)
    const last = buf.lastIndexOf(0x0a)
    if (last < 0) {
      if (from + len >= size) return { items: [], end: from, errors: [], more: false } // still being written
      const nl = nextNewline(fd, from + len, size) // one line longer than the budget: skip it
      return nl < 0 ? { items: [], end: from, errors: [], more: false } : { items: [], end: nl + 1, errors: [], more: nl + 1 < size }
    }
    const errors = new Set<string>()
    const items: TranscriptItem[] = []
    for (let start = 0; start <= last;) {
      const nl = buf.indexOf(0x0a, start)
      if (nl - start <= maxLine) {
        let rec: any = null
        try { rec = JSON.parse(buf.toString('utf8', start, nl)) } catch {}
        items.push(...itemsOf(rec, errors))
      }
      start = nl + 1
    }
    // A call and its failed result in the same read: the call says so itself.
    for (const it of items) if (it.tid && errors.has(it.tid)) it.error = true
    return { items, end: from + last + 1, errors: [...errors], more: from + len < size }
  } finally { closeSync(fd) }
}
