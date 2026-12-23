// Which site a request comes from. The browser adds the owner's identity (tailscale serve's login
// header, the unlock cookie) to every request to the hub, whichever page sent it, so anything that
// changes something must come from the app's own page: scheme, host and port all the same. "Same
// site" isn't enough: a tool on another port of this machine is that too.

const originOf = (s: string) => { try { const o = new URL(s).origin; return o === 'null' ? null : o } catch { return null } }
const first = (s: string | null) => s?.split(',')[0].trim() || null

/** Where the app is, as far as this request tells: the host the browser asked for (a page can't set
 *  Host or X-Forwarded-Host), with the scheme the proxy names, or either one when none is named. */
export function expectedOrigins(req: Request): string[] {
  const hosts = [first(req.headers.get('x-forwarded-host')), first(req.headers.get('host'))].filter(h => h != null)
  const proto = first(req.headers.get('x-forwarded-proto'))?.toLowerCase()
  const schemes = proto === 'https' || proto === 'http' ? [proto] : ['http', 'https']
  return [...new Set(hosts.flatMap(h => schemes.map(s => originOf(`${s}://${h}`))).filter(o => o != null))]
}

/**
 * The site a request that changes something wrongly comes from, or null when it may go on: it's from
 * the app's own page, or from no browser at all (no Origin: curl, a script). `own` = HUB_PUBLIC_ORIGIN.
 */
export function foreignSite(req: Request, own: string[] = []): string | null {
  if (req.method === 'GET' || req.method === 'HEAD') return null
  // The browser's own word that page and address are the same origin; a page can't set or change it.
  const site = req.headers.get('sec-fetch-site')
  if (site === 'same-origin') return null
  const origin = req.headers.get('origin')
  if (origin == null) return site === 'cross-site' || site === 'same-site' ? site : null
  const from = originOf(origin)
  if (from && (own.includes(from) || expectedOrigins(req).includes(from))) return null
  return from ?? 'null' // a sandboxed page or a file says "null"
}
