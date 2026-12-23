// "#" in the message box on the phone (WebKit): find a topic, open it, or name it in a sentence.
import { chat, composer, expect, open, sendButton, test, topicName } from './app'
import type { Page } from '@playwright/test'

test.beforeEach(async ({ hub }) => {
  await hub.agent('/agent/topics', { topics: [
    { id: 'harbor', title: 'Harbor checkout: one page instead of three, with the saved cards first', project: 'Harbor', lane: 'you' },
    { id: 'kite', title: 'Kite alerts', project: 'Kite', lane: 'agent' },
    { id: 'zh', title: '海港結帳頁面', project: 'Harbor', lane: 'agent' },
  ] })
  await hub.say('harbor', 'The short checkout page is ready.')
  await hub.say('kite', 'Quiet hours are in.')
  await hub.say('zh', '頁面好了。')
})
const HARBOR = 'Harbor checkout: one page instead of three, with the saved cards first'
const SHORT = 'Harbor checkout: one page instead of…'
const rows = (page: Page) => page.locator('#suggest [role=option]')
const type = async (page: Page, text: string) => { await composer(page).click(); await page.keyboard.type(text) }
const focused = (page: Page) => page.evaluate(() => document.activeElement?.id)

test('# first: a tap opens the topic, the box is empty and keeps the keyboard', async ({ page, wire, pageErrors }) => {
  await open(page, wire)
  await type(page, '#')
  await expect(rows(page)).toHaveCount(3)
  const box = (await rows(page).first().boundingBox())!
  expect(box.height).toBeGreaterThanOrEqual(44)
  expect((await page.locator('#suggest').boundingBox())!.y + (await page.locator('#suggest').boundingBox())!.height).toBeLessThanOrEqual((await composer(page).boundingBox())!.y)
  await page.keyboard.type('harbor che')
  await expect(rows(page)).toHaveCount(1)
  await rows(page).first().tap()
  await expect(topicName(page)).toHaveText(HARBOR)
  await expect(chat(page).getByText('The short checkout page is ready.')).toBeVisible()
  await expect(composer(page)).toHaveValue('')
  expect(await focused(page)).toBe('input')
  await page.keyboard.type('Looks good')
  await expect(composer(page)).toHaveValue('Looks good')
  expect(pageErrors).toEqual([])
})

test('# first, before words and a file: they come along, after that topic’s own draft', async ({ page, wire }) => {
  await open(page, wire, '/?thread=kite')
  await composer(page).fill('Half a thought')
  await page.goto('/')
  await page.locator('#file-input').setInputFiles({ name: 'map.txt', mimeType: 'text/plain', buffer: Buffer.from('map') })
  await expect(page.locator('#attachments').getByText('map.txt').first()).toBeVisible()
  await composer(page).fill('make them quieter')
  await composer(page).evaluate((i: HTMLTextAreaElement) => { i.focus(); i.setSelectionRange(0, 0) })
  await page.keyboard.type('#kite')
  // The caret stands before "make": only what's typed so far is looked for.
  await rows(page).first().tap()
  await expect(topicName(page)).toHaveText('Kite alerts')
  await expect(composer(page)).toHaveValue('Half a thought\nmake them quieter')
  await expect(page.locator('#attachments').getByText('map.txt').first()).toBeVisible()
})

test('# in a sentence names the topic: nothing moves, and the agent learns which one', async ({ page, hub, wire }) => {
  await open(page, wire)
  await type(page, 'Same colours as #harbor')
  await rows(page).first().tap()
  await expect(composer(page)).toHaveValue(`Same colours as #${SHORT} `)
  expect(await focused(page)).toBe('input')
  await page.keyboard.type('a bit darker')
  await expect(page.locator('#suggest')).toBeHidden()
  await page.reload() // the draft keeps which topic it was
  await expect(composer(page)).toHaveValue(`Same colours as #${SHORT} a bit darker`)
  await sendButton(page).click()
  await expect(chat(page).getByText('Sending…')).toHaveCount(0)
  await expect.poll(async () => (await hub.messages()).at(-1)).toMatchObject({ thread: null, body: { refs: [{ id: 'harbor', title: SHORT }] } })
  await chat(page).getByRole('button', { name: `#${SHORT}` }).tap()
  await expect(topicName(page)).toHaveText(HARBOR)
  // The next message starts clean.
  await composer(page).fill(`#${HARBOR}`)
  await sendButton(page).click()
  await expect.poll(async () => (await hub.messages()).at(-1)!.body).toEqual({ text: `#${HARBOR}` })
})

test('two topics with one short name: each link opens its own, whichever was picked first', async ({ page, hub, wire }) => {
  const twin = 'Harbor checkout: one page instead of three, for members'
  await hub.agent('/agent/topics', { topics: [{ id: 'harbor', title: HARBOR, project: 'Harbor', lane: 'you' }, { id: 'members', title: twin, project: 'Harbor', lane: 'you' }] })
  await hub.say('members', 'Members have their own page.')
  await open(page, wire)
  await type(page, 'Not #saved')
  await rows(page).first().tap()
  await composer(page).evaluate((i: HTMLTextAreaElement) => i.setSelectionRange(0, 0))
  await page.keyboard.type('Like #members')
  await rows(page).first().tap()
  await expect(composer(page)).toHaveValue(`Like #${twin} Not #${SHORT} `)
  await sendButton(page).click()
  await expect.poll(async () => (await hub.messages()).at(-1)!.body.refs).toEqual([{ id: 'members', title: twin }, { id: 'harbor', title: SHORT }])
  await chat(page).getByRole('button', { name: `#${twin}` }).tap()
  await expect(topicName(page)).toHaveText(twin)
})

test('a closed topic: not for a bare #, after the open ones when looked for, and marked', async ({ page, hub, wire }) => {
  await hub.agent('/agent/topics', { topics: [{ id: 'harbor', title: HARBOR, project: 'Harbor', lane: 'you' }, { id: 'zh', title: '海港結帳頁面', project: 'Harbor', lane: 'agent' }] })
  await hub.say('kite', 'One more thing.') // the latest, but its task is done
  await open(page, wire)
  await type(page, '#')
  await expect(rows(page)).toHaveCount(2)
  await expect(page.locator('#suggest').getByText('Kite alerts')).toHaveCount(0)
  await page.keyboard.type('kite')
  await expect(rows(page)).toHaveText(/Kite alerts.*closed/)
})

test('a heading, a number and a link stay text, and a name taken out again isn’t sent', async ({ page, hub, wire }) => {
  await open(page, wire)
  for (const t of ['# Harbor', '#1', 'https://kite.example/#kite', 'nothing like #zebra']) {
    await composer(page).fill('')
    await type(page, t)
    await expect(page.locator('#suggest')).toBeHidden()
  }
  await composer(page).fill('')
  await type(page, 'About #kite')
  await rows(page).first().tap()
  await composer(page).fill('About nothing')
  await sendButton(page).click()
  await expect.poll(async () => (await hub.messages()).at(-1)!.body).toEqual({ text: 'About nothing' })
})

test('Chinese: no list while a word is being composed; the topic is found once it stands', async ({ page, wire }) => {
  await open(page, wire)
  await composer(page).click()
  const compose = (type: string, value: string) => composer(page).evaluate((i: HTMLTextAreaElement, [type, value]) => {
    i.value = value; i.setSelectionRange(value.length, value.length)
    i.dispatchEvent(new CompositionEvent(type, { bubbles: true }))
    i.dispatchEvent(new InputEvent('input', { bubbles: true }))
  }, [type, value])
  await compose('compositionstart', '看看#hai')
  await expect(page.locator('#suggest')).toBeHidden()
  await compose('compositionend', '看看#海港')
  await expect(rows(page)).toHaveCount(1)
  await rows(page).first().tap()
  await expect(composer(page)).toHaveValue('看看#海港結帳頁面 ')
})
