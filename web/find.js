// Search also goes to places: projects, topics, sessions and archived topics, by name. Pure, no DOM.

export const fold = s => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
/** How well a place answers the words: every word must be in its name or its project's. Lower is better, null is no. */
export function placeRank(words, name, project = '') {
  const n = fold(name), p = fold(project)
  let rank = 0
  for (const w of words) {
    const i = n.indexOf(w)
    if (i === 0) continue
    if (i > 0) { rank += /[\p{L}\p{N}]/u.test(n[i - 1]) ? 2 : 1; continue } // inside a word, or at the start of one
    if (!p.includes(w)) return null
    rank += 3
  }
  return rank
}
/** `places`: `{type, name, project, at}`. The best first: projects, then by match, open before archived, then the latest. */
export function findPlaces(q, places, limit = 6) {
  const words = fold(q).split(/\s+/).filter(Boolean)
  if (!words.length) return []
  return places.map(p => ({ p, rank: placeRank(words, p.name, p.project) })).filter(x => x.rank != null)
    .sort((a, b) => a.rank - b.rank || (a.p.archived ? 1 : 0) - (b.p.archived ? 1 : 0) || (b.p.type === 'project') - (a.p.type === 'project') || (b.p.at ?? 0) - (a.p.at ?? 0))
    .slice(0, limit).map(x => x.p)
}
