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
    topThread: () => under, namesOn: () => false,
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
  const probe = app.match(/const PIN_PROBE = \d+/)![0] + '\n' + app.match(/const PIN_GROW = \d+/)![0]
  const view = { top: 100 } // the list's top on screen (a banner over it moves it down)
  const hs: number[] = [] // each message's height
  const at = (i: number) => hs.slice(0, i).reduce((a, b) => a + b, 0)
  let contentH = 0
  const typing = { hidden: true, room: 52, getBoundingClientRect: () => ({ bottom: view.top + contentH - list.scrollTop + typing.room }) }
  const list = {
    scrollTop: 0, clientHeight, clientWidth: 390,
    get scrollHeight() { return contentH + (typing.hidden ? 0 : typing.room) },
    getBoundingClientRect: () => ({ top: view.top }),
  }
  const nodes: { id: string, dataset: { id: string }, getBoundingClientRect: () => { top: number, bottom: number } }[] = []
  const state = { msgs: new Map<number, { thread: string | null }>() }
  const topicPin = { nodes: null as unknown, hold: null }
  /** A message comes in at the end (the app's MutationObserver lets go of the nodes it read). */
  const add = (thread: string | null, hgt: number) => {
    const i = nodes.length, id = i + 1
    hs.push(hgt); contentH += hgt
    nodes.push({ id: `m${id}`, dataset: { id: String(id) }, getBoundingClientRect: () => ({ top: view.top + at(i) - list.scrollTop, bottom: view.top + at(i + 1) - list.scrollTop }) })
    state.msgs.set(id, { thread })
    topicPin.nodes = null
  }
  for (const [t, hgt] of heights) add(t, hgt)
  const messagesEl = { querySelectorAll: () => nodes, getBoundingClientRect: () => ({ bottom: view.top + contentH - list.scrollTop }), get offsetHeight() { return contentH } }
  /** Message `n` (from 1) gets taller in place: a picture in it loaded. */
  const grow = (n: number, px: number) => { hs[n - 1] += px; contentH += px }
  const screen = { visualViewport: { height: 844 } } // the window: the keyboard makes it shorter
  const make = new Function('$', 'list', 'messagesEl', 'topicPin', 'state', 'window', 'innerHeight',
    `const anchor = { atEnd: false }\n${probe}\n${body(app, 'function bubbleShift(')}\n${body(app, 'function topThread(')}\nreturn { bubbleShift, topThread, pin: v => { anchor.atEnd = v } }`)
  const f = make(() => typing, list, messagesEl, topicPin, state, screen, 844)
  /** The topic under the plain line, 64 px below the list's top: what the row read before. */
  const plain = () => { const n = nodes.find(n => n.getBoundingClientRect().bottom > view.top + 64); return n ? state.msgs.get(Number(n.dataset.id))!.thread : null }
  const end = () => { list.scrollTop = Math.max(0, list.scrollHeight - list.clientHeight) }
  /** Something takes `px` of the list's room: from its top (a banner) or its bottom (the composer). */
  const squeeze = (px: number, from: 'top' | 'bottom') => { if (from === 'top') view.top += px; list.clientHeight -= px }
  /** The keyboard opens (or, with a negative px, closes): the window and the list get shorter. */
  const keyboard = (px: number) => { screen.visualViewport.height -= px; squeeze(px, 'bottom') }
  return { ...f, topicPin, list, typing, plain, end, add, squeeze, keyboard, grow }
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

// The list following its end also moves when something takes room from it: a banner over it (the
// agent asking, not connected, the hub out of reach) or the composer growing (a reply strip).
test('at the end of All, a banner over the list or the composer growing doesn\'t change the topic; a message coming in reads it again', async () => {
  const h = await listHarness([['bento', 200], ['shuttle', 200], ['shuttle', 150], ['bento', 170], ['shuttle', 160], ['bento', 180]])
  h.pin(true); h.end()
  expect(h.topThread()).toBe('shuttle') // read at the very end: 400–550 is a Shuttle message
  for (const [px, from] of [[55, 'top'], [36, 'top'], [45, 'top'], [36, 'bottom']] as const) {
    h.squeeze(px, from)
    expect(h.topThread()).toBe('shuttle') // before the list has followed its end
    h.end() // it follows
    expect(h.plain()).toBe('bento') // what the row used to swap to
    expect(h.topThread()).toBe('shuttle')
    h.squeeze(-px, from); h.end() // gone again
    expect(h.topThread()).toBe('shuttle')
  }
  // Both banners and the typing bubble at once (an agent that works a long while): 143 px.
  h.squeeze(36, 'top'); h.squeeze(55, 'top'); h.typing.hidden = false; h.end()
  expect(h.plain()).toBe('bento')
  expect(h.topThread()).toBe('shuttle')
  h.squeeze(-55, 'top'); h.end()
  expect(h.topThread()).toBe('shuttle')
  h.squeeze(-36, 'top'); h.typing.hidden = true; h.end()
  expect(h.topThread()).toBe('shuttle')
  // The keyboard makes the window shorter: the topic is read again, when it opens and when it closes.
  h.keyboard(150); h.end()
  expect(h.topThread()).toBe('bento')
  h.keyboard(-150); h.end()
  expect(h.topThread()).toBe('shuttle')
  // So does a narrower list (the sidebar opened, a split window).
  h.squeeze(36, 'top'); h.end(); h.list.clientWidth = 360
  expect(h.topThread()).toBe('bento')
  h.squeeze(-36, 'top'); h.end()
  expect(h.topThread()).toBe('bento') // read with the banner up: only the banner went
  h.list.clientWidth = 390
  expect(h.topThread()).toBe('shuttle')
  // A working card is drawn again with each step, a little taller or shorter: the row stays.
  h.grow(6, 60); h.topicPin.nodes = null; h.end()
  expect(h.topThread()).toBe('shuttle')
  h.grow(6, -60); h.end()
  expect(h.topThread()).toBe('shuttle')
  // A picture loads in the last message: the messages themselves moved, so the topic is read again.
  h.grow(6, 120); h.end()
  expect(h.plain()).toBe('bento')
  expect(h.topThread()).toBe('bento')
  h.grow(6, -120); h.end() // (back as it was, for what follows)
  expect(h.topThread()).toBe('shuttle')
  // A message comes in: the list follows it and the topic under the line is read again.
  h.add('bento', 100); h.end()
  expect(h.plain()).toBe('bento')
  expect(h.topThread()).toBe('bento')
  h.squeeze(36, 'bottom'); h.end()
  expect(h.topThread()).toBe('bento')
})

test('away from the end the topic is read at the line as before; coming back to the end by hand reads it there', async () => {
  // 200–480 is a Notes message: the line passes from it into the Shuttle one in the last 80 px.
  const h = await listHarness([['bento', 200], ['notes', 280], ['shuttle', 70], ['bento', 170], ['shuttle', 160], ['bento', 180]])
  h.pin(true); h.end()
  expect(h.topThread()).toBe('shuttle')
  h.pin(false); h.list.scrollTop -= 400 // the reader scrolls up: no longer following the end
  expect(h.topThread()).toBe('bento')
  expect(h.topThread()).toBe(h.plain())
  h.squeeze(55, 'top') // a banner away from the end: the list keeps its place, the line moves with it
  expect(h.topThread()).toBe('bento')
  h.squeeze(-55, 'top')
  h.pin(true); h.end(); h.list.scrollTop -= 60 // nearly back: following the end again, not at it yet
  expect(h.topThread()).toBe('notes')
  h.end()
  expect(h.topThread()).toBe('shuttle') // read at the end, not kept from 60 px before it
  h.squeeze(45, 'top'); h.end()
  expect(h.topThread()).toBe('shuttle')
})
