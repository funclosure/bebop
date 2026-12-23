import { test, expect } from 'bun:test'
import { join } from 'path'
// @ts-ignore: plain JS module of the PWA
import { createAnchor } from '../web/anchor.js'

/** A list 500 px high over messages of the given heights, laid out from the scroll position as a browser does. */
function fake(heights: number[], canFollow = () => true) {
  const on: Record<string, ((e?: any) => void)[]> = {}
  let top = 0, room = 500, resized = () => {}
  const els = heights.map((h, i) => ({ h, dataset: { id: String(i + 1) }, isConnected: true, get offsetHeight() { return this.h }, getBoundingClientRect() { const y = els.slice(0, els.indexOf(this)).reduce((s, e) => s + e.h, 0) - top; return { top: y, bottom: y + this.h } } })) as any[]
  const all = () => els.reduce((s, e) => s + e.h, 0), clamp = (v: number) => Math.max(0, Math.min(v, all() - room))
  const list = { get scrollTop() { return top }, set scrollTop(v) { top = clamp(v) }, get scrollHeight() { return Math.max(all(), room) }, get clientHeight() { return room }, getBoundingClientRect: () => ({ top: 0 }), addEventListener: (e: string, f: any) => { (on[e] ??= []).push(f) } }
  const content = { children: els, querySelector: (q: string) => els.find(e => q.includes(`"${e.dataset.id}"`)) ?? null }
  const a = createAnchor(list, content, { canFollow, now: () => 0, Observer: class { constructor(f: any) { resized = f } observe() {} } as any })
  const fire = (e: string) => on[e]?.forEach(f => f())
  return { a, els, list, fire, at: () => top, end: () => all() - room,
    drag: (to: number) => { top = clamp(to); fire('scroll') }, // any way a person moves it
    layout: (f: () => void) => { f(); top = clamp(top); fire('scroll'); resized(); fire('scroll') }, // the browser's own clamp, then ours
    room: (n: number) => { room = n } }
}
;(globalThis as any).CSS ??= { escape: (x: string) => x }

test('anchor: at the end it follows whatever grows, shrinks or takes room', () => {
  const f = fake(Array(20).fill(100))
  f.a.toEnd()
  f.layout(() => { f.els[19].h = 900 }); expect(f.at()).toBe(f.end())
  f.layout(() => f.room(300)); expect(f.at()).toBe(f.end()) // the keyboard
  f.layout(() => { f.els[19].h = 40 }); expect(f.at()).toBe(f.end())
  f.layout(() => f.room(500)); expect(f.at()).toBe(f.end())
  expect(f.a.atEnd).toBe(true)
  expect(f.a.place).toBeNull()
})

test('anchor: a message being read stays where it is when something above it changes or it is drawn again', () => {
  const f = fake(Array(30).fill(100))
  f.a.toEnd(); f.drag(1030) // message 11, cut by 30
  expect(f.a.place).toEqual({ id: 11, y: -30 })
  f.layout(() => { f.els[2].h = 350 }); expect(f.at()).toBe(1280)
  const old = f.els[10]; old.isConnected = false
  f.els[10] = { ...old, isConnected: true, dataset: old.dataset, h: 100, getBoundingClientRect: old.getBoundingClientRect }
  f.layout(() => { f.els[3].h = 200 }); expect(f.at()).toBe(1380)
  expect(f.a.place).toEqual({ id: 11, y: -30 })
})

test('anchor: a small scroll up lets go of the end at once; coming near the end takes it again', () => {
  const f = fake(Array(20).fill(100))
  f.a.toEnd(); f.drag(f.end() - 30); expect(f.a.atEnd).toBe(false)
  const was = f.at(); f.layout(() => { f.els[19].h = 600 }); expect(f.at()).toBe(was)
  f.drag(f.end() - 10); expect(f.a.atEnd).toBe(true)
  f.layout(() => { f.els[19].h = 900 }); expect(f.at()).toBe(f.end())
})

test('anchor: in a window in the middle of the history the end is not followed', () => {
  let latest = false
  const f = fake(Array(20).fill(100), () => latest)
  f.a.to(f.els[4], 12); expect(f.at()).toBe(388)
  f.drag(f.end()); expect(f.a.atEnd).toBe(false)
  latest = true; f.a.toEnd(); expect(f.a.atEnd).toBe(true)
  f.a.center(f.els[9]); expect(f.at()).toBe(700)
})

test('anchor: nothing else in the app moves the message list', async () => {
  const app = await Bun.file(join(import.meta.dir, '..', 'web', 'app.js')).text()
  expect(app).not.toMatch(/(?<![\w.])list\.scrollTop\s*[+-]?=(?!=)/)
  expect(app).not.toContain("scrollIntoView({ block: 'center'")
})

test('anchor: a move in the same moment as a redraw is still the reader’s', () => {
  const f = fake(Array(30).fill(100))
  f.a.toEnd()
  f.els[29].h = 180; f.drag(1500) // keys, the status bar, VoiceOver: no touch tells of it
  expect(f.a.atEnd).toBe(false)
  f.layout(() => { f.els[29].h = 60 }); expect(f.at()).toBe(1500)
})
