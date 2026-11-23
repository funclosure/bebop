// Switching between All and a topic: each view comes back where it was left. And a project's
// New conversation is first in its list, under its sessions, not after every topic.
import { test, expect } from 'bun:test'
import { join } from 'path'

const web = (f: string) => Bun.file(join(import.meta.dir, '..', 'web', f)).text()
const body = (src: string, name: string) => { const i = src.indexOf(name); return src.slice(i, src.indexOf('\n}\n', i)) }

test('leaving a view notes its place; coming back opens there', async () => {
  const app = await web('app.js')
  const sw = body(app, 'async function switchThread(')
  // Noted before the view changes (state.thread is still the one being left), opened after.
  expect(sw.indexOf('notePlaceOf()')).toBeLessThan(sw.indexOf('state.thread = id'))
  expect(sw).toContain('if (load) await openPlace()')
  expect(sw).not.toContain('await loadLatest()')
  // All and each topic have their own place.
  expect(app).toContain("const placeKey = () => state.thread ?? '*'")
  // A view left at its newest keeps no place, so it opens at the newest with what came in since.
  const note = body(app, 'function notePlaceOf(')
  expect(note).toContain('state.atLatest && atBottom() ? null : topMessage()')
  expect(note).toContain('places.delete(placeKey())')
})

test('coming back opens a window around the noted message, at the same height', async () => {
  const app = await web('app.js')
  const open = body(app, 'async function openPlace(')
  expect(open).toContain('if (!at) return loadLatest()')
  expect(open).toContain('await openAt({ around: at.id })')
  // A switch while it loaded wins; a message that's gone falls back to the newest.
  expect(open).toContain('if (state.thread !== thread) return')
  expect(open).toContain('places.delete(placeKey()); return loadLatest()')
  expect(open).toContain('list.scrollTop += n.getBoundingClientRect().top - list.getBoundingClientRect().top - at.y')
  // The place is a message (not a day line), with how far below the list's top it was.
  expect(body(app, 'function topMessage(')).toContain("messagesEl.querySelectorAll('.msg[data-id]')")
})

test("New conversation comes first in a project's list, under its sessions, as an action", async () => {
  const app = await web('app.js'), css = await web('style.css')
  const home = body(app, 'function homeNodes(')
  const row = home.indexOf("view.kind === 'project' ? newConversationRow(view.key, pick)")
  expect(row).toBeGreaterThan(home.indexOf('...sessions.map(x => sessionCard('))
  expect(row).toBeLessThan(home.indexOf("h('div', { class: 'home-topics' }"))
  // A compose mark and the accent colour, so it reads as something to tap.
  expect(app).toContain("h('span', { class: 'home-new-icon', html: ICON_COMPOSE }), S.newConversation)")
  expect(app.indexOf('const ICON_COMPOSE')).toBeLessThan(app.indexOf('function newConversationRow('))
  expect(css).toMatch(/\.home-new \{[^}]*display: flex;[^}]*color: var\(--accent\);/)
})
