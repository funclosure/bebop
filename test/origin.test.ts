// Only the app's own page may change something: which header combinations go on, and which don't.
import { test, expect, afterAll } from 'bun:test'
import { startHub } from './helpers'

const PUBLIC = 'https://hub.example.ts.net'
const LOGIN = 'ada@example.com'
const logs: string[] = []
const dev = startHub()                                                          // localhost, no logins
const tail = startHub({ allowedLogins: [LOGIN], log: m => logs.push(m) })       // behind tailscale serve, its address not known
const named = startHub({ allowedLogins: [LOGIN], publicOrigins: [PUBLIC] })     // HUB_PUBLIC_ORIGIN set
afterAll(() => Promise.all([dev, tail, named].map(x => x.hub.stop())))

const send = async (h: typeof dev, headers: Record<string, string>) =>
  (await h.user('/api/messages', { method: 'POST', headers, body: JSON.stringify({ kind: 'text', text: 'hi' }) })).status
/** What tailscale serve adds, over https. */
const serve = (host = 'hub.example.ts.net', proto: string | null = 'https') =>
  ({ host, 'x-forwarded-host': host, ...(proto ? { 'x-forwarded-proto': proto } : {}), 'x-forwarded-for': '100.64.0.1', 'tailscale-user-login': LOGIN })

test('the app through tailscale serve, whether or not the hub knows its address', async () => {
  for (const h of [tail, named]) {
    expect(await send(h, { ...serve(), origin: PUBLIC, 'sec-fetch-site': 'same-origin' })).toBe(201)
    expect(await send(h, { ...serve(), origin: PUBLIC })).toBe(201)                                        // an older browser
    expect(await send(h, { ...serve('hub.example.ts.net:8443'), origin: `${PUBLIC}:8443` })).toBe(201)     // serve on another port
    expect(await send(h, { ...serve('hub.example.ts.net:443'), origin: PUBLIC })).toBe(201)
    expect(await send(h, { ...serve('Hub.Example.ts.net'), origin: PUBLIC })).toBe(201)
    expect(await send(h, { ...serve('hub', null), origin: 'http://hub' })).toBe(201)                       // serve over http names no scheme
    expect(await send(h, { host: 'hub.example.ts.net', 'tailscale-user-login': LOGIN, origin: PUBLIC })).toBe(201) // only Host
    expect(await send(h, serve())).toBe(201)                                                               // no browser
  }
  // A proxy that hides the address the browser asked for: by the browser's word, or by HUB_PUBLIC_ORIGIN.
  const hidden = { 'tailscale-user-login': LOGIN, origin: PUBLIC }
  expect(await send(tail, { ...hidden, 'sec-fetch-site': 'same-origin' })).toBe(201)
  expect(await send(named, hidden)).toBe(201)
  expect(await send(tail, hidden)).toBe(403)
})

test('a hub on localhost, on any port and through a tunnel', async () => {
  const port = dev.hub.server.port
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, 'localhost:5173', 'localhost'])
    for (const extra of [{}, { 'sec-fetch-site': 'same-origin' }] as Record<string, string>[]) expect(await send(dev, { host, origin: `http://${host}`, ...extra })).toBe(201)
  expect(await send(dev, {})).toBe(201)
  expect(await send(dev, { 'sec-fetch-site': 'none' })).toBe(201)
})

test('another site is refused, a tool on another port of the same host too', async () => {
  const bad: Record<string, string>[] = [
    { origin: 'https://evil.test' }, { origin: 'https://evil.test', 'sec-fetch-site': 'cross-site' },
    { origin: `${PUBLIC}:8443`, 'sec-fetch-site': 'same-site' }, { origin: `${PUBLIC}:8443` }, // a tool's page
    { origin: 'http://hub.example.ts.net' },                                                   // the same name without TLS
    { origin: 'https://hub.example.ts.net.evil.test' }, { origin: 'https://evil.test/https://hub.example.ts.net' },
    { origin: 'https://other.example.ts.net', 'sec-fetch-site': 'same-site' },
    { origin: 'null' }, { origin: 'null', 'sec-fetch-site': 'cross-site' }, { origin: '' }, { origin: 'nonsense' },
    { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' },                     // a browser that leaves Origin out
  ]
  for (const h of [tail, named]) for (const b of bad) expect([b, await send(h, { ...serve(), ...b })]).toEqual([b, 403])
  const port = dev.hub.server.port
  for (const origin of [`http://localhost:${port! + 1}`, `http://127.0.0.1:${port}`, 'http://evil.test', 'null'])
    expect([origin, await send(dev, { host: `localhost:${port}`, origin })]).toEqual([origin, 403])
  // Said once per site, with what to do if it was the app after all.
  expect(logs.filter(l => l.includes('another site: https://evil.test ')).length).toBe(1)
  expect(logs.find(l => l.includes('https://evil.test '))).toContain('the app is at https://hub.example.ts.net; if that was the app, set HUB_PUBLIC_ORIGIN')
})

test('every route that changes something is covered, and reading and the agent are not', async () => {
  const evil = { ...serve(), origin: 'https://evil.test' }
  const count = () => (tail.hub.db.query('SELECT (SELECT COUNT(*) FROM messages) + (SELECT COUNT(*) FROM push_subs) + (SELECT COUNT(*) FROM files) AS n').get() as { n: number }).n
  const before = count()
  for (const path of ['/api/messages', '/api/upload', '/api/dictate', '/api/read', '/api/threads/kite/archive', '/api/threads/kite/unarchive', '/api/threads/kite/tools/board',
    '/api/threads/kite/board', '/api/projects/kite/tools/board', '/api/projects/kite/link', '/api/icon', '/api/timers/1', '/api/timers/1/cancel', '/api/panes/a/keys', '/api/panes/a/prompt',
    '/api/shells', '/api/push/subscribe', '/api/push/unsubscribe', '/api/auth/lock', '/api/auth/register/options', '/api/auth/login/verify', '/api/anything-new', '/files/x', '/'])
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const r = await tail.user(path, { method, headers: { ...evil, 'content-type': 'text/plain', 'x-hub-action': '1' }, body: '{}' })
      expect([method, path, r.status, (await r.json()).code]).toEqual([method, path, 403, 'other_site'])
    }
  expect(count()).toBe(before)
  expect((await tail.user('/api/threads', { headers: evil })).status).toBe(200) // no CORS headers, so that page can't read it
  expect((await tail.user('/api/threads', { headers: evil })).headers.get('access-control-allow-origin')).toBe(null)
  expect((await tail.agent('/agent/send', { method: 'POST', headers: { origin: 'https://evil.test' }, body: JSON.stringify({ kind: 'text', text: 'hi' }) })).status).toBe(201)
})
