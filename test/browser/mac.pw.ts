// The Mac window (Chromium, desktop size).
import type { Page } from '@playwright/test'
import { chat, comeBack, composer, expect, fakeRecorder, giveItAMoment, fixedBug, leave, open, send, test, type Hub } from './app'
import type { Wire } from './wire'

test('two windows do not erase each other’s unsent messages', async ({ page, context, hub, wire }) => {
  await hub.say(null, 'Good morning, Ada.')
  await open(page, wire)
  const second = await context.newPage()
  await open(second, wire)
  const works = wire.fail({ method: 'POST', path: '/api/messages' })
  await send(page, 'From the first window')
  await expect(chat(page).getByText('From the first window')).toBeVisible()
  await send(second, 'From the second window')
  await expect(chat(second).getByText('From the second window')).toBeVisible()
  expect((await hub.messages()).filter(m => m.sender === 'user')).toEqual([]) // neither has left yet
  await page.reload()
  await second.reload()
  works()
  const arrived = async () => (await hub.messages()).filter(m => m.sender === 'user').map(m => m.body.text).sort()
  await expect.poll(arrived).toContain('From the second window')
  await fixedBug('gap-2', () => expect.poll(arrived, { timeout: 4000 }).toEqual(['From the first window', 'From the second window']))
})

test.describe('sessions', () => {
  test('Esc stops the session only when it is meant for it', async ({ page, hub, sessions, wire }) => {
    await hub.say(null, 'Good morning, Ada.')
    await open(page, wire, `/?pane=${encodeURIComponent(sessions.panes[2].id)}`)
    await expect(page.locator('#panes-title')).toContainText('Quiet hours')
    await page.locator('#side').getByRole('button', { name: 'Settings' }).click()
    const settings = page.getByRole('dialog', { name: 'Settings' })
    await expect(settings).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(settings).toBeHidden()
    await page.keyboard.press('Escape') // the focus is on the sidebar's Settings button
    await giveItAMoment(page)
    await fixedBug('flow-desktop-5', async () => expect(sessions.sent).toEqual([]))
    // Written for: with the cursor in the session's own line it does stop it.
    sessions.set('Quiet hours', 'working')
    sessions.sent.length = 0
    await page.locator('#pane-prompt').click()
    await page.keyboard.press('Escape')
    await expect.poll(() => sessions.sent).toEqual([{ pane: 'Quiet hours', what: 'keys', body: expect.objectContaining({ keys: ['esc'] }) }])
  })
})

test.describe('an app update', () => {
  test.use({ serviceWorkers: 'allow', hubOptions: { tool: 'https://sketch.example' } })
  let loads = 0
  async function start(page: Page, hub: Hub, wire: Wire) {
    await fakeRecorder(page)
    await page.context().route('https://sketch.example/**', r => r.fulfill({ contentType: 'text/html', body: '<p>A drawing</p>' }))
    await hub.agent('/agent/topics', { topics: [{ id: 'kite', title: 'Kite alerts', lane: 'agent', project: 'Kite' }] })
    await hub.say('kite', 'Quiet hours are in.')
    await open(page, wire, '/?thread=kite')
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => {}))
    await page.reload() // now the installed worker runs the page, as on every later start
    await expect(chat(page).getByText('Quiet hours are in.')).toBeVisible()
    // Registering again answers once the app's own registering is done: it hears of updates from then on.
    expect(await page.evaluate(() => navigator.serviceWorker.register('sw.js').then(() => !!navigator.serviceWorker.controller))).toBe(true)
    loads = 0
    page.on('load', () => { loads++ })
  }
  const waiting = (page: Page) => page.evaluate(() => navigator.serviceWorker.getRegistration().then(r => !!r!.waiting))
  /** A new version is out and the browser finds it; then the user looks away and back. */
  async function newVersion(page: Page, wire: Wire, settle = 1500) {
    await giveItAMoment(page, settle)
    wire.rewrite({ path: '/sw.js' }, text => `${text}\n// the next version\n`)
    await page.evaluate(() => { void navigator.serviceWorker.getRegistration().then(r => r!.update()) })
    await expect.poll(async () => loads > 0 || await waiting(page).catch(() => false), { message: 'the new version is ready' }).toBe(true)
    await giveItAMoment(page, 300)
    await leave(page).catch(() => {}) // the page may be reloading
    await giveItAMoment(page)
    await comeBack(page).catch(() => {})
  }

  test('reloads the app when nothing is going on', async ({ page, hub, wire }) => {
    await start(page, hub, wire)
    await newVersion(page, wire)
    await expect.poll(() => loads).toBe(1)
  })
  // Found right after a load, Chromium now and then leaves the new version waiting though the app said go.
  test('reloads too when the new version is found right after the start', async ({ page, hub, wire }) => {
    await start(page, hub, wire)
    await newVersion(page, wire, 0)
    await expect.poll(() => loads, { timeout: 9000 }).toBeGreaterThanOrEqual(1)
  })
  test('does not reload while recording', async ({ page, hub, wire }) => {
    await start(page, hub, wire)
    await page.getByRole('button', { name: 'Record a voice note' }).click()
    await expect(page.locator('#rec-time')).toHaveText('0:01')
    await newVersion(page, wire)
    await fixedBug('flow-setup-2', async () => {
      expect(loads).toBe(0)
      expect(await waiting(page)).toBe(true) // it is still there for later
      await expect(page.locator('#rec-time')).toBeVisible()
    })
  })
  test('does not reload with a file attached', async ({ page, hub, wire }) => {
    await start(page, hub, wire)
    await page.locator('#file-input').setInputFiles({ name: 'tiles.txt', mimeType: 'text/plain', buffer: Buffer.from('tile list') })
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
    await newVersion(page, wire)
    await fixedBug('flow-setup-2', async () => {
      expect(loads).toBe(0)
      expect(await waiting(page)).toBe(true) // it is still there for later
      await expect(page.locator('#attachments').getByText('tiles.txt')).toBeVisible()
    })
  })
  test('does not reload with a tool open', async ({ page, hub, wire }) => {
    await start(page, hub, wire)
    await page.getByRole('button', { name: /Sketch/ }).first().click()
    await expect(page.locator('#tool')).toBeVisible()
    await newVersion(page, wire)
    await fixedBug('gap-4', async () => {
      expect(loads).toBe(0)
      expect(await waiting(page)).toBe(true) // it is still there for later
      await expect(page.locator('#tool')).toBeVisible()
    })
  })
})

test.describe('the lock', () => {
  /** Turns the lock on, then stays away for six minutes (both clocks are moved, nobody waits). */
  async function lockByIdle(page: Page, hub: Hub, wire: Wire) {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } })
    await page.clock.install()
    await hub.say(null, 'Good morning, Ada.')
    await open(page, wire)
    await page.locator('#side').getByRole('button', { name: 'Settings' }).click()
    const lock = page.locator('#settings-body .set-row', { hasText: /(ID|Passkey) lock/i }).first()
    await lock.getByRole('button', { name: 'Turn on' }).click()
    await expect(lock.getByRole('button', { name: 'Lock now' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeHidden()
    await open(page, wire) // as on any later day: the lock is on and this window is unlocked
    await composer(page).click()
    await leave(page)
    await hub.later(6 * 60_000)
    await page.clock.fastForward(6 * 60_000)
    await comeBack(page)
    await expect(page.getByRole('button', { name: /^Unlock/ })).toBeVisible()
  }
  test('after five minutes away, nothing typed under the lock is sent', async ({ page, hub, wire }) => {
    await lockByIdle(page, hub, wire)
    await page.keyboard.type('Typed under the lock')
    await page.keyboard.press('Enter')
    await giveItAMoment(page)
    await fixedBug('gap-1', async () => expect((await hub.messages()).filter(m => m.sender === 'user')).toEqual([]))
  })
  test('after five minutes away, a reload asks to unlock', async ({ page, hub, wire }) => {
    await lockByIdle(page, hub, wire)
    await page.reload()
    await fixedBug('gap-1', async () => {
      await expect(page.getByRole('button', { name: /^Unlock/ })).toBeVisible({ timeout: 2000 })
      await expect(page.getByText('Good morning, Ada.')).toHaveCount(0)
      // And unlocking works.
      await page.getByRole('button', { name: /^Unlock/ }).click()
      await expect(chat(page).getByText('Good morning, Ada.')).toBeVisible()
    })
  })
})

test('⌘K, a name and a quick Enter opens that topic', async ({ page, hub, wire }) => {
  await hub.agent('/agent/topics', { topics: [{ id: 'harbor', title: 'Harbor checkout', lane: 'you' }, { id: 'kite', title: 'Kite alerts', lane: 'agent' }] })
  await hub.say('kite', 'One'); await hub.say('harbor', 'Two')
  await open(page, wire)
  await page.keyboard.press('Meta+k'); await page.keyboard.type('kite'); await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/thread=kite/)
})

test('a session isn’t called ended while its multiplexer is silent, and one that comes back can be used', async ({ page, wire, sessions }) => {
  const list = (panes: any[], ok: boolean) => wire.push('panes', { panes, updated: new Date().toISOString(), providers: [{ name: 'Rex', ok, since: null, next_try: null }] })
  const all = sessions.panes.map(({ items, session, ...p }: any) => p)
  await open(page, wire, `/?pane=${encodeURIComponent(sessions.panes[0].id)}`)
  await expect(page.locator('#panes-title')).toContainText('Map tiles')
  await page.locator('#pane-prompt').fill('Half a thought')
  list([], false); await giveItAMoment(page)
  await expect(page.locator('#pane-ended')).toBeHidden()
  list([], true); await expect(page.locator('#pane-ended')).toBeVisible()
  list(all, true); await expect(page.locator('#pane-ended')).toBeHidden()
  await expect(page.locator('#pane-prompt')).toHaveValue('Half a thought')
  await expect(page.locator('#pane-prompt')).toBeEditable()
})

test('# with the keyboard: arrows and Enter pick, Esc closes, Enter then sends', async ({ page, hub, wire }) => {
  await hub.agent('/agent/topics', { topics: [{ id: 'harbor', title: 'Harbor checkout', lane: 'you' }, { id: 'kite', title: 'Kite alerts', lane: 'agent' }] })
  await hub.say('kite', 'Quiet hours are in.')
  await hub.say('harbor', 'The short checkout page is ready.')
  await open(page, wire, '/?thread=kite')
  await page.locator('#input').click()
  await page.keyboard.type('Like #')
  await expect(page.locator('#suggest [role=option]')).toHaveCount(1) // not the one being read
  await page.keyboard.press('Escape')
  await expect(page.locator('#suggest')).toBeHidden()
  await page.keyboard.type('harb')
  await page.keyboard.press('Enter')
  await expect(page.locator('#input')).toHaveValue('Like #Harbor checkout ')
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await hub.messages()).at(-1)).toMatchObject({ thread: 'kite', body: { text: 'Like #Harbor checkout ', refs: [{ id: 'harbor', title: 'Harbor checkout' }] } })
  await page.keyboard.type('#harbor')
  await page.keyboard.press('Enter')
  await expect(chat(page).getByText('The short checkout page is ready.')).toBeVisible()
  await expect(page.locator('#input')).toBeFocused()
  await expect(page.locator('#input')).toHaveValue('')
})
