import { test, expect } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

// Every route the hub serves is in SPEC.md's route table, and the table names no route the hub
// lacks. The routes are read from the code's own strings and patterns, after Bun has parsed it
// (so comments, quotes, spacing and line breaks don't matter).
const root = join(import.meta.dir, '..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')

const PREFIX = /^\/(api|agent|peer|files)\//
/** `:id`, `:key`… → `:x`: the table's names for the parts are its own. */
const plain = (path: string) => path.replace(/:\w+/g, ':x')

/** The source of a route pattern → the paths it matches: `^\/api\/threads\/([^/]+)\/(archive|unarchive)$` → two. */
function pathsOf(pattern: string): string[] {
  let paths = [pattern.replace(/^\^/, '').replace(/\$$/, '').replaceAll('\\/', '/')
    .replace(/\[(?:\\.|[^\]\\])*\](?:[+*?]|\{[\d,]+\})?/g, ':x').replace(/\\[dw](?:[+*?]|\{[\d,]+\})?/g, ':x')]
  // Groups from the inside out: (a|b) is each of them, (…)? is also nothing.
  for (let m; (m = /\((?:\?:|\?<\w+>)?([^()]*)\)(\?)?/.exec(paths.join('\n'))); ) {
    const [whole, inner, optional] = m
    paths = paths.flatMap(p => p.includes(whole) ? [...inner.split('|'), ...(optional ? [''] : [])].map(o => p.replace(whole, () => o)) : [p])
  }
  return paths
}

/** The routes a source file answers. */
function routesIn(source: string): Set<string> {
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(source)
  const found = new Set<string>()
  for (const [, , s] of js.matchAll(/(["'`])(\/[^"'`\s\\]*)\1/g)) if (PREFIX.test(s) && !s.endsWith('/')) found.add(s)
  // A page of its own, compared with the path: "/", "/index.html", "/manifest.webmanifest".
  for (const [, , s] of js.matchAll(/\bpath\s*===?\s*(["'`])(\/[^"'`]*)\1/g)) found.add(s)
  for (const [, s] of js.matchAll(/\/(\^\\\/(?:api|agent|peer|files)\\\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n[])*)\/[a-z]*/g)) for (const p of pathsOf(s)) found.add(plain(p))
  return found
}

/** The table's rows: `| METHOD | `path` | who | … |`, however they are spaced. */
function table(): { method: string; path: string; who: string }[] {
  return read('SPEC.md').split('\n').flatMap(line => {
    const m = /^\s*\|\s*((?:GET|POST|PUT|PATCH|DELETE|HEAD)(?:\s*,\s*[A-Z]+)*)\s*\|\s*`([^`]+)`\s*\|\s*([^|]*?)\s*\|/.exec(line)
    return m ? m[1].split(',').map(x => ({ method: x.trim(), path: plain(m[2]), who: m[3] })) : []
  })
}

const served = new Set([...routesIn(read('hub/server.ts')), ...routesIn(read('hub/lock.ts'))])

test('every route the hub serves is in the route table of SPEC.md', () => {
  expect(served.size).toBeGreaterThan(80) // the reading itself still works
  const listed = new Set(table().map(r => r.path))
  expect([...served].filter(p => !listed.has(p)).sort()).toEqual([])
})

test('a method the code names beside a path is in the table too', () => {
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(read('hub/server.ts'))
  const named = [...js.matchAll(/\bmethod\s*===?\s*["'`]([A-Z]+)["'`]\s*&&\s*path\s*===?\s*["'`](\/[^"'`]*)["'`]/g)].map(m => `${m[1]} ${m[2]}`)
  expect(named.length).toBeGreaterThan(40)
  const listed = new Set(table().map(r => `${r.method} ${r.path}`))
  expect(named.filter(r => !listed.has(r))).toEqual([])
})

test('the route table names no route the hub lacks, none twice, and says who may call each', () => {
  const rows = table()
  // Served as files or drawn, not by a comparison in the code: the app's files and its icon.
  expect(rows.map(r => r.path).filter(p => !served.has(p) && !['/*', '/icons/:x'].includes(p))).toEqual([])
  const keys = rows.map(r => `${r.method} ${r.path}`)
  expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([])
  for (const r of rows) {
    const ok = r.path.startsWith('/agent/') ? ['agent'] : r.path.startsWith('/peer/') ? ['peer'] : ['user', 'login', 'action']
    expect(ok, r.path).toContain(r.who)
  }
})

test('a route is found however the code is written', () => {
  expect([...routesIn(`
    // '/api/in-a-comment'
    if (path
        ===   '/api/one') {}
    if ("/agent/two" === path) {}
    if (path.startsWith('/api/')) {}
    const a = /^\\/api\\/things\\/([^/]{1,200})\\/(open|close)$/.exec(path)
    const b = /^\\/api\\/timers\\/(\\d{1,12})(?:\\/(cancel|skip))?$/.exec(path)
  `)].sort()).toEqual(['/agent/two', '/api/one', '/api/things/:x/close', '/api/things/:x/open', '/api/timers/:x', '/api/timers/:x/cancel', '/api/timers/:x/skip'])
})
