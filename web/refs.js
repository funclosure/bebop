// "#" in the message box finds a topic. As the first character it goes there; after other words it
// names one: the title goes into the text, and the message carries which topic was meant. Pure, no DOM.
import { findPlaces, fold } from './find.js'

const CJK = '\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Hangul}'
// After a space, an opening mark or Chinese, Japanese and Korean (written without spaces); not inside a
// word or a link. The Chinese keyboard's "＃" counts. A title has spaces, so the words go on past them.
const TYPED = new RegExp(`(^|[\\s([{"'“‘,;:，。、；：！？（「『《【]|[${CJK}])[#＃]([^\\n#＃]{0,60})$`, 'u')
const isCjk = new RegExp(`[${CJK}]`, 'u'), isWord = /[\p{L}\p{M}\p{N}]/u

/** The "#…" being typed at the end of `before` (the text up to the caret): {q, start, first}, or null.
    `picked`: topics named already, whose titles aren't searched for again. */
export function hashAt(before, picked = []) {
  const m = TYPED.exec(before)
  if (!m) return null
  const q = m[2]
  if (/^\s/.test(q) || /^\d+([^\p{L}\p{N}]|$)/u.test(q)) return null // "# Heading", "#1"
  if (picked.some(p => q.startsWith(p.title))) return null
  const start = m.index + m[1].length
  return { q, start, first: start === 0 }
}

/** `w` at the start of a word of `text`, so that "#kite is" doesn't find "Kite: this year". */
function startsWord(text, w) {
  for (let i = text.indexOf(w); i >= 0; i = text.indexOf(w, i + 1)) if (i === 0 || !isWord.test(text[i - 1]) || isCjk.test(w[0])) return true
  return false
}
/** The topics for these letters, by title or project: open ones first, then closed and archived. None typed: the latest open ones.
    `topics`: {id, name, project, at, closed, archived}. */
export function findTopics(q, topics, limit = 8) {
  const words = fold(q).split(/\s+/).filter(Boolean), away = t => t.closed || t.archived
  if (!words.length) return topics.filter(t => !away(t)).sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).slice(0, limit)
  const fit = topics.filter(t => words.slice(1).every(w => startsWord(fold(`${t.name} ${t.project ?? ''}`), w)))
  return [...findPlaces(q, fit.filter(t => !away(t)), limit), ...findPlaces(q, fit.filter(away), limit)].slice(0, limit)
}

const SHORT = 40 // columns: a Chinese character takes two
const letters = globalThis.Intl?.Segmenter ? s => [...new Intl.Segmenter().segment(s)].map(x => x.segment) : s => [...s]
/** A title as it's written into a sentence: without a "(…)" part, and when it's long cut at a word, with "…". */
export function shortTitle(title) {
  const t = title.replace(/^(.*?\S)(\s+\(|\s*（).*$/su, '$1')
  let cut = '', width = 0
  for (const c of letters(t)) {
    width += /[\u1100-\u115f\u2e80-\u9fff\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60]/.test(c) ? 2 : 1
    if (width > SHORT) {
      // Back to the end of the last whole word, unless that leaves little (Chinese, or one very long word).
      const space = /\s/.test(c) ? cut.length : cut.search(/\s\S*$/)
      return `${(space > cut.length / 2 ? cut.slice(0, space) : cut).replace(/[\s,:;.，、：；。—–-]+$/u, '')}…`
    }
    cut += c
  }
  return t
}
/** What to write for topic `id`: the short title, or the whole one when the text already has another topic by that name. */
export const nameFor = (id, title, picked) => { const s = shortTitle(title); return picked.some(p => p.id !== id && p.title === s) ? title : s }

/** The text cut at the topics it names: strings, and {id, title} where "#title" stands. Two topics with one title go in the order they were picked. */
export function splitRefs(text, picked) {
  const out = [], left = [...picked].sort((a, b) => b.title.length - a.title.length)
  let from = 0
  for (let i = text.indexOf('#'); i >= 0; i = text.indexOf('#', i + 1)) {
    const names = p => {
      const end = i + 1 + p.title.length, last = p.title.at(-1), next = text[end]
      return text.startsWith(p.title, i + 1) && !(next && isWord.test(next) && isWord.test(last) && !isCjk.test(last) && !isCjk.test(next))
    }
    const k = left.findIndex(names), hit = k >= 0 ? left[k] : null
    if (!hit) continue
    if (left.some((p, j) => j !== k && p.title === hit.title)) left.splice(k, 1) // its namesake is next
    if (i > from) out.push(text.slice(from, i))
    out.push(hit)
    from = i + 1 + hit.title.length
    i = from - 1
  }
  if (from < text.length) out.push(text.slice(from))
  return out
}
/** The picked topics still named in the text, in its order, each once. */
export function refsIn(text, picked) {
  const seen = new Set()
  return splitRefs(text, picked).filter(p => typeof p === 'object' && !seen.has(p.id) && seen.add(p.id)).map(({ id, title }) => ({ id, title }))
}
