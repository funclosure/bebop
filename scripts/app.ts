// What the phone gets. bun run app [status | publish [folder] | back | direct]
// A folder: another checkout's web/, for example the version in use now, so there is something to go back to.
import { join, resolve } from 'path'
import { publish, goBack, unpublish, published } from '../hub/published'

const dataDir = process.env.HUB_DATA_DIR ?? join(import.meta.dir, '..', 'data'), web = join(import.meta.dir, '..', 'web')
const how = 'Close and reopen the app to get it.'
try {
  switch (process.argv[2] ?? 'status') {
    case 'publish': { const r = publish(dataDir, process.argv[3] ? resolve(process.argv[3]) : web); console.log(r.before === r.name ? `${r.name} is published already.` : `Published ${r.name}${r.before ? ` (before: ${r.before}; bun run app back returns to it)` : ''}. ${how}`); break }
    case 'back': { const r = goBack(dataDir); console.log(`Back to ${r.name}${r.from ? ` from ${r.from}` : ''}. ${how}`); break }
    case 'direct': unpublish(dataDir); console.log(`The hub serves web/ itself again: a saved file is live at once. ${how}`); break
    case 'status': { const p = published(dataDir); console.log(p.current ? `Published: ${p.current}, ${new Date(p.at!).toLocaleString()}${p.history.length ? `. Before it: ${[...p.history].reverse().join(', ')}` : ''}` : 'Nothing published: the hub serves web/ itself.'); break }
    default: console.error('bun run app [status | publish | back | direct]'); process.exit(2)
  }
} catch (e) { console.error((e as Error).message); process.exit(1) }
