import { expect, test } from 'bun:test'
import { join } from 'path'
const web = (f: string) => Bun.file(join(import.meta.dir, '../web', f)).text()

// WebKit hands a page that reloads for an update the modules it had preloaded: the new app.js with the old strings.js.
test('no module is preloaded', async () => {
  expect(await web('index.html')).not.toMatch(/<link[^>]+modulepreload/)
})

test('a number key answers a question, never a permission', async () => {
  const app = await web('app.js')
  expect(app).toContain("panes.dialog?.kind !== 'question'")
})
