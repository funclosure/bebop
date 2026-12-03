// All's topic row (the phone's floating row, the top bar on wide windows) waits for the list to
// settle: short messages of other topics passing under it while it scrolls don't each swap it.
// These run the app's own updatePin against a fake clock and a scripted list.
import { test, expect } from 'bun:test'
import { join } from 'path'

const web = (f: string) => Bun.file(join(import.meta.dir, '..', 'web', f)).text()
const body = (src: string, name: string) => { const i = src.indexOf(name); return src.slice(i, src.indexOf('\n}\n', i)) + '\n}' }

async function harness({ wide = true } = {}) {
  const app = await web('app.js')
  const consts = app.match(/const PIN_REST = \d+, PIN_HOLD = \d+/)![0]
  const pinState = app.match(/const topicPin = \{[^\n]*\}/)![0]
  let now = 0, under: string | null = null
  let timers: ({ at: number, f: () => void } | null)[] = []
  const paints: (string | null)[] = [] // what the row was painted with, in order ('' on wide: the agent)
  const el = { hidden: true, style: {} as Record<string, string>, parentElement: { getBoundingClientRect: () => ({ top: 0 }) } }
  const bar = {}
  const state = { thread: null as string | null, home: null }
  const ctx: Record<string, unknown> = {
    $: (id: string) => id === 'topic-pin' ? el : bar,
    state, wide: { matches: wide },
    topThread: () => under,
    list: { getBoundingClientRect: () => ({ top: 0 }) },
    swapRow: (_host: unknown, key: string) => paints.push(key),
    topicRow: () => [], allRow: () => [], switchThread: () => {}, ICON_CHEVRON_RIGHT: '',
    performance: { now: () => now },
    setTimeout: (f: () => void, ms: number) => { timers.push({ at: now + ms, f }); return timers.length },
    clearTimeout: (i: number) => { if (i) timers[i - 1] = null },
  }
  const make = new Function(...Object.keys(ctx), `${consts}\n${pinState}\n${body(app, 'function updatePin(')}\nreturn { updatePin, topicPin }`)
  const { updatePin, topicPin } = make(...Object.values(ctx))
  // Time passes; timers due by then run, in order.
  const wait = (ms: number) => {
    const end = now + ms
    for (;;) {
      const due = timers.map((t, i) => ({ t, i })).filter(x => x.t && x.t.at <= end).sort((a, b) => a.t!.at - b.t!.at)[0]
      if (!due) break
      now = due.t!.at; timers[due.i] = null; due.t!.f()
    }
    now = end
  }
  // The list scrolls for `ms` with `topic` under the line: a frame every 16 ms.
  const scroll = (topic: string | null, ms: number) => { under = topic; for (let t = 0; t < ms; t += 16) { updatePin(true); wait(16) } }
  return { updatePin, topicPin, paints, scroll, wait, el, state, setUnder: (t: string | null) => { under = t } }
}

test('scrolling through short messages of other topics: one change, when the list comes to rest', async () => {
  const h = await harness()
  h.setUnder('cards'); h.updatePin() // All opened: shown at once
  expect(h.paints).toEqual(['cards'])
  for (const t of ['bento', 'tooltip', null, 'notes', 'bento']) h.scroll(t, 120) // each under the line 120 ms
  expect(h.paints).toEqual(['cards']) // held while it moves
  h.wait(100)
  expect(h.paints).toEqual(['cards']) // not yet at rest
  h.wait(100)
  expect(h.paints).toEqual(['cards', 'bento']) // at rest: the topic under the line
})

test('a long scroll still follows a topic that stays under the line', async () => {
  const h = await harness()
  h.setUnder('cards'); h.updatePin()
  h.scroll('bento', 400)
  expect(h.paints).toEqual(['cards'])
  h.scroll('bento', 250) // 650 ms under the line, still moving
  expect(h.paints).toEqual(['cards', 'bento'])
})

test('back over the shown topic before the list settles: no change at all', async () => {
  const h = await harness()
  h.setUnder('cards'); h.updatePin()
  h.scroll('bento', 100)
  h.scroll('cards', 100)
  h.wait(1000)
  expect(h.paints).toEqual(['cards'])
  expect(h.topicPin.next).toBeUndefined()
})

test('a redraw while another topic waits repaints the shown one in place and keeps waiting', async () => {
  const h = await harness()
  h.setUnder('cards'); h.updatePin()
  h.scroll('bento', 100)
  // renderTopicBar: its topics changed (a next step), mid-scroll.
  h.topicPin.stale = true
  h.updatePin(h.topicPin.next !== undefined)
  expect(h.paints).toEqual(['cards', 'cards'])
  h.wait(400)
  expect(h.paints).toEqual(['cards', 'cards', 'bento'])
})

test('opening All or loading the list shows the topic under the line at once; leaving All hides the phone\'s row at once', async () => {
  const h = await harness({ wide: false })
  h.setUnder('cards'); h.updatePin()
  expect(h.el.hidden).toBe(false)
  h.scroll('bento', 100) // waiting
  h.topicPin.id = undefined // the list loaded again (renderAll)
  h.updatePin()
  expect(h.paints).toEqual(['cards', 'bento'])
  h.state.thread = 'bento' // into a topic
  h.scroll(null, 16)
  expect(h.el.hidden).toBe(true)
})

test('the scroll calls it as moving; a redraw waits only when a topic is waiting', async () => {
  const app = await web('app.js')
  expect(app).toContain('    topicPin.top = top\n    updatePin(true)\n')
  const bar = body(app, 'function renderTopicBar(')
  expect(bar).toContain('topicPin.stale = true')
  expect(bar).toContain('updatePin(topicPin.next !== undefined)')
  expect(bar).not.toContain('topicPin.id = undefined')
  expect(app).toContain('requestAnimationFrame(() => { topicPin.id = undefined; updatePin() }) // after the list has its place')
})

// At the end of All the agent's typing bubble comes and goes under the last message, and the list
// follows it. The line the row reads keeps to the messages as if the bubble weren't there.
async function listHarness(heights: [string | null, number][], { clientHeight = 600 } = {}) {
  const app = await web('app.js')
  const probe = app.match(/const PIN_PROBE = \d+/)![0]
  const TOP = 100 // the list's top on screen
  const contentH = heights.reduce((s, [, hgt]) => s + hgt, 0)
  const typing = { hidden: true, room: 52, getBoundingClientRect: () => ({ bottom: TOP + contentH - list.scrollTop + typing.room }) }
  const list = {
    scrollTop: 0, clientHeight,
    get scrollHeight() { return contentH + (typing.hidden ? 0 : typing.room) },
    getBoundingClientRect: () => ({ top: TOP }),
  }
  let y = 0
  const nodes = heights.map(([, hgt], i) => { const at = y; y += hgt; return { dataset: { id: String(i + 1) }, getBoundingClientRect: () => ({ top: TOP + at - list.scrollTop, bottom: TOP + at + hgt - list.scrollTop }) } })
  const messagesEl = { querySelectorAll: () => nodes, getBoundingClientRect: () => ({ bottom: TOP + contentH - list.scrollTop }) }
  const state = { msgs: new Map(heights.map(([t], i) => [i + 1, { thread: t }])) }
  const make = new Function('$', 'list', 'messagesEl', 'topicPin', 'state', `${probe}\n${body(app, 'function bubbleShift(')}\n${body(app, 'function topThread(')}\nreturn { bubbleShift, topThread }`)
  const f = make(() => typing, list, messagesEl, { nodes: null }, state)
  /** The topic under the plain line, 64 px below the list's top: what the row read before. */
  const plain = () => { const n = nodes.find(n => n.getBoundingClientRect().bottom > TOP + 64); return n ? state.msgs.get(Number(n.dataset.id))!.thread : null }
  const end = () => { list.scrollTop = Math.max(0, list.scrollHeight - list.clientHeight) }
  return { ...f, list, typing, plain, end }
}

test('at the end of All, the typing bubble coming, going and changing length doesn\'t change the topic under the line', async () => {
  // A boundary between two topics just below the line at the end: 400–550 is a Shuttle message.
  const h = await listHarness([['bento', 200], ['shuttle', 200], ['shuttle', 150], ['bento', 170], ['shuttle', 160], ['bento', 180]])
  h.end()
  expect(h.topThread()).toBe('shuttle')
  h.typing.hidden = false // the bubble shows; the list hasn't followed it yet
  expect(h.bubbleShift()).toBe(0)
  expect(h.topThread()).toBe('shuttle')
  h.end() // the list follows it down: 52 px
  expect(h.plain()).toBe('bento') // what the row used to swap to
  expect(h.bubbleShift()).toBe(52)
  expect(h.topThread()).toBe('shuttle')
  h.typing.room = 70; h.end() // its line wraps
  expect(h.topThread()).toBe('shuttle')
  h.typing.hidden = true; h.end() // gone again
  expect(h.topThread()).toBe('shuttle')
})

test('away from the end, or in a list shorter than the screen, the bubble moves nothing and the line is the plain one', async () => {
  const h = await listHarness([['bento', 200], ['shuttle', 200], ['shuttle', 150], ['bento', 170], ['shuttle', 160], ['bento', 180]])
  h.typing.hidden = false
  for (const up of [300, 120, 53]) { // the reader scrolled up from the end
    h.end(); h.list.scrollTop -= up
    expect(h.bubbleShift()).toBe(0)
    expect(h.topThread()).toBe(h.plain())
  }
  h.end(); h.list.scrollTop -= 20 // partly into the bubble's room: only that part counts
  expect(h.bubbleShift()).toBe(32)
  const short = await listHarness([['bento', 120], ['shuttle', 180]])
  short.typing.hidden = false; short.end()
  expect(short.list.scrollTop).toBe(0)
  expect(short.bubbleShift()).toBe(0)
  expect(short.topThread()).toBe(short.plain())
})
