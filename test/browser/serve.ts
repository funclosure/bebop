// One throwaway hub for a browser test, run by bun (the tests themselves run on node). Takes its
// options as JSON in argv, prints {url, token} and ends when its stdin closes, so a crashed test
// run never leaves a hub behind. BEBOP_REPO picks the checkout whose hub/ and web/ are tested.
import { join } from 'path'

const { repo, options } = JSON.parse(process.argv[2]) as { repo: string; options: any }

// The hub's own clock can be moved on ("5 minutes later") without waiting.
const realNow = Date.now.bind(Date)
let ahead = 0
Date.now = () => realNow() + ahead

const { createHub } = await import(join(repo, 'hub/server.ts'))
const hub = createHub({ port: 0, log: (s: string) => console.error(s), ...options })
console.log(JSON.stringify({ url: hub.url, token: hub.token }))

let buf = ''
process.stdin.on('data', d => {
  buf += d
  for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
    ahead += Number(buf.slice(0, i)) || 0
    console.log('ok')
  }
})
process.stdin.on('end', () => { hub.stop(); process.exit(0) })
