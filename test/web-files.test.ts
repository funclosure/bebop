// The web app has no build step, so nothing else checks these: every file parses, and every module
// the app loads is in the service worker's offline list. (How the app behaves: test/browser/.)
import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'fs'
import { dirname, join, relative } from 'path'

const WEB = join(import.meta.dir, '..', 'web')
const parser = new Bun.Transpiler({ loader: 'js' })
const files = readdirSync(WEB).filter(f => f.endsWith('.js'))

test.each(files)('%s parses', f => {
  expect(() => parser.transformSync(readFileSync(join(WEB, f), 'utf8'))).not.toThrow()
})

test('every module the app loads is in the offline list, and every file in the list exists', () => {
  const list = /const SHELL = \[([^\]]*)\]/.exec(readFileSync(join(WEB, 'sw.js'), 'utf8'))![1]
  const offline = [...list.matchAll(/'([^']+)'/g)].map(m => m[1])
  const loaded = new Set<string>(), todo = ['app.js']
  for (let f; (f = todo.pop());) {
    if (loaded.has(f)) continue
    loaded.add(f)
    for (const i of parser.scanImports(readFileSync(join(WEB, f), 'utf8'))) {
      if (i.path.startsWith('.')) todo.push(relative(WEB, join(WEB, dirname(f), i.path)))
    }
  }
  expect(loaded.size).toBeGreaterThan(5) // the imports were really read
  expect([...loaded].filter(f => !offline.includes(f))).toEqual([])
  // './' and the manifest are made by the hub.
  expect(offline.filter(f => f !== './' && f !== 'manifest.webmanifest' && !existsSync(join(WEB, f)))).toEqual([])
})
