// Topics, sessions and drafts on the phone (WebKit): each thing stays where it belongs.
import { belowTheFold, chat, comeBack, composer, expect, fakeRecorder, giveItAMoment, inSight, fixedBug, leave, open, openSession, pickTopic, send, settled, tapNotification, test, topicName } from './app'

test.beforeEach(async ({ hub }) => {
  await hub.agent('/agent/topics', { topics: [{ id: 'harbor', title: 'Harbor checkout', lane: 'you' }, { id: 'kite', title: 'Kite alerts', lane: 'agent' }] })
  await hub.say('harbor', 'The short checkout page is ready.')
  await hub.say('kite', 'Quiet hours are in.')
})

test('a topic that can’t be loaded says so', async ({ page, wire }) => {
  await open(page, wire, '/?thread=harbor')
  wire.fail({ method: 'GET', path: '/api/messages', query: { thread: 'kite' } }, 500)
  await pickTopic(page, 'Kite alerts')
  await expect(topicName(page)).toHaveText('Kite alerts')
  await fixedBug('code-web-arch-11 flow-navigate-1', async () => {
    await expect(page.getByText(/couldn.t|can.t|did ?n.t load|failed|try again|retry/i).filter({ visible: true }).first()).toBeVisible({ timeout: 2000 })
    await expect(chat(page).getByText('The short checkout page is ready.')).toBeHidden()
  })
})

test('text typed for one topic does not appear in another, and is still there on return', async ({ page, wire }) => {
  await open(page, wire, '/?thread=harbor')
  await composer(page).fill('Only for the harbor')
  await pickTopic(page, 'Kite alerts')
  await expect(topicName(page)).toHaveText('Kite alerts')
  await expect(composer(page)).toHaveValue('')
  await pickTopic(page, 'Harbor checkout')
  await expect(composer(page)).toHaveValue('Only for the harbor')
})

test('text typed for one session does not appear in another', async ({ page, sessions, wire }) => {
  void sessions
  await open(page, wire)
  await openSession(page, 'Map tiles')
  const line = page.locator('#pane-prompt')
  await line.fill('Only for map tiles')
  await openSession(page, 'Search plan')
  await expect(line).toBeEditable()
  await fixedBug('flow-sessions-3 code-web-bugs-4 code-web-arch-4', () => expect(line).toHaveValue('', { timeout: 1000 }))
})

test('Sessions says when Rex isn’t answering, and stops saying it when it is back', async ({ page, sessions, wire }) => {
  await open(page, wire)
  await page.locator('#panes-btn').click()
  const said = page.locator('#pane-list').getByText('Rex isn’t answering')
  await expect(page.locator('#pane-list').getByText('Map tiles')).toBeVisible()
  await expect(said).toHaveCount(0)
  sessions.setSilent(['Rex'])
  await expect(said).toBeVisible()
  await expect(page.locator('#pane-list').getByText('Map tiles')).toBeVisible()
  sessions.setSilent([])
  await expect(said).toHaveCount(0)
})

test('a voice note that fails to upload survives a topic change', async ({ page, hub, wire }) => {
  await fakeRecorder(page)
  await open(page, wire, '/?thread=harbor')
  const works = wire.fail({ method: 'POST', path: '/api/upload' })
  await page.getByRole('button', { name: 'Record a voice note' }).click()
  await expect(page.locator('#rec-time')).toHaveText('0:01')
  await page.getByRole('button', { name: 'Stop and send' }).click()
  const mine = chat(page).locator('.msg.user')
  await expect(mine).toHaveCount(1)
  await expect.poll(() => wire.count({ method: 'POST', path: '/api/upload' })).toBeGreaterThan(0)
  await pickTopic(page, 'Kite alerts')
  await expect(chat(page).getByText('Quiet hours are in.')).toBeVisible()
  await pickTopic(page, 'Harbor checkout')
  await expect(chat(page).getByText('The short checkout page is ready.')).toBeVisible()
  await fixedBug('flow-setup-1 code-web-arch-3', async () => {
    await expect(mine).toHaveCount(1, { timeout: 1000 })
    works()
    // On its own, or with Retry where the app has given up.
    await expect(async () => {
      const retry = mine.getByRole('button', { name: /retry/i })
      if (await retry.isVisible()) await retry.click()
      expect((await hub.messages()).filter(m => m.kind === 'voice')).toHaveLength(1)
    }).toPass({ timeout: 8000 })
    await expect(mine).toHaveCount(1)
  })
})

test.describe('a tapped notification shows its message', () => {
  const covers = {
    'a session': async page => { await openSession(page, 'Map tiles') },
    'search': async page => { await page.getByRole('button', { name: 'Search', exact: true }).click(); await expect(page.locator('#search-input')).toBeVisible() },
    'the topics sheet': async page => { await page.locator('#title-btn').click(); await expect(page.locator('#topics-sheet')).toBeVisible() },
  } satisfies Record<string, (page: import('@playwright/test').Page) => Promise<void>>
  for (const [what, cover] of Object.entries(covers)) {
    test(`with ${what} open`, async ({ page, hub, sessions, wire }) => {
      void sessions
      const id = await hub.say('harbor', 'The payment test failed, have a look.')
      await open(page, wire, '/?thread=kite')
      await cover(page)
      await tapNotification(page, 'harbor', id)
      const target = chat(page).getByText('The payment test failed, have a look.')
      await expect(target).toHaveCount(1)
      await fixedBug('flow-navigate-8', () => expect.poll(() => inSight(target), { timeout: 2000 }).toBe(true))
    })
  }
})

test('coming back keeps what was opened open', async ({ page, hub, wire }) => {
  await hub.say('harbor', Array.from({ length: 60 }, (_, i) => `Step ${i + 1} of the checkout plan.`).join('\n\n'))
  const other = await hub.say('harbor', 'The build is running.')
  await open(page, wire, '/?thread=harbor')
  await chat(page).getByRole('button', { name: 'Show more' }).click()
  await expect(chat(page).getByRole('button', { name: 'Show less' })).toBeVisible()
  // Away: the phone cuts the stream, and one message changes meanwhile.
  await leave(page)
  wire.cutStream()
  await hub.agent('/agent/update', { id: other, text: 'The build is done.' })
  wire.streamUp()
  await comeBack(page)
  await expect(chat(page).getByText('The build is done.')).toBeVisible() // it has caught up
  await settled(page)
  await fixedBug('code-web-arch-6 code-web-bugs-10 flow-daily-9', () =>
    expect(chat(page).getByRole('button', { name: 'Show less' })).toHaveCount(1, { timeout: 1000 }))
})

test.describe('progress cards', () => {
  test('a card with one line shows no “null”', async ({ page, hub, wire }) => {
    await hub.agent('/agent/send', { kind: 'progress', text: 'Looking for doubles', thread: 'kite' })
    await open(page, wire)
    await expect(chat(page).getByText('Looking for doubles')).toBeVisible()
    await fixedBug('flow-daily-12 code-web-bugs-11', () => expect(chat(page).getByText('null')).toHaveCount(0, { timeout: 500 }))
  })

  test('the topic named over All stays put while a card at the end updates', async ({ page, hub, wire }) => {
    for (let i = 0; i < 12; i++) await hub.say(i % 2 ? 'harbor' : 'kite', `Short note ${i + 1}.`)
    const card = (await hub.agent('/agent/send', { kind: 'progress', text: 'Pass 0', thread: 'kite' })).id
    await open(page, wire)
    await settled(page, 700) // the row takes up to 600 ms to follow a list that moved
    await expect(topicName(page)).toHaveText(/Harbor checkout|Kite alerts/)
    const names = [await topicName(page).innerText()]
    for (let i = 1; i <= 6; i++) {
      await hub.agent('/agent/update', { id: card, text: `Pass ${i}${i % 2 ? '\nRead the list\nLook for doubles\nWrite it down\nCheck again' : ''}` })
      await expect(chat(page).getByText(`Pass ${i}`)).toBeVisible()
      await settled(page, 350)
      names.push(await topicName(page).innerText())
    }
    await fixedBug('code-web-bugs-7', async () => expect([...new Set(names)]).toHaveLength(1))
  })
})

test('an approval that changes under the tap is not approved, and says so', async ({ page, hub, wire }) => {
  const { id } = await hub.agent('/agent/send', { kind: 'approval', prompt: 'Send the short version to 40 people?', thread: 'harbor' }) as { id: number }
  await open(page, wire, '/?thread=harbor')
  await page.route('**/api/messages', async r => {
    if (r.request().method() === 'POST') await hub.agent('/agent/update', { id, prompt: 'Send the long version to 4,000 people?' })
    await r.fallback()
  })
  await chat(page).getByRole('button', { name: /^Approve/ }).click()
  await expect(page.getByText(/This card changed/)).toBeVisible()
  await expect(chat(page).getByText('Send the long version to 4,000 people?')).toBeVisible()
  await expect(chat(page).getByRole('button', { name: /^Approve/ })).toBeEnabled()
  expect((await hub.messages()).filter(m => m.kind === 'answer')).toEqual([])
})

test('search: a day to go to, and back to the results from one', async ({ page, wire }) => {
  await open(page, wire)
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Yesterday' })).toBeVisible()
  await page.locator('#search-input').fill('the')
  await page.locator('#search-results .result').first().click()
  await expect(page.locator('#results-bar')).toContainText('1 of')
  await page.getByRole('button', { name: '‹ Results' }).click()
  await expect(page.locator('#search-results .result').first()).toBeVisible()
})

test('several questions: the recommended ones in one tap, sent only with Submit', async ({ page, hub, wire }) => {
  const q = (id: string) => ({ id, header: id, prompt: `Which ${id}?`, options: [{ label: `${id} one` }, { label: `${id} two`, recommended: true }] })
  await hub.agent('/agent/send', { kind: 'question', thread: 'harbor', questions: [q('colour'), q('size'), q('day')] })
  await open(page, wire, '/?thread=harbor')
  await chat(page).getByRole('button', { name: /colour one/ }).click()
  await chat(page).getByRole('button', { name: 'Use the recommended ones' }).click()
  expect((await hub.messages()).filter(m => m.kind === 'answer')).toEqual([])
  await chat(page).getByRole('button', { name: 'Submit' }).click()
  await expect.poll(async () => (await hub.messages()).find(m => m.kind === 'answer')?.body.answers).toEqual({ colour: ['colour one'], size: ['size two'], day: ['day two'] })
})

test('Change tapped again sends the note, and never a bare “Change”', async ({ page, hub, wire }) => {
  const { id } = await hub.agent('/agent/send', { kind: 'approval', prompt: 'Put it live?', options: ['Approve', 'Change'] })
  await open(page, wire)
  const change = chat(page).getByRole('button', { name: 'Change', exact: true }), note = chat(page).locator('.other-input')
  await change.click(); await expect(note).toBeVisible()
  await change.click(); await expect(note).toHaveCount(0) // nothing written: it only closes
  await change.click(); await note.fill('make the button blue')
  await page.reload(); await expect(note).toHaveValue('make the button blue') // like a draft
  await change.click()
  await expect.poll(async () => (await hub.messages()).find(m => m.id === id).body.answered).toBe('Change: make the button blue')
})

test('a notification about a card shows that card, also far down the queue', async ({ page, hub }) => {
  let last = 0
  for (let i = 0; i < 6; i++) last = (await hub.agent('/agent/send', { kind: 'approval', prompt: `Approval number ${i}`, detail: 'Line\n\n'.repeat(8) })).id
  await page.goto(`/?needs=${last}`)
  await expect(page.locator(`#needs [data-key="card:${last}"]`)).toBeInViewport()
})

test('a message filed under another topic does not take you along while you type', async ({ page, hub, wire }) => {
  await open(page, wire, '/?thread=harbor')
  await send(page, 'Idea about kites')
  await expect(chat(page).getByText('Sending…')).toHaveCount(0)
  await composer(page).fill('Second half of my tho')
  await hub.agent('/agent/threads/kite/messages', { ids: [(await hub.messages()).find(m => m.body.text === 'Idea about kites').id] })
  await expect(page.locator('#toast')).toContainText('Kite alerts')
  await expect(topicName(page)).toContainText('Harbor checkout')
  await expect(composer(page)).toHaveValue('Second half of my tho')
})

test('a search result that can’t be loaded says so', async ({ page, hub, wire }) => {
  await hub.say(null, 'Good morning.')
  await open(page, wire)
  await page.locator('#search-btn').click(); await page.locator('#search-input').fill('quiet hours')
  await expect(page.locator('#search-results .result')).toHaveCount(1)
  wire.fail({ path: '/api/messages', query: { thread: 'kite' } }, 500)
  await page.locator('#search-results .result').click()
  await expect(page.locator('#empty')).toContainText('Retry')
})

test('going to a waiting card gets there while the agent’s working card changes', async ({ page, hub, wire }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const { id } = await hub.agent('/agent/send', { kind: 'approval', prompt: 'Is the map right?', thread: 'kite' })
  for (let i = 0; i < 30; i++) await hub.say('kite', `Note ${i}\n\nwith more text\n\nand more`)
  const p = await hub.agent('/agent/send', { kind: 'progress', text: 'Working', thread: 'kite' })
  await open(page, wire, '/?thread=kite'); await settled(page)
  await page.locator('#waiting-pill').click()
  for (let i = 0; i < 10; i++) { await hub.agent('/agent/update', { id: p.id, text: 'Working' + '\nstep'.repeat(i % 4) }); await page.waitForTimeout(60) }
  await expect(chat(page).locator(`.msg[data-id="${id}"]`)).toBeInViewport()
})

test('topic names in the list: off at first; on, every message stands under its topic’s name', async ({ page, hub, wire }) => {
  for (let i = 0; i < 12; i++) await hub.say(['harbor', 'kite', null][i % 3], `Note ${i}\n\nwith more text`)
  await open(page, wire)
  await expect(page.locator('.topic-name')).toHaveCount(0)
  await page.evaluate(() => localStorage.setItem('topic-names', 'true')); await page.reload(); await settled(page)
  const heads = () => chat(page).locator(':scope > .topic-name, :scope > .msg').evaluateAll(els => els.map(e => e.classList.contains('topic-name') ? `# ${(e as HTMLElement).innerText.trim()}` : ''))
  await expect(page.locator('#topic-pin')).toBeHidden()
  expect((await heads()).slice(-6)).toEqual(['# Harbor checkout', '', '# Kite alerts', '', expect.stringMatching(/^# .*no topic/), ''])
  await hub.say(null, 'Same place, no second name'); await hub.say('kite', 'Another')
  await expect(chat(page).getByText('Another')).toBeVisible()
  expect((await heads()).slice(-4)).toEqual(['', '', '# Kite alerts', ''])
  await page.locator('.topic-name', { hasText: 'Kite alerts' }).last().click()
  await expect(topicName(page)).toContainText('Kite alerts')
  await expect(page.locator('.topic-name')).toHaveCount(0)
})

test('All marks a topic read only once its messages were on the screen, and offers what came above', async ({ page, hub, wire }) => {
  const long = '\n\nmore words'.repeat(6), unread = async () => Object.fromEntries((await (await page.request.get(`${wire.hubUrl}/api/threads`)).json()).threads.map((t: any) => [t.id, t.unread]))
  await hub.say(null, 'Read already'); await open(page, wire); await settled(page)
  await expect.poll(unread).toMatchObject({ harbor: 0, kite: 0 })
  await page.goto('about:blank')
  await hub.say('harbor', 'Harbor, far up' + long)
  for (let i = 0; i < 12; i++) await hub.say('kite', `Kite ${i}${long}`)
  await open(page, wire); await settled(page)
  const pill = page.locator('#new-pill')
  await expect(pill).toHaveText('↑ 13 new')
  await expect.poll(async () => (await unread()).kite).toBe(0)
  expect((await unread()).harbor).toBe(1)
  await pill.click()
  await expect(page.locator('.new-line')).toBeInViewport()
  await expect(chat(page).getByText('Harbor, far up')).toBeInViewport()
  await expect.poll(async () => (await unread()).harbor).toBe(0)
})

test('the app ended by the phone while reading higher up opens there again', async ({ page, hub, wire }) => {
  for (let i = 0; i < 25; i++) await hub.say('kite', `Kite ${i}${'\n\nmore words'.repeat(5)}`)
  await open(page, wire, '/?thread=kite'); await settled(page)
  const top = () => page.evaluate(() => { const t = document.getElementById('list')!.getBoundingClientRect().top; const n = [...document.querySelectorAll<HTMLElement>('#messages > .msg')].find(x => x.getBoundingClientRect().bottom > t)!; return [n.dataset.id, Math.round((n.getBoundingClientRect().top - t) / 4)] })
  await page.evaluate(() => { const l = document.getElementById('list')!; l.dispatchEvent(new Event('touchstart')); l.scrollTop -= 1700 }); await page.waitForTimeout(150)
  await page.evaluate(() => document.getElementById('list')!.dispatchEvent(new Event('touchend')))
  const was = await top()
  await page.reload(); await settled(page)
  await expect.poll(top).toEqual(was)
})

test('a message can be moved to a topic from its menu, and back', async ({ page, hub, wire }) => {
  await hub.say(null, 'Wind numbers for tomorrow')
  await open(page, wire)
  const msg = chat(page).locator('.msg', { hasText: 'Wind numbers' })
  await msg.locator('.more-btn').click({ force: true })
  await page.getByRole('button', { name: 'Move to a topic' }).click()
  await page.locator('.to-row', { hasText: 'Kite alerts' }).click()
  await expect(msg.locator('.thread-tag')).toHaveText('Kite alerts')
  await page.locator('#toast').getByRole('button', { name: 'Undo' }).click()
  await expect(msg.locator('.thread-tag')).toHaveCount(0)
})

test('topics quiet for three weeks fold away, and archive together with one Undo', async ({ page, hub, wire }) => {
  await page.addInitScript(() => { const now = Date.now; Date.now = () => now() + 30 * 86_400_000 }) // a month later
  await open(page, wire); await settled(page)
  await page.locator('#title-btn').click(); await page.locator('.all-chip').click()
  await page.locator('.quiet-topics > summary').click()
  await expect(page.locator('.quiet-topics .home-topic')).toHaveCount(2)
  await page.getByRole('button', { name: 'Archive these 2' }).click()
  await expect(page.locator('.quiet-topics')).toHaveCount(0)
  await page.locator('#toast').getByRole('button', { name: 'Undo' }).click()
  await expect(page.locator('.quiet-topics')).toHaveCount(1)
})

const long = '\n\nmore words'.repeat(6)
const drag = async (page: any, by: number) => {
  await page.evaluate((by: number) => { const l = document.getElementById('list')!; l.dispatchEvent(new Event('touchstart')); l.scrollTop += by }, by)
  await page.evaluate(() => document.getElementById('list')!.dispatchEvent(new Event('touchend')))
}
const unreadOf = async (page: any, wire: any, id: string) => (await (await page.request.get(`${wire.hubUrl}/api/threads`)).json()).threads.find((t: any) => t.id === id).unread

test('jumping to the end doesn’t mark what was passed over as read, and it stays on offer', async ({ page, hub, wire }) => {
  await open(page, wire); await settled(page); await expect.poll(() => unreadOf(page, wire, 'harbor')).toBe(0)
  await page.goto('about:blank')
  for (let i = 0; i < 6; i++) await hub.say('kite', `Early ${i}${long}`)
  for (let i = 0; i < 4; i++) await hub.say('harbor', `Middle ${i}${long}`)
  for (let i = 0; i < 8; i++) await hub.say('kite', `Late ${i}${long}`)
  await open(page, wire); await settled(page)
  await page.locator('#new-pill').click(); await settled(page)
  await hub.say('kite', 'live one'); await expect(page.locator('#new-pill')).toContainText('1 new')
  await drag(page, 60)
  await page.locator('#new-pill').click()
  await page.waitForTimeout(900) // the marks go out 400 ms after the last scroll
  expect(await unreadOf(page, wire, 'harbor')).toBe(4)
  await page.reload(); await settled(page)
  await expect(page.locator('#new-pill')).toContainText('↑')
})

test('opened again at a kept place, the pill counts what came below', async ({ page, hub, wire }) => {
  for (let i = 0; i < 20; i++) await hub.say('kite', `Kite ${i}${long}`)
  await open(page, wire); await settled(page); await page.waitForTimeout(600)
  await drag(page, -1500); await page.waitForTimeout(500)
  await page.goto('about:blank')
  for (let i = 0; i < 5; i++) await hub.say('harbor', `New ${i}${long}`)
  await open(page, wire)
  await expect(page.locator('#new-pill')).toHaveText('↓ 5 new')
})

test('the list follows its end when the typing bubble goes as a message grows', async ({ page, hub, wire }) => {
  for (let i = 0; i < 12; i++) await hub.say('kite', `Kite ${i}${long}`)
  const id = await hub.say('kite', 'Draft')
  await open(page, wire); await settled(page)
  const m = (await (await page.request.get(`${wire.hubUrl}/api/messages?limit=5`)).json()).find((x: any) => x.id === id)
  wire.push('presence', { state: 'working', detail: 'Reading files', thread: null, updated: Date.now() }); await settled(page)
  wire.push('presence', { state: 'idle', detail: null, thread: null, updated: Date.now() })
  wire.push('update', { ...m, body: { ...m.body, text: 'Draft' + '\n\nline'.repeat(8) } })
  await settled(page)
  expect(await belowTheFold(page)).toBeLessThan(2)
})

test('an old message moved out of its topic and back is on screen again; another window stays in its topic', async ({ page, context, hub, wire }) => {
  for (let i = 0; i < 70; i++) await hub.say('kite', `no${i}.`)
  await open(page, wire, '/?thread=kite'); await settled(page)
  const other = await context.newPage()
  await open(other, wire, '/?thread=kite'); await settled(other)
  await send(page, 'My last word')
  await expect(chat(other)).toContainText('My last word')
  const move = async (text: string) => {
    await chat(page).locator('.msg', { hasText: text }).locator('.more-btn').click({ force: true })
    await page.getByRole('button', { name: 'Move to a topic' }).click()
    await page.locator('.to-row').first().click()
    await expect(chat(page).locator('.msg', { hasText: text })).toHaveCount(0)
  }
  await move('My last word')
  await expect(chat(other).locator('.msg', { hasText: 'My last word' })).toHaveCount(0)
  await giveItAMoment(other)
  expect(new URL(other.url()).searchParams.get('thread')).toBe('kite')
  while (!await chat(page).locator('.msg', { hasText: 'no5.' }).count()) { await drag(page, -2000); await page.waitForTimeout(200) }
  await move('no5.')
  await page.locator('#toast').getByRole('button', { name: 'Undo' }).click()
  await expect(chat(page).locator('.msg', { hasText: 'no5.' })).toHaveCount(1)
})

test('a topic list that failed to load is asked for again', async ({ page, hub, wire }) => {
  await open(page, wire); await settled(page); await page.waitForTimeout(600)
  await page.locator('#title-btn').click(); await page.locator('.all-chip').click()
  const works = wire.fail({ method: 'GET', path: '/api/threads' }, 500)
  await hub.agent('/agent/topics', { topics: [{ id: 'harbor', title: 'Harbor, new name', lane: 'you' }] })
  await giveItAMoment(page)
  works()
  await expect(page.locator('.all-topic', { hasText: 'Harbor, new name' })).toBeVisible()
})

test('undoing a move keeps the answer given meanwhile', async ({ page, hub, wire }) => {
  await hub.agent('/agent/send', { kind: 'approval', prompt: 'Ship it?' })
  await open(page, wire); await settled(page)
  const card = chat(page).locator('.msg', { hasText: 'Ship it?' })
  await card.locator('.more-btn').click({ force: true })
  await page.getByRole('button', { name: 'Move to a topic' }).click()
  await page.locator('.to-row', { hasText: 'Kite alerts' }).click()
  await card.getByRole('button', { name: 'Not yet' }).click()
  await expect(card.getByRole('button', { name: 'Approve' })).toHaveCount(0)
  await page.locator('#toast').getByRole('button', { name: 'Undo' }).click()
  await expect(page.locator('#toast')).toContainText('Moved back')
  await giveItAMoment(page)
  await expect(card.getByRole('button', { name: 'Approve' })).toHaveCount(0)
})
