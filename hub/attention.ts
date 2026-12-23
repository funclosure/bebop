// What needs the user: open question and approval cards, and sessions waiting on a prompt. One list,
// made here, so the app's counts, its queue, the badge and the notifications can't disagree. Nothing
// else counts: a topic in the "you" lane may be the user's move, but there's no question to answer.
import type { Database } from 'bun:sqlite'
import type { MessageRow } from './db'
import type { Pane } from './panes'

/** Needs messages_cards (db.ts), whose condition is the same `kind IN (…)`. */
const OPEN_CARDS = `SELECT m.* FROM messages m LEFT JOIN thread_meta t ON t.id = m.thread
  WHERE m.kind IN ('question','approval') AND m.sender = 'agent'
    AND json_extract(m.body_json, '$.answered') IS NULL AND json_extract(m.body_json, '$.resolved') IS NULL
    AND COALESCE(t.state, '') != 'archived'
  ORDER BY m.id`

export type NeedsItem<M> =
  | { key: string; type: 'card'; since: number; message: M }
  | { key: string; type: 'session'; since: number; pane: string; title: string; project: string | null; agent: string | null }

export function needsList<M>(db: Database, panes: Pane[], present: (rows: MessageRow[]) => M[]): NeedsItem<M>[] {
  const rows = db.query(OPEN_CARDS).all() as MessageRow[]
  const shown = present(rows)
  const items: NeedsItem<M>[] = rows.map((r, i) => ({ key: `card:${r.id}`, type: 'card', since: r.ts, message: shown[i] }))
  for (const p of panes) if (p.status === 'blocked') items.push({ key: `pane:${p.id}`, type: 'session', since: p.changed ?? 0, pane: p.id, title: p.title, project: p.project, agent: p.agent })
  // Oldest first. A session whose start isn't known (since 0) goes last: it's just been seen.
  return items.sort((a, b) => (a.since || Infinity) - (b.since || Infinity))
}

/** Calls `send` with the list soon after something changed, once for a burst, and only when it differs. */
export function createNeedsWatch<T>(o: { list: () => T[]; send: (items: T[]) => void; log: (s: string) => void; delayMs?: number }) {
  let timer: ReturnType<typeof setTimeout> | null = null, last = ''
  return {
    touch() {
      timer ??= setTimeout(() => {
        timer = null
        try {
          const items = o.list(), sig = JSON.stringify(items)
          if (sig === last) return
          last = sig
          o.send(items)
        } catch (e) { o.log(`hub: needs: ${(e as Error).message ?? e}`) }
      }, o.delayMs ?? 40)
    },
    stop() { if (timer) clearTimeout(timer); timer = null },
  }
}
