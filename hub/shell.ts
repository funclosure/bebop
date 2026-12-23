// How the app's own files go to the browser: small and only when they changed. The browser asks
// every time (no-cache), so a new version shows at once; what it already has is answered with a
// 304 and no body. The tag is made from the content, never from a file's time, so a changed file
// is never taken for the old one.
const TEXT = /^(text\/|image\/svg|application\/(javascript|json|manifest))/
const MIN_GZIP = 1024
const zipped = new Map<string, { tag: string; body: Uint8Array<ArrayBuffer> }>() // by path: the newest version only

const has = (list: string | null, tag: string) => !!list && list.split(',').some(t => t.trim().replace(/^W\//, '') === tag || t.trim() === '*')
const takesGzip = (accept: string | null) => /(^|[,\s])gzip\s*(;\s*q=(1|0?\.0*[1-9])[\d.]*\s*)?(,|$)/i.test(accept ?? '')

export function shellResponse(req: Request, path: string, content: string | Uint8Array, type: string, extra: Record<string, string> = {}): Response {
  const raw = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content)
  // The extra headers are part of the tag: a browser keeps its old policy on a 304, so a changed one needs the whole answer.
  const tag = `"${Bun.hash(raw, Bun.hash(JSON.stringify([type, extra])) as bigint).toString(36)}"`
  // Weak: the same tag for the plain and the compressed body.
  const headers: Record<string, string> = { ...extra, 'cache-control': 'no-cache', etag: `W/${tag}`, vary: 'accept-encoding' }
  if (has(req.headers.get('if-none-match'), tag)) return new Response(null, { status: 304, headers })
  headers['content-type'] = type
  if (raw.length < MIN_GZIP || !TEXT.test(type) || !takesGzip(req.headers.get('accept-encoding'))) return new Response(raw, { headers })
  let z = zipped.get(path)
  if (z?.tag !== tag) zipped.set(path, z = { tag, body: Bun.gzipSync(raw, { level: 9 }) })
  return new Response(z.body, { headers: { ...headers, 'content-encoding': 'gzip' } })
}

/** A long answer, made small for a phone on mobile data. `res` may be on its way still. */
export async function squeezed(req: Request, res: Response | Promise<Response>): Promise<Response> {
  const r = await res
  if (r.status !== 200 || !takesGzip(req.headers.get('accept-encoding'))) return r
  const body = new Uint8Array(await r.arrayBuffer()), headers = new Headers(r.headers)
  headers.set('vary', 'accept-encoding')
  if (body.length < MIN_GZIP) return new Response(body, { headers })
  headers.set('content-encoding', 'gzip')
  return new Response(Bun.gzipSync(body, { level: 5 }), { headers })
}
