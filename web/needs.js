// "Needs you": everything waiting for an answer, one card under the other, oldest first. The hub
// makes the list (hub/attention.ts); this draws it. What a card looks like and how it's answered is
// app.js's, handed in, so a card here and the same card in the chat are one and the same.

/** The hub's order (oldest first), with what the user put off at the end, in the order it was put off. */
export function orderNeeds(items, later = {}) {
  const now = items.filter(x => !later[x.key]), put = items.filter(x => later[x.key])
  return [...now, ...put.sort((a, b) => later[a.key] - later[b.key])]
}
/** Only what's still in the list: an item that left and came back is new again. */
export const keepLater = (items, later) => Object.fromEntries(Object.entries(later).filter(([k]) => items.some(x => x.key === k)))
/** Before the hub's list is there (an older hub): the open cards that are loaded and the blocked sessions. */
export const localNeeds = (cards, panes) => [
  ...cards.map(m => ({ key: `card:${m.id}`, type: 'card', since: m.ts, message: m })),
  ...panes.filter(p => p.status === 'blocked').map(p => ({ key: `pane:${p.id}`, type: 'session', since: p.changed ?? 0, pane: p.id, title: p.title, project: p.project, agent: p.agent })),
].sort((a, b) => (a.since || Infinity) - (b.since || Infinity))

export function createNeeds({ h, S, el, store, age, card, icon, cardTitle, question, openCard, openSession, dismiss, topics, onChange }) {
  let wanted = null // the card a notification was about: shown as soon as the list has it
  let items = [], later = store.get('needs-later', {}), sent = null, sentTimer
  const answered = new Map() // key -> its title, from the tap until the hub takes it off the list
  const nodes = new Map() // key -> { sig, node }: a card being typed in isn't drawn again
  const asks = new Map() // pane and since when it waits -> what its session asks, read off its screen
  const askKey = (pane, since) => `${pane}|${since ?? 0}`
  const self = {
    open: false,
    get items() { return items },
    set(list) {
      const gone = items.filter(x => !list.some(y => y.key === x.key))
      items = list
      later = keepLater(items, later); store.set('needs-later', later)
      for (const x of gone) {
        nodes.delete(x.key); if (x.pane) asks.delete(askKey(x.pane, x.since))
        if (answered.has(x.key)) say(S.needsSent(answered.get(x.key)))
        answered.delete(x.key)
      }
      onChange()
      if (self.open) { readAsks(); render(); showWanted() }
    },
    show(key = null) {
      self.open = true
      el.hidden = false
      readAsks(); render()
      el.querySelector('.search-body').scrollTop = 0
      wanted = key; showWanted()
      onChange()
    },
    hide() { if (!self.open) return; self.open = false; wanted = null; el.hidden = true; sent = null; onChange() },
    /** An answer went out: it's still on its way, so the card says so until the hub's list drops it. */
    answering(id, title) { answered.set(`card:${id}`, title) },
    /** The card's state changed (an option picked, sending): draw it again. */
    redraw(id) { const x = items.find(i => i.key === `card:${id}`); if (self.open && x) { nodes.delete(x.key); render() } },
    node: id => (self.open ? nodes.get(`card:${id}`)?.node : null) ?? null,
    render: () => { if (self.open) render() },
    /** What a waiting session asks, for a list that shows it; `later` is called when it had to be read first. */
    ask(pane, since, later) {
      const at = askKey(pane, since)
      if (asks.has(at)) return asks.get(at)
      asks.set(at, null)
      question(pane).then(q => { if (q) { asks.set(at, q); later() } }, () => asks.delete(at))
      return null
    },
  }
  function showWanted() { const n = wanted && nodes.get(wanted)?.node; if (n) { n.scrollIntoView({ block: 'center' }); wanted = null } }
  for (const e of ['touchstart', 'wheel', 'keydown']) el.addEventListener?.(e, () => { wanted = null }, { passive: true }) // reading already: don't move it
  function say(text) {
    sent = text
    clearTimeout(sentTimer)
    sentTimer = setTimeout(() => { sent = null; self.render() }, 6000)
  }
  function readAsks() {
    for (const x of items) if (x.type === 'session' && !asks.has(askKey(x.pane, x.since))) {
      const at = askKey(x.pane, x.since)
      asks.set(at, null)
      question(x.pane).then(q => { if (!q) return; asks.set(at, q); nodes.delete(x.key); self.render() }, () => asks.delete(at))
    }
  }
  const put = x => { later = { ...later, [x.key]: Date.now() }; store.set('needs-later', later); render() }
  function build(x) {
    const wait = h('button', { type: 'button', class: 'needs-quiet', onclick: () => put(x) }, S.needsLater)
    const m = x.message
    const head = (title, go) => h('div', { class: 'needs-head' }, icon(x), go ? h('button', { type: 'button', class: 'needs-topic', onclick: go }, title) : h('span', { class: 'needs-topic' }, title), h('span', { class: 'needs-age' }, x.since ? age(x.since) : ''))
    if (x.type === 'card') return h('article', { class: 'needs-item', 'data-key': x.key, tabindex: -1, 'aria-label': cardTitle(m) },
      head(cardTitle(m), () => openCard(m)), card(m),
      h('div', { class: 'needs-foot' }, h('button', { type: 'button', class: 'needs-quiet', onclick: () => dismiss(m) }, S.dismiss), wait))
    const q = asks.get(askKey(x.pane, x.since)), title = S.needsSession(x.title)
    return h('article', { class: 'needs-item', 'data-key': x.key, tabindex: -1, 'aria-label': title }, head(title, null),
      h('p', { class: 'q-prompt' }, q?.prompt ?? S.needsSessionAsks),
      q?.about ? h('pre', { class: 'needs-about' }, q.about) : null,
      h('div', { class: 'needs-foot' }, h('button', { type: 'button', class: 'pill-btn primary-pill', onclick: () => openSession(x.pane) }, S.openSession), wait))
  }
  function render() {
    const list = orderNeeds(items, later), more = topics()
    el.querySelector('#needs-title').textContent = list.length ? S.needYou(list.length) : S.needsYou
    el.querySelector('#needs-sub').textContent = list.length > 1 ? S.needsOldest : ''
    const out = [h('p', { class: 'needs-sent', role: 'status' }, sent ?? '')]
    for (const x of list) {
      const sig = JSON.stringify(x), had = nodes.get(x.key)
      if (had?.sig !== sig) nodes.set(x.key, { sig, node: build(x) })
      else if (x.since) had.node.querySelector('.needs-age').textContent = age(x.since)
      out.push(nodes.get(x.key).node)
    }
    if (!list.length) out.push(h('p', { class: 'home-empty' }, S.needsEmpty))
    if (more.length) out.push(h('details', { class: 'needs-more', open: el.querySelector('.needs-more')?.open || null }, h('summary', {}, S.yourMove(more.length)), h('p', { class: 'sheet-sub' }, S.yourMoveHow), ...more))
    // In place: moving a node that has the keyboard would close it.
    const body = el.querySelector('.search-body'), keep = new Set(out)
    for (const n of [...body.children]) if (!keep.has(n)) n.remove()
    out.forEach((n, i) => { if (body.children[i] !== n) body.insertBefore(n, body.children[i] ?? null) })
  }
  return self
}
