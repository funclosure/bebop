// Made-up Claude Code sessions, answered on the wire so the hub needs no terminal.
import type { Wire } from './wire'

type Status = 'idle' | 'working' | 'blocked' | 'done'
type Item = { kind: string; text: string; ts: string }
type Pane = { id: string; title: string; agent: string; status: Status; project: string; cwd: string; focused: boolean; changed: number; items: Item[]; session: string }
const RULE = '─'.repeat(60)

export class FakeSessions {
  /** What the app sent to a session: { pane: title, what: 'keys' | 'prompt' | 'text', body }. */
  sent: { pane: string; what: string; body: any }[] = []
  panes: Pane[]
  /** Multiplexers that aren't answering. */
  silent: string[] = []
  constructor(private wire: Wire) {
    const make = (n: number, title: string, status: Status): Pane => ({
      id: `rex:made-up-${n}:made-up-${n}`, title, agent: 'claude', status, project: 'kite', cwd: '/home/ada/kite', focused: false, changed: Date.now() - n * 60_000, session: `made-up-${n}`,
      items: [{ kind: 'user', text: `Have a look at ${title.toLowerCase()}.`, ts: new Date().toISOString() }, { kind: 'assistant', text: `I read the code for ${title.toLowerCase()}.`, ts: new Date().toISOString() }],
    })
    this.panes = [make(1, 'Map tiles', 'idle'), make(2, 'Search plan', 'idle'), make(3, 'Quiet hours', 'working')]
    const json = (body: unknown, status = 200) => ({ status, body: JSON.stringify(body) })
    wire.rewrite({ method: 'GET', path: '/api/config' }, text => JSON.stringify({ ...JSON.parse(text), panes: true }))
    wire.answer({ path: /^\/api\/panes(\/|$)/ }, (_req, url, body) => {
      if (url.pathname === '/api/panes') return json(this.list())
      const [, id, what] = /^\/api\/panes\/([^/]+)\/(\w+)$/.exec(url.pathname) ?? []
      const p = this.panes.find(x => x.id === decodeURIComponent(id ?? ''))
      if (!p) return json({ error: 'pane not found' }, 404)
      if (what === 'screen') return json({ id: p.id, text: this.screen(p), ansi: this.screen(p), status: p.status, updated: new Date().toISOString() })
      if (what === 'history') return json(url.searchParams.has('after')
        ? { id: p.id, session: p.session, items: p.items.slice(Number(url.searchParams.get('after'))), end: p.items.length, errors: [], more: false }
        : { id: p.id, session: p.session, items: p.items, next: null, end: p.items.length })
      const b = JSON.parse(body || '{}')
      this.sent.push({ pane: p.title, what, body: b })
      if (what === 'keys' && b.keys?.includes('esc')) this.set(p.title, 'idle')
      return json({ ok: true })
    })
  }
  private list() { return { panes: this.panes.map(({ items, session, ...p }) => p), updated: new Date().toISOString(), providers: [{ name: 'Rex', ok: !this.silent.includes('Rex'), since: null, next_try: null }] } }
  private screen(p: Pane) {
    return [...p.items.map(i => `${i.kind === 'user' ? '❯' : '⏺'} ${i.text}`), '', ...(p.status === 'working' ? ['✽ Burrowing… (12s · ↓ 1.1k tokens)', ''] : []), RULE, '❯\u00a0', RULE, '  ⏵⏵ auto mode on (shift+tab to cycle)'].join('\n')
  }
  setSilent(names: string[]) { this.silent = names; this.wire.push('panes', this.list()) }
  set(title: string, status: Status) { this.panes.find(p => p.title === title)!.status = status; this.wire.push('panes', this.list()) }
}
