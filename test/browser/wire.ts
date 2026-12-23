// The line between the browser and the hub: a small proxy the tests can slow down, cut or hold.
// It sits outside the browser, so it works the same in WebKit and Chromium, for the event stream,
// uploads and the service worker's own requests.
import { createServer, request, type IncomingMessage, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'

export type Match = { method?: string; path: string | RegExp; query?: Record<string, string> }
type Answer = { status?: number; type?: string; body: string }
type Rule = { match: Match; before?: (req: IncomingMessage) => Promise<void>; fail?: number | 'network'; answer?: (req: IncomingMessage, url: URL, body: string) => Answer | null | Promise<Answer | null>; rewrite?: (text: string) => string }

const matches = (m: Match, req: IncomingMessage, url: URL) =>
  (!m.method || m.method === req.method) &&
  (typeof m.path === 'string' ? m.path === url.pathname : m.path.test(url.pathname)) &&
  Object.entries(m.query ?? {}).every(([k, v]) => url.searchParams.get(k) === v)

export class Wire {
  origin = ''
  hubUrl = ''
  /** Every request that came through, in order. */
  seen: { method: string; path: string; query: URLSearchParams }[] = []
  private rules: Rule[] = []
  private streams = new Set<ServerResponse>()
  private streamDown = false
  private server = createServer((req, res) => { this.handle(req, res).catch(() => res.destroy()) })

  async start() {
    await new Promise<void>(r => this.server.listen(0, '127.0.0.1', r))
    this.origin = `http://localhost:${(this.server.address() as AddressInfo).port}`
  }
  stop() { this.server.close(); this.server.closeAllConnections() }

  private add(rule: Rule) {
    this.rules.unshift(rule) // the newest rule wins
    return () => { this.rules = this.rules.filter(r => r !== rule) }
  }
  /** Each matching request waits this long before it goes on. Returns: undo. */
  delay(match: Match, ms: number) { return this.add({ match, before: () => new Promise(r => setTimeout(r, ms)) }) }
  /** Matching requests wait until release(). `arrived` resolves when the first one is waiting. */
  hold(match: Match) {
    let release!: () => void, came!: () => void
    const open = new Promise<void>(r => { release = r })
    const arrived = new Promise<void>(r => { came = r })
    const undo = this.add({ match, before: () => { came(); return open } })
    return { arrived, release: () => { undo(); release() } }
  }
  /** Matching requests fail: with a status, or as if the network were gone. Returns: undo. */
  fail(match: Match, how: number | 'network' = 'network') { return this.add({ match, fail: how }) }
  /** Answers in the hub's place; null lets the request through. */
  answer(match: Match, answer: Rule['answer']) { return this.add({ match, answer }) }
  /** Changes the hub's answer (text only). */
  rewrite(match: Match, rewrite: (text: string) => string) { return this.add({ match, rewrite }) }
  count(match: Match) { return this.seen.filter(r => matches(match, { method: r.method } as IncomingMessage, Object.assign(new URL('http://x' + r.path), { search: r.query.toString() }))).length }

  /** Cuts the live event stream; the browser can't reopen it until streamUp(). */
  cutStream() { this.streamDown = true; for (const s of this.streams) s.destroy() }
  streamUp() { this.streamDown = false }
  get streamsOpen() { return this.streams.size }
  /** An extra event on the live stream, as if from the hub. */
  push(event: string, data: unknown) { for (const s of this.streams) s.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, 'http://hub')
    this.seen.push({ method: req.method!, path: url.pathname, query: url.searchParams })
    const isStream = url.pathname === '/api/events'
    if (isStream && this.streamDown) return void res.destroy()
    const rule = this.rules.find(r => matches(r.match, req, url))
    if (rule?.before) await rule.before(req)
    if (rule?.fail === 'network') return void res.destroy()
    if (rule?.fail) { req.resume(); return void res.writeHead(rule.fail, { 'content-type': 'application/json', connection: 'close' }).end('{"error":"made to fail"}') }
    if (rule?.answer) {
      const chunks: Buffer[] = []
      if (req.method !== 'GET') for await (const c of req) chunks.push(c)
      const a = await rule.answer(req, url, Buffer.concat(chunks).toString())
      if (a) return void res.writeHead(a.status ?? 200, { 'content-type': a.type ?? 'application/json', connection: 'close' }).end(a.body)
    }
    const asked = { ...req.headers }
    if (rule?.rewrite) { delete asked['accept-encoding']; delete asked['if-none-match'] } // the whole text, to change it
    const up = request(this.hubUrl + req.url, { method: req.method, headers: asked }, async from => {
      const headers = { ...from.headers, connection: 'close' }
      if (rule?.rewrite) {
        let text = ''
        for await (const c of from.setEncoding('utf8')) text += c
        delete headers['content-length']
        delete headers.etag // it named the hub's text, not this one
        return void res.writeHead(from.statusCode!, headers).end(rule.rewrite(text))
      }
      res.writeHead(from.statusCode!, headers)
      if (isStream && from.statusCode === 200) {
        this.streams.add(res)
        res.write('retry: 200\n\n') // reopen fast: a browser's own pause is 3 s
      }
      from.on('error', () => res.destroy())
      from.pipe(res)
    })
    up.on('error', () => res.destroy())
    res.on('close', () => { this.streams.delete(res); up.destroy() })
    req.pipe(up)
  }
}
