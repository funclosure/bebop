// Search uses its index, and finds exactly what a plain read of every message finds.
import { test, expect, afterAll } from 'bun:test'
import { startHub } from './helpers'
import { searchQuery } from '../hub/server'

const { hub, user, agent } = startHub()
afterAll(() => hub.stop())

const plan = (o: Parameters<typeof searchQuery>[0]) => {
  const { sql, args } = searchQuery(o)
  return (hub.db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map(r => r.detail)
}

test('a word of 3 or more characters is looked up in the index, never by reading every message', () => {
  for (const terms of [['harbor'], ['harbor', 'to'], ['軟體資'], ['100%'], ['a"b']]) {
    const p = plan({ terms, limit: 30 })
    expect(p[0]).toMatch(/^SCAN f VIRTUAL TABLE INDEX \d+:.*M/) // M: MATCH
    expect(p.join()).not.toContain('SCAN m')
    expect(p.join()).not.toContain('TEMP B-TREE') // newest first comes from the index, so it can stop early
  }
  expect(plan({ terms: ['harbor'], thread: 'kite', limit: 30 }).join()).toContain('messages_thread') // one topic: only its rows
})

test('the index changes nothing in what is found: short words, CJK, accents, case, quotes, % and _', async () => {
  const texts = ['Café at the harbor', 'CAFÉ closed', 'cafe\u0301 decomposed', 'cafe plain', 'über Übung ÜBER', '軟體資訊網路 筆記', '資訊', '100% done', '100 percent', 'snake_case', 'snakeXcase',
    'she said "go now" twice', "it's AND or NOT NEAR(x)", 'back\\slash', 'col:value -dash ^caret star*', 'İstanbul ıstanbul', 'STRASSE straße', 'ΣΊΣΥΦΟΣ σίσυφος', '👍🏽🎉🚀 party', 'ab', 'abc ABC aBc']
  for (const [i, text] of texts.entries()) await user('/api/messages', { method: 'POST', body: JSON.stringify({ kind: 'text', text, thread: i % 3 ? null : 'kite' }) })
  const rows = hub.db.query('SELECT rowid AS id, body FROM messages_fts ORDER BY rowid DESC').all() as { id: number; body: string }[]
  const lower = (s: string) => s.replace(/[A-Z]/g, c => c.toLowerCase()) // LIKE's case rule: ASCII only
  const words = new Set(texts.flatMap(t => t.split(' ')).flatMap(w => { const c = [...w]; return [w, w.toUpperCase(), w.toLowerCase(), c.slice(0, 2).join(''), c.slice(0, 3).join(''), c.slice(1).join(''), c.slice(-4).join('')] }).filter(w => w.trim()))
  for (const q of [...words, 'the harbor', 'now "go', 'ab c', '%%%', '___', '"""', 'caf é', 'nothing-like-this']) {
    const got = ((await (await user(`/api/search?limit=100&q=${encodeURIComponent(q)}`)).json()) as { id: number }[]).map(m => m.id)
    expect({ q, ids: got }).toEqual({ q, ids: rows.filter(r => q.trim().split(/\s+/).every(w => lower(r.body).includes(lower(w)))).map(r => r.id) })
  }
})
