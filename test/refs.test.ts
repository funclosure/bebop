// "#" in the message box: which text looks for a topic, what it finds, and what the agent is told.
import { test, expect, afterAll } from 'bun:test'
import { startHub } from './helpers'
import { buildMeta } from '../channel/server'
import { renderTag } from '../channel/watch'
// @ts-ignore: plain JS module of the PWA
import { findTopics, hashAt, nameFor, refsIn, shortTitle, splitRefs } from '../web/refs.js'

test('hash: first in the box it goes to a topic, later it names one; the words go on past a space', () => {
  expect(hashAt('#')).toEqual({ q: '', start: 0, first: true })
  expect(hashAt('#harbor che')).toEqual({ q: 'harbor che', start: 0, first: true })
  expect(hashAt('look at #harbor che')).toEqual({ q: 'harbor che', start: 8, first: false })
  expect(hashAt('line one\n#kite')).toEqual({ q: 'kite', start: 9, first: false })
  expect(hashAt('(#kite')).toMatchObject({ q: 'kite', first: false })
})
test('hash: Chinese needs no space before it, and its keyboard\'s ＃ counts', () => {
  expect(hashAt('看看#海港')).toEqual({ q: '海港', start: 2, first: false })
  expect(hashAt('＃海港 結帳')).toEqual({ q: '海港 結帳', start: 0, first: true })
  expect(hashAt('好，#海')).toMatchObject({ q: '海' })
})
test('hash: a heading, a number, a link and a word with # in it are plain text', () => {
  for (const t of ['# Title', '## Title', '#1', '#12 is broken', 'fix #1', 'see #4769, please', 'https://a.example/page#part', 'C#', 'a#b', '#one\ntwo', 'nothing'])
    expect([t, hashAt(t)]).toEqual([t, null])
  expect(hashAt('#2nd draft')).toMatchObject({ q: '2nd draft' })
})
test('hash: a topic already named isn\'t looked for again', () => {
  const picked = [{ id: 'harbor', title: 'Harbor checkout' }]
  expect(hashAt('see #Harbor checkout a', picked)).toBeNull()
  expect(hashAt('see #Harbor checkout and #ki', picked)).toMatchObject({ q: 'ki' })
})

const topics = [
  { id: 'harbor', name: 'Harbor checkout', project: 'Harbor', at: 5 },
  { id: 'kite', name: 'Kite: quiet hours this year', project: 'Kite', at: 9 },
  { id: 'old', name: 'Harbor launch', project: 'Harbor', archived: true, at: 20 },
  { id: 'zh', name: '海港結帳頁面', project: 'Harbor', at: 1 },
]
const ids = (q: string, n?: number) => findTopics(q, topics, n).map((t: any) => t.id)
test('topics: by title or project, open ones before archived; nothing typed gives the latest open ones', () => {
  expect(ids('')).toEqual(['kite', 'harbor', 'zh'])
  expect(ids('harbor')).toEqual(['harbor', 'zh', 'old'])
  expect(ids('HARBOR ch')).toEqual(['harbor'])
  expect(ids('結帳')).toEqual(['zh'])
  expect(ids('harbor 頁面')).toEqual(['zh'])
  expect(ids('nothing')).toEqual([])
  expect(ids('harbor', 2)).toEqual(['harbor', 'zh'])
})
test('topics: a closed one comes after the open ones, and not for a bare #', () => {
  const list = [...topics, { id: 'done', name: 'Harbor test still live', project: 'Harbor', closed: true, at: 99 }]
  const of = (q: string) => findTopics(q, list).map((t: any) => t.id)
  expect(of('')).not.toContain('done')
  expect(of('harbor').slice(0, 2)).toEqual(['harbor', 'zh'])
  expect(of('harbor').slice(2).sort()).toEqual(['done', 'old'])
})
test('topics: words after the first match the start of a word, so a sentence going on isn\'t a search', () => {
  expect(ids('kite is')).toEqual([])
  expect(ids('kite qui')).toEqual(['kite'])
})

const H = { id: 'harbor', title: 'Harbor' }, HC = { id: 'hc', title: 'Harbor checkout' }, ZH = { id: 'zh', title: '海港' }
test('refs: only the names still in the text, in its order, the longest that fits', () => {
  expect(refsIn('#Harbor checkout then #Harbor.', [H, HC])).toEqual([HC, H])
  expect(refsIn('#Harbors and Harbor', [H])).toEqual([])
  expect(refsIn('看#海港的結帳', [ZH])).toEqual([ZH])
  expect(refsIn('#Harbor #Harbor', [H])).toEqual([H])
  const twin = { id: 'other', title: 'Harbor' }
  expect(refsIn('#Harbor or #Harbor', [H, twin])).toEqual([H, twin])
  expect(splitRefs('a #Harbor b', [H])).toEqual(['a ', H, ' b'])
})

test('names: a long title is cut at a word, without its brackets; Chinese by length; a short one stays', () => {
  expect(shortTitle('Kite alerts')).toBe('Kite alerts')
  expect(shortTitle('Kite alerts (with Faye)')).toBe('Kite alerts')
  expect(shortTitle('海港結帳（第二版）')).toBe('海港結帳')
  expect(shortTitle('Fix load() crash')).toBe('Fix load() crash')
  expect(shortTitle('(draft) Kite map')).toBe('(draft) Kite map')
  expect(shortTitle('Harbor checkout: one page instead of three, with the saved cards first (with Faye)')).toBe('Harbor checkout: one page instead of…')
  expect(shortTitle('Exactly forty letters are in this title!')).toBe('Exactly forty letters are in this title!')
  expect(shortTitle('Kite alerts, the quiet hours of weekend: and more')).toBe('Kite alerts, the quiet hours of weekend…')
  expect(shortTitle('海港結帳頁面改成一頁並且把儲存的卡片放在最前面')).toBe('海港結帳頁面改成一頁並且把儲存的卡片放在…')
  expect(shortTitle('a'.repeat(60))).toBe('a'.repeat(40) + '…')
  expect(shortTitle('👩‍👩‍👧'.repeat(50))).toBe('👩‍👩‍👧'.repeat(40) + '…')
})
test('names: a cut name is one name: the sentence goes on after it', () => {
  const title = shortTitle('Harbor checkout: one page instead of three, with the saved cards first'), r = { id: 'harbor', title }
  expect(refsIn(`make it like #${title} please`, [r])).toEqual([r])
  expect(hashAt(`make it like #${title} please`, [r])).toBeNull()
})
test('names: a second topic with the same short name is written in full; full twins go by their place', () => {
  const a = 'Harbor checkout: one page instead of three, for guests', b = 'Harbor checkout: one page instead of three, for members'
  const first = { id: 'a', title: nameFor('a', a, []) }
  expect(first.title).toBe(shortTitle(b))
  expect(nameFor('a', a, [first])).toBe(first.title) // the same topic again
  const second = { id: 'b', title: nameFor('b', b, [first]) }
  expect(second.title).toBe(b)
  expect(refsIn(`#${second.title} or #${first.title}`, [first, second])).toEqual([second, first])
})

const h = startHub()
afterAll(() => h.hub.stop())
const say = async (body: object) => (await h.user('/api/messages', { method: 'POST', body: JSON.stringify({ kind: 'text', ...body }) })).json() as Promise<any>
test('hub and channel: the message carries the topics it names, and only those', async () => {
  await h.agent('/agent/topics', { method: 'POST', body: JSON.stringify({ topics: [{ id: 'harbor', title: 'Harbor; "checkout"' }, { id: 'kite', title: 'Kite' }] }) })
  const refs = [{ id: 'harbor', title: 'Harbor; "checkout"' }, { id: 'kite', title: 'Kite' }]
  const m = await say({ text: 'Like #Harbor; "checkout" and #Kite', refs: [...refs, { id: 'gone', title: 'Kite' }, { id: 'kite', title: 'Not there' }, { id: 7 }, null] })
  expect(m.body.refs).toEqual(refs)
  expect(m.thread).toBeNull()
  const got = ((await (await h.agent('/agent/history?limit=5')).json()) as any[]).find(x => x.id === m.id)
  const meta = buildMeta({ ...got, files: [] })
  expect(meta.topic_refs).toBe('harbor;kite')
  expect(meta.topic_ref_titles).toBe('Harbor checkout;Kite')
  expect(renderTag({ ...got, files: [] })).toContain('topic_refs="harbor;kite" topic_ref_titles="Harbor checkout;Kite"')
  for (const bad of [undefined, 'kite', {}, []]) {
    const p = await say({ text: 'plain #Kite', refs: bad })
    expect(p.body.refs).toBeUndefined()
    expect(buildMeta({ ...p, files: [] }).topic_refs).toBeUndefined()
  }
})
