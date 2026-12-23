// Where the reader is in the message list, and the only code that moves it. One record: following
// the end, or at message X with its top `y` px below the list's. A person's scroll or an explicit
// jump changes the record. Layout never does: a picture taking its shape, a card redrawn, a banner,
// the keyboard or the composer growing all end with the list put back where the record says.
// (WebKit has no scroll anchoring, and it's off in every engine: .list.)

const NEAR = 80 // px from the end that still count as being at it

/** `canFollow`: false while a window in the middle of the history is loaded: its end isn't the conversation's. */
export function createAnchor(list, content, { canFollow = () => true, now = () => performance.now(), Observer = globalThis.ResizeObserver } = {}) {
  let at = { end: true }, wrote = -1, lastTop = 0, lastHeight = 0, lastRoom = 0
  let touching = false, userUntil = 0, glide = 0
  const gap = () => list.scrollHeight - list.scrollTop - list.clientHeight
  const edge = () => list.getBoundingClientRect().top
  const note = () => { lastTop = list.scrollTop; lastHeight = list.scrollHeight; lastRoom = list.clientHeight }
  const move = top => { list.scrollTop = top; wrote = list.scrollTop; note() }

  function read() { // the first message showing at the top
    const kids = content.children, t = edge()
    let lo = 0, hi = kids.length - 1, hit = kids.length
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      let m = mid
      while (m <= hi && !kids[m].dataset?.id) m++ // a topic's name sticks to the top: where it is says nothing about its place in the list
      if (m > hi) { hi = mid - 1; continue }
      if (kids[m].getBoundingClientRect().bottom > t) { hit = m; hi = mid - 1 } else lo = m + 1
    }
    while (hit < kids.length && !kids[hit].dataset?.id) hit++ // a day line comes and goes: hold on to a message
    const n = kids[hit]
    return n ? { node: n, id: n.dataset.id, y: n.getBoundingClientRect().top - t } : { node: null, id: null, y: 0 }
  }
  // A glide to a message is on its way: layout leaves it alone. When it rests (or never starts), the
  // message is put where it was going, since the list may have grown meanwhile.
  const gliding = (ms, y) => { clearTimeout(glide); glide = setTimeout(() => { glide = 0; const n = at.node?.isConnected ? at.node : content.querySelector(`[data-id="${CSS.escape(at.id)}"]`); if (n) self.to(n, y()) }, ms) }
  const stop = () => { if (glide) { clearTimeout(glide); glide = 0; at = read() } }
  function land() {
    if (glide) return note()
    if (at.end) { if (gap() >= 1 || gap() < 0) move(list.scrollHeight); else note(); return }
    // A message drawn again is another node: found by its id.
    if (at.node && !at.node.isConnected) at.node = content.querySelector(`[data-id="${CSS.escape(at.id)}"]`)
    if (!at.node) return
    const d = at.node.getBoundingClientRect().top - edge() - at.y
    if (Math.abs(d) >= 1) move(list.scrollTop + d); else note()
  }
  const by = ms => { userUntil = Math.max(userUntil, now() + ms) }
  list.addEventListener('touchstart', () => { touching = true; stop() }, { passive: true })
  // The scroll bar (a press on the list itself, not on a message) and the keys that scroll.
  list.addEventListener('pointerdown', e => { if (e.target === list && e.pointerType === 'mouse') { touching = true; stop(); addEventListener('pointerup', () => { touching = false; by(200) }, { once: true }) } })
  globalThis.addEventListener?.('keydown', e => {
    if (!/^(PageUp|PageDown|Home|End|ArrowUp|ArrowDown| )$/.test(e.key) || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName ?? '')) return
    stop(); by(400)
  }, { passive: true })
  for (const e of ['touchend', 'touchcancel']) list.addEventListener(e, () => { touching = false; by(200) }, { passive: true })
  list.addEventListener('wheel', () => { stop(); by(200) }, { passive: true })
  list.addEventListener('scroll', () => {
    if (glide) { note(); gliding(160, glideY); return }
    const top = list.scrollTop, sized = list.scrollHeight !== lastHeight || list.clientHeight !== lastRoom
    const mine = wrote >= 0 && Math.abs(top - wrote) < 1.5
    const user = touching || now() < userUntil
    const up = top < lastTop - 1 && gap() >= 1, step = Math.abs(top - lastTop), moved = step >= 1
    note()
    if (mine) return // our own move
    wrote = -1
    // The browser holding the list inside new bounds (it ends at the very end) isn't the reader moving.
    // Anything else is, however they did it: a finger, a wheel, keys, the scroll bar, VoiceOver, the status bar.
    if (sized && !user && (!moved || gap() < 1.5)) return
    // At the end, a small step with a change of size is the browser too: the typing bubble went and a
    // message grew before the next frame. A jump (the status bar, VoiceOver) goes further.
    if (sized && !user && at.end && step < NEAR) return land()
    if (user) by(200) // a flick rolls on
    at = canFollow() && gap() < NEAR && !up ? { end: true } : read()
  }, { passive: true })
  const ro = Observer ? new Observer(land) : null
  ro?.observe(list); ro?.observe(content)
  let glideY = () => 0
  const self = {
    get atEnd() { return !!at.end },
    near: () => gap() < NEAR,
    land,
    watch: el => ro?.observe(el),
    /** To the newest message, and stay there. */
    toEnd() { clearTimeout(glide); glide = 0; at = canFollow() ? { end: true } : at; if (at.end) land(); else move(list.scrollHeight), at = read() },
    /** Message `node` with its top `y` px below the list's top. */
    to(node, y = 0) { clearTimeout(glide); glide = 0; at = { node, id: node.dataset.id, y }; land(); at = read() },
    /** Message `node` in the middle, gliding there if `smooth`. */
    center(node, smooth = false) {
      const y = Math.max(0, (list.clientHeight - node.offsetHeight) / 2)
      if (!smooth) return this.to(node, y)
      at = { node, id: node.dataset.id, y }
      wrote = -1
      glideY = () => { const n = at.node?.isConnected ? at.node : node; return Math.max(0, (list.clientHeight - n.offsetHeight) / 2) }
      gliding(400, glideY)
      node.scrollIntoView({ block: 'center', behavior: 'smooth' })
    },
    /** The record, for a place to come back to. Null at the end. */
    get place() { return at.end || !at.id ? null : { id: Number(at.id), y: at.y } },
  }
  return self
}
