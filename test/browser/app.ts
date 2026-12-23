// What every browser test starts from: a hub of its own, the wire to it, and small helpers that
// speak in what the user sees and does. See README.md, "Tests".
import { test as base, expect, type Page, type Locator } from '@playwright/test'
import { spawn } from 'child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { createInterface } from 'readline'
import { FakeSessions } from './sessions'
import { Wire } from './wire'

export { expect }
export const REPO = resolve(process.env.BEBOP_REPO || join(import.meta.dirname, '../..'))

export type Hub = {
  dataDir: string
  /** POST as the agent, or GET without a body. */
  agent: (path: string, body?: unknown) => Promise<any>
  /** The agent says something; returns the message id. */
  say: (thread: string | null, text: string, more?: object) => Promise<number>
  /** The conversation as the hub has it, oldest first. */
  messages: () => Promise<any[]>
  upload: (name: string, type: string, data: Uint8Array) => Promise<any>
  /** Moves the hub's clock on. */
  later: (ms: number) => Promise<void>
}

async function startHub(options: object, wire: Wire): Promise<Hub & { stop: () => Promise<void> }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'bebop-browser-'))
  // One side tool, on an origin the tests answer for themselves. Topics only get it when a test asks.
  if ('tool' in options) {
    mkdirSync(join(dataDir, 'sketch'))
    writeFileSync(join(dataDir, 'sketch/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    writeFileSync(join(dataDir, 'sketch/bebop-tool.json'), JSON.stringify({ bebop: 1, id: 'sketch', name: 'Sketch', version: '0.1.0', icon: 'icon.svg', frame: { url: '/t/{instance}', link: '/t/{instance}' }, ref: ['n'] }))
    writeFileSync(join(dataDir, 'tools.json'), JSON.stringify([{ source: './sketch', origin: options.tool }]))
  }
  // Nothing of this machine's own setup reaches it: no HUB_* settings, terminals, usage or Claude folder.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(HUB_|CLAUDE)/.test(k)))
  const child = spawn('bun', [join(import.meta.dirname, 'serve.ts'), JSON.stringify({ repo: REPO, options: {
    dataDir, agentName: 'Faye', userName: 'Ada', herdrSocket: '/nonexistent/herdr.sock', iconRoots: [dataDir], usageDir: dataDir,
    checkout: { dir: dataDir }, publicOrigins: [wire.origin], ...options,
  } })], { env: { ...env, HUB_REX_BIN: 'off', HUB_HERDR_SOCKET: '/nonexistent/herdr.sock', CLAUDE_CONFIG_DIR: dataDir }, stdio: ['pipe', 'pipe', 'pipe'] })
  let errors = ''
  child.stderr.on('data', d => { errors += d })
  const exited = new Promise<void>(r => child.on('exit', () => r()))
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const first = await lines.next()
  if (first.done) throw new Error(`the hub did not start:\n${errors}`)
  const { url, token } = JSON.parse(first.value)
  wire.hubUrl = url
  const call = async (path: string, init?: RequestInit) => {
    const r = await fetch(url + path, init)
    if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`)
    return r.json()
  }
  const auth = { authorization: `Bearer ${token}` }
  const agent = (path: string, body?: unknown) => call(path, body === undefined ? { headers: auth } : { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return {
    dataDir, agent,
    say: async (thread, text, more = {}) => (await agent('/agent/send', { kind: 'text', text, thread, ...more })).id,
    messages: async () => (await agent('/agent/history?limit=200') as any[]).sort((a, b) => a.id - b.id),
    upload: async (name, type, data) => {
      const fd = new FormData()
      fd.append('file', new File([data as BlobPart], name, { type }))
      return (await call('/agent/upload', { method: 'POST', headers: auth, body: fd }))[0]
    },
    later: async ms => { child.stdin.write(`${ms}\n`); await lines.next() },
    stop: async () => { child.stdin.end(); await exited; rmSync(dataDir, { recursive: true, force: true }) },
  }
}

type Fixtures = {
  /** Extra createHub() options: test.use({ hubOptions: { … } }). */
  hubOptions: object
  wire: Wire
  hub: Hub
  /** Three made-up sessions; the app has none unless a test asks for this. */
  sessions: FakeSessions
  /** Errors the page threw. */
  pageErrors: string[]
}
export const test = base.extend<Fixtures>({
  hubOptions: [{}, { option: true }],
  wire: async ({}, use) => { const w = new Wire(); await w.start(); await use(w); w.stop() },
  hub: async ({ hubOptions, wire }, use) => { const h = await startHub(hubOptions, wire); await use(h); await h.stop() },
  sessions: async ({ wire }, use) => { await use(new FakeSessions(wire)) },
  baseURL: async ({ wire }, use) => { await use(wire.origin) },
  pageErrors: async ({}, use) => { await use([]) },
  context: async ({ context, wire }, use) => {
    // Nothing leaves this machine.
    await context.route(u => /^https?:$/.test(u.protocol) && !['localhost', '127.0.0.1'].includes(u.hostname), r => r.abort())
    await context.addInitScript(fakeVisibility)
    void wire
    await use(context)
  },
  page: async ({ page, hub, pageErrors }, use) => {
    void hub // the hub is up before the page opens
    page.on('pageerror', e => pageErrors.push(e.message))
    await use(page)
  },
})

// ---------- found and fixed ----------
/** A check for a bug the review of 22 December found, by its finding's id. It has to hold. */
export async function fixedBug(ids: string, check: () => Promise<unknown>) {
  test.info().annotations.push({ type: 'fixed', description: ids })
  await check()
}

// ---------- the app, as the user sees it ----------
export const chat = (page: Page) => page.locator('#messages')
export const composer = (page: Page) => page.locator('#input')
export const sendButton = (page: Page) => page.getByRole('button', { name: 'Send', exact: true })
/** The topic named above the conversation. */
export const topicName = (page: Page) => page.locator('header .topic-bar:visible .tb-row:not(.leaving) .tb-title')

/** Opens the app and waits until its messages show and the live stream is open. */
export async function open(page: Page, wire: Wire, path = '/') {
  await page.goto(path)
  await expect(page.locator('#messages .msg, #empty:not([hidden])').first()).toBeAttached()
  await expect.poll(() => wire.streamsOpen, { message: 'the live stream is open' }).toBeGreaterThan(0)
}
export async function send(page: Page, text: string) {
  await composer(page).fill(text)
  await sendButton(page).click()
}
/** Picks a topic by its title: from the topics sheet on the phone, from the sidebar on the Mac. */
export async function pickTopic(page: Page, title: string) {
  if (await page.locator('#title-btn').isVisible() && !await page.locator('#side').isVisible()) await page.locator('#title-btn').click()
  await page.locator('#topics-sheet, #side').getByText(title, { exact: true }).filter({ visible: true }).first().click()
}
export async function openSession(page: Page, title: string) {
  // From a session: "Switch session" over its screen. From anywhere else: the Sessions button.
  const inSession = await page.locator('#pane-fleet').isVisible()
  await (inSession ? page.locator('#pane-fleet') : page.getByRole('button', { name: 'Sessions', exact: true })).click()
  await page.locator(inSession ? '#pane-pick-list' : '#pane-list').getByRole('button', { name: new RegExp(`^${title}`) }).click()
  await expect(page.locator('#panes-title')).toContainText(title)
}

/** Resolves once nothing on the page has moved the list or changed its height for a moment. */
export function settled(page: Page, quietMs = 250) {
  return page.evaluate(quiet => new Promise<void>(done => {
    const list = document.getElementById('list')!
    let last = '', since = performance.now()
    const look = () => {
      const now = `${list.scrollTop}|${list.scrollHeight}|${list.clientHeight}`
      if (now !== last) { last = now; since = performance.now() }
      if (performance.now() - since >= quiet) done(); else requestAnimationFrame(look)
    }
    look()
  }), quietMs)
}
/** Pixels between what shows and the end of the conversation. */
export const belowTheFold = (page: Page) => page.locator('#list').evaluate(l => Math.round(l.scrollHeight - l.scrollTop - l.clientHeight))

// Headless pages are always "visible": leave() and comeBack() stand in for switching apps.
function fakeVisibility() {
  let away = false
  Object.defineProperty(document, 'hidden', { get: () => away, configurable: true })
  Object.defineProperty(document, 'visibilityState', { get: () => (away ? 'hidden' : 'visible'), configurable: true })
  ;(window as any).__away = (v: boolean) => { away = v; document.dispatchEvent(new Event('visibilitychange')) }
}
export const leave = (page: Page) => page.evaluate(() => (window as any).__away(true))
export const comeBack = (page: Page) => page.evaluate(() => (window as any).__away(false))

/** Really on screen: inside the window and not covered by anything. */
export const inSight = (l: Locator) => l.evaluate(el => {
  const r = el.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
  return !!hit && (el.contains(hit) || hit.contains(el))
})
/** What the service worker tells the app when a notification is tapped. */
export const tapNotification = (page: Page, thread: string, id: number) => page.evaluate(data =>
  navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data })), { type: 'open', thread, id })
/** A made-up microphone and recorder: real enough for the level meter, the same in every browser. */
export const fakeRecorder = (page: Page) => page.addInitScript(() => {
  const mic = async () => new AudioContext().createMediaStreamDestination().stream
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: mic, addEventListener() {} }, configurable: true })
  ;(window as any).MediaRecorder = class extends EventTarget {
    static isTypeSupported = (t: string) => t === 'audio/mp4'
    state = 'inactive'; mimeType = 'audio/mp4'; ondataavailable: any; onstop: any
    constructor(public stream: MediaStream) { super() }
    start() { this.state = 'recording' }
    stop() {
      this.state = 'inactive'
      setTimeout(() => { this.ondataavailable?.({ data: new Blob(['made-up audio'], { type: 'audio/mp4' }) }); this.onstop?.() })
    }
  }
})
/** For checks that nothing happens: gives it this long to happen. */
export const giveItAMoment = (page: Page, ms = 700) => page.waitForTimeout(ms)
