import { test, expect } from 'bun:test'
// @ts-ignore: plain JS module of the PWA
import { findPlaces } from '../web/find.js'

const places = [
  { type: 'project', name: 'Orchard', at: 1 },
  { type: 'topic', name: 'Backups: disk nearly full', project: 'Orchard', at: 5 },
  { type: 'topic', name: 'Move the old photos', project: 'Orchard', archived: true, at: 9 },
  { type: 'session', name: 'Nightly backup', project: 'Orchard', at: 7 },
  { type: 'topic', name: 'Rōnin: a word search', project: 'Kite', at: 3 },
]
const names = (q: string, n?: number) => findPlaces(q, places, n).map((p: any) => p.name)

test('find: a project by its first letters comes first, then its topics and sessions, archived last', () => {
  expect(names('orch')).toEqual(['Orchard', 'Nightly backup', 'Backups: disk nearly full', 'Move the old photos'])
})
test('find: every word has to match, in the name or the project; accents and case don\'t count', () => {
  expect(names('BACKUP orchard')).toEqual(['Backups: disk nearly full', 'Nightly backup'])
  expect(names('ronin')).toEqual(['Rōnin: a word search'])
  expect(names('backup kite')).toEqual([])
  expect(names('  ')).toEqual([])
  expect(names('orch', 2)).toHaveLength(2)
})
