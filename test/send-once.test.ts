import { expect, test } from 'bun:test'
import { sendOnce } from '../channel/server'

test('a send whose answer got lost goes again with the same id', async () => {
  const ids: unknown[] = []
  const post = async (_: string, b: any) => { ids.push(b.client_id); if (ids.length < 3) throw new Error(ids.length === 1 ? 'fetch failed' : 'hub 503: starting'); return { id: 7 } }
  expect(await sendOnce({ kind: 'text', text: 'hi' }, post, [1, 1, 1])).toEqual({ id: 7 })
  expect(ids.length).toBe(3)
  expect(new Set(ids).size).toBe(1)
  expect(String(ids[0]).length).toBeLessThanOrEqual(64)
})
test('a send the hub refused is not tried again', async () => {
  let n = 0
  await expect(sendOnce({ kind: 'text' }, async () => { n++; throw new Error('hub 400: text required') }, [1, 1])).rejects.toThrow('hub 400')
  expect(n).toBe(1)
})
test('it gives up in the end, and two sends have two ids', async () => {
  const ids = new Set(); let n = 0
  const post = async (_: string, b: any) => { n++; ids.add(b.client_id); throw new Error('fetch failed') }
  for (let i = 0; i < 2; i++) await expect(sendOnce({ kind: 'text' }, post, [1])).rejects.toThrow('fetch failed')
  expect([n, ids.size]).toEqual([4, 2])
})
