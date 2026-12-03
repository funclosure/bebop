// Sessions as chat: what the session's screen says that its transcript doesn't yet.
// Pure (no DOM), shared by the app and its tests.

// Claude Code's working line, just above its prompt box while it works: a spinner glyph, a verb
// ("Burrowing…", "Running PostToolUse hooks…") and, in brackets, how long and how many tokens
// ("1m 48s · ↓ 9.7k tokens · esc to interrupt").
const SPIN = /^\s*[·✢✳✶✻✽✺✹*]\s+([^\s(][^(]*?…)\s*(?:\(([^)]*)\))?\s*$/u

/**
 * The working line near the bottom of a session's screen (plain text, no escapes), as
 * `{ verb, detail }` ("Burrowing…", "1m 48s · ↓ 9.7k tokens"; "esc to interrupt" left out),
 * or null when there is none in the last `within` lines.
 */
export function workingLine(text, within = 14) {
  const lines = String(text ?? '').split('\n')
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - within); i--) {
    const m = SPIN.exec(lines[i])
    if (!m) continue
    const detail = (m[2] ?? '').split('·').map(s => s.trim()).filter(s => s && !/^esc to /i.test(s)).join(' · ')
    return { verb: m[1].trim(), detail }
  }
  return null
}

// A prompt sent from Bebop with pictures ends with one "Picture: <path>" line per picture, the
// path to the hub's copy (…/files/<id><ext>; ids are 16 url-safe characters). The chat shows
// those as pictures: `{ text, pictures: [id] }`, the text without them.
const PICTURE = /^Picture: .*\/files\/([A-Za-z0-9_-]{16})(?:\.[a-z0-9]{1,10})?$/
export function picturesOf(text) {
  const lines = String(text ?? '').split('\n'), pictures = []
  while (lines.length) {
    const m = PICTURE.exec(lines.at(-1))
    if (m) { pictures.unshift(m[1]); lines.pop() }
    else if (pictures.length && !lines.at(-1).trim()) lines.pop() // the blank line before them
    else break
  }
  return { text: lines.join('\n').trimEnd(), pictures }
}

// Claude Code's input box: between the last two rules near the bottom of its screen, starting
// with "❯". While it waits, it may show a suggested next prompt there as dim text (SGR 2), which
// Tab takes at the desk; text someone typed is not dim. From the screen with its colours:
// `{ suggestion, typed }` (either may be ''), or null when there's no input box in view.
const SGR = /\x1b\[([0-9;:]*)m/g
const plainOf = s => s.replace(/\x1b\[[0-9;:]*m/g, '')
const isRule = s => /^\s*─{8,}/.test(plainOf(s))
export function inputBox(ansi) {
  const lines = String(ansi ?? '').split('\n')
  let below = -1, above = -1
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 16); i--) {
    if (!isRule(lines[i])) continue
    if (below < 0) below = i
    else { above = i; break }
  }
  if (above < 0 || below - above < 2) return null
  const box = lines.slice(above + 1, below)
  const first = /^(\s*(?:\x1b\[[0-9;:]*m)*\s*)❯[\s ]?/.exec(box[0])
  if (!first) return null
  box[0] = box[0].slice(first[0].length)
  let dim = false
  const suggestion = [], typed = []
  const tidy = s => s.replace(/\s+/g, ' ').trim() // \s takes the no-break space after ❯ too
  for (const line of box) { // a line at a time, joined with a space (the box wraps long text)
    let at = 0, m, sug = '', typ = ''
    const take = text => { if (dim) sug += text; else typ += text }
    SGR.lastIndex = 0
    while ((m = SGR.exec(line))) {
      take(line.slice(at, m.index))
      for (const p of (m[1] || '0').split(/[;:]/)) { if (p === '' || p === '0' || p === '22') dim = false; else if (p === '2') dim = true }
      at = SGR.lastIndex
    }
    take(line.slice(at))
    if (tidy(sug)) suggestion.push(tidy(sug))
    if (tidy(typ)) typed.push(tidy(typ))
  }
  return { suggestion: suggestion.join(' '), typed: typed.join(' ') }
}
