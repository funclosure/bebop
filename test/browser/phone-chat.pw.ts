// The conversation on the phone (WebKit): what was sent, what arrives, and where the list ends up.
import { belowTheFold, chat, expect, fixedBug, open, pickTopic, send, settled, test, topicName } from './app'

test('the app starts with no page errors', async ({ page, hub, wire, pageErrors }) => {
  await hub.say(null, 'Good morning, Ada.')
  await open(page, wire)
  await expect(chat(page).getByText('Good morning, Ada.')).toBeVisible()
  await expect(page.locator('#input')).toBeEditable()
  expect(pageErrors).toEqual([])
})

test('a message sent during a short stream drop shows after the reconnect', async ({ page, hub, wire }) => {
  await hub.say(null, 'Before the drop.')
  await open(page, wire)
  wire.cutStream()
  await hub.say(null, 'Sent while the line was cut.')
  wire.streamUp()
  await expect.poll(() => wire.streamsOpen).toBeGreaterThan(0)
  // The stream works again: the next message shows at once.
  await hub.say(null, 'After the drop.')
  await expect(chat(page).getByText('After the drop.')).toBeVisible()
  await fixedBug('code-server-2 code-web-arch-5 code-web-bugs-5', () =>
    expect(chat(page).getByText('Sent while the line was cut.')).toBeVisible({ timeout: 2000 }))
})

test('two quick sends both leave "Sending…"', async ({ page, hub, wire }) => {
  await hub.say(null, 'Ready when you are.')
  await open(page, wire)
  const first = wire.hold({ method: 'POST', path: '/api/messages' })
  await send(page, 'First quick note')
  await first.arrived
  await send(page, 'Second quick note')
  await expect(chat(page).getByText('Sending…')).toHaveCount(2)
  first.release()
  await expect.poll(async () => (await hub.messages()).map(m => m.body.text)).toContain('First quick note')
  await fixedBug('code-web-bugs-3', () => expect(chat(page).getByText('Sending…')).toHaveCount(0, { timeout: 2000 }))
  await expect(chat(page).getByText('quick note')).toHaveCount(2)
})

const LONG = Array.from({ length: 9 }, (_, i) => `Line ${i + 1} of a longer note about the kite map and its tiles.`).join('\n')

test('after sending, the list is at the very end, also when the answer comes', async ({ page, hub, wire }) => {
  for (let i = 0; i < 12; i++) await hub.say(null, `Update ${i + 1}: the tiles load ahead now.\n\nThe next piece is the cache.`)
  await open(page, wire)
  await settled(page)
  expect(await belowTheFold(page)).toBeLessThanOrEqual(2)
  await send(page, LONG)
  await expect(chat(page).getByText('Sending…')).toHaveCount(0)
  await settled(page)
  await fixedBug('flow-daily-3 flow-navigate-3', async () => {
    expect(await belowTheFold(page)).toBeLessThanOrEqual(2)
    await hub.say(null, LONG)
    await expect(chat(page).getByText('Line 9 of')).toHaveCount(2)
    await settled(page)
    expect(await belowTheFold(page)).toBeLessThanOrEqual(2)
  })
})

test('a picture that grows late does not leave the list short of the end after sending', async ({ page, hub, wire }) => {
  for (let i = 0; i < 12; i++) await hub.say(null, `Update ${i + 1}: the tiles load ahead now.`)
  const pic = await hub.upload('beach.svg', 'image/svg+xml', new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="400"><rect width="300" height="400" fill="teal"/></svg>'))
  await hub.say(null, `The beach at noon:\n\n![beach](files/${pic.id})`) // its size isn't known before it loads
  const slow = wire.hold({ path: `/files/${pic.id}` })
  await open(page, wire)
  await slow.arrived
  await settled(page)
  await send(page, 'Nice one')
  await expect(chat(page).getByText('Sending…')).toHaveCount(0)
  await settled(page)
  const before = await page.locator('#list').evaluate(l => l.scrollHeight)
  slow.release()
  await expect.poll(() => page.locator('#list').evaluate(l => l.scrollHeight)).toBeGreaterThan(before + 100)
  await settled(page)
  expect(await belowTheFold(page)).toBeLessThanOrEqual(2)
})

test.describe('two topics', () => {
  test.beforeEach(async ({ hub }) => {
    await hub.agent('/agent/topics', { topics: [{ id: 'harbor', title: 'Harbor checkout', lane: 'you' }, { id: 'kite', title: 'Kite alerts', lane: 'agent' }] })
    await hub.say('harbor', 'The short checkout page is ready.')
    await hub.agent('/agent/send', { kind: 'approval', prompt: 'Put the checkout page live?', thread: 'harbor' })
    await hub.say('kite', 'Quiet hours are in.')
  })
  const kiteMessages = { method: 'GET', path: '/api/messages', query: { thread: 'kite' } }

  test('a slow topic never shows another topic’s messages or Approve button', async ({ page, wire }) => {
    await open(page, wire, '/?thread=harbor')
    await expect(chat(page).getByRole('button', { name: 'Approve' })).toBeVisible()
    const slow = wire.hold(kiteMessages)
    await pickTopic(page, 'Kite alerts')
    await slow.arrived
    await expect(topicName(page)).toHaveText('Kite alerts')
    await fixedBug('flow-navigate-1 code-web-arch-2', async () => {
      await expect(page.getByRole('button', { name: 'Approve' }).filter({ visible: true })).toHaveCount(0, { timeout: 1000 })
      await expect(page.getByText('The short checkout page is ready.').filter({ visible: true })).toHaveCount(0, { timeout: 1000 })
    })
    slow.release()
    await expect(chat(page).getByText('Quiet hours are in.')).toBeVisible()
    await expect(chat(page).getByText('The short checkout page is ready.')).toHaveCount(0)
  })

  test('a late answer for the last topic does not land in the one that is open', async ({ page, wire }) => {
    await open(page, wire, '/?thread=harbor')
    const slow = wire.hold(kiteMessages)
    await pickTopic(page, 'Kite alerts')
    await slow.arrived
    await pickTopic(page, 'Harbor checkout')
    await expect(topicName(page)).toHaveText('Harbor checkout')
    await expect(chat(page).getByText('The short checkout page is ready.')).toBeVisible()
    const late = page.waitForResponse(r => r.url().includes('thread=kite'))
    slow.release()
    await (await late).finished()
    await settled(page)
    await fixedBug('flow-navigate-2 code-web-bugs-2', async () => {
      await expect(chat(page).getByText('The short checkout page is ready.')).toBeVisible({ timeout: 1000 })
      await expect(chat(page).getByText('Quiet hours are in.')).toHaveCount(0, { timeout: 1000 })
    })
  })
})
