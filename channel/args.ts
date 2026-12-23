/**
 * Checks a tool call's arguments against the tool's own schema. What can only be meant one way is
 * put right (a list sent as JSON text, "false" for false, one path for a list of paths, "#12" for
 * message 12); what would be lost is refused, naming the argument; an argument the tool doesn't
 * have is passed over and named in the result.
 */
type Schema = { type?: string; properties?: Record<string, Schema>; items?: Schema; required?: string[] }

const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const kindOf = (v: unknown) => v == null ? 'nothing' : Array.isArray(v) ? 'a list' : typeof v === 'object' ? 'an object' : `${typeof v} ${JSON.stringify(v)?.slice(0, 80)}`
const parsed = (v: unknown) => { try { return typeof v === 'string' ? JSON.parse(v) : v } catch { return v } }

function fit(v: unknown, s: Schema, at: string, ignored: string[]): unknown {
  const bad = (want: string) => new Error(`${at} must be ${want}, got ${kindOf(v)}`)
  switch (s.type) {
    case 'string':
      if (typeof v === 'string') return v
      if (typeof v === 'number') return String(v)
      throw bad('text')
    case 'number': {
      const n = typeof v === 'string' && v.trim() ? Number(v) : v
      if (typeof n === 'number' && Number.isFinite(n)) return n
      throw bad('a number')
    }
    case 'boolean':
      if (typeof v === 'boolean') return v
      if (v === 1 || /^\s*true\s*$/i.test(String(v))) return true
      if (v === 0 || /^\s*false\s*$/i.test(String(v))) return false
      throw bad('true or false')
    case 'array': {
      const list = at === 'files' && typeof v === 'string' && v.startsWith('/') ? [v] : parsed(v)
      if (!Array.isArray(list)) throw bad(s.items?.type === 'string' ? 'a list of strings, like ["…"]' : 'a list')
      return s.items ? list.map((x, i) => fit(x, s.items!, `${at}[${i}]`, ignored)) : list
    }
    case 'object': {
      // An option written as plain text is its label.
      const o = typeof v === 'string' && s.properties?.label && !isObject(parsed(v)) ? { label: v } : parsed(v)
      if (!isObject(o)) throw bad('an object')
      return fitObject(o, s, `${at}.`, ignored)
    }
  }
  return v
}

function fitObject(o: Record<string, any>, s: Schema, prefix: string, ignored: string[]): Record<string, any> {
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(o)) {
    if (v == null) continue
    if (s.properties?.[k]) out[k] = fit(v, s.properties[k], prefix + k, ignored)
    else ignored.push(prefix + k)
  }
  for (const k of s.required ?? []) if (out[k] === undefined) throw new Error(`${prefix}${k} is required`)
  return out
}

/** The arguments as the tool uses them, and the names of those it doesn't have. Throws on one it can't use. */
export function checkArgs(tool: string, schema: Schema, given: Record<string, any>): { args: Record<string, any>; ignored: string[] } {
  // The incoming tag carries chat_id, and other channels' tools take it: passing it back loses nothing.
  const { chat_id, ...rest } = given
  const ignored: string[] = []
  // Calls that make sense without an argument the schema asks for: files alone, finishing a progress bubble.
  const spare = tool === 'reply' && rest.files != null || tool === 'progress' && rest.id ? 'text' : null
  let s: Schema = { ...schema, required: schema.required?.filter(k => k !== spare) }
  // The set_ tools replace a whole list: one bad entry is reported (leftOut), it doesn't stop the others.
  if (tool.startsWith('set_')) s = { ...s, properties: Object.fromEntries(Object.entries(s.properties ?? {}).map(([k, p]) => [k, { ...p, items: undefined }])) }
  return { args: fitObject(rest, s, '', ignored), ignored }
}

/** A message or timer id: 12, "12" or "#12" (as history prints it). Not given: undefined. */
export function idArg(v: unknown, name: string): number | undefined {
  if (v == null || v === '') return undefined
  const m = /^\s*#?(\d{1,15})\s*$/.exec(String(v))
  if (!m || !Number(m[1])) throw new Error(`${name} must be an id such as 12, got ${kindOf(v)}`)
  return Number(m[1])
}

/** The entries of a list the hub leaves out or changes, each with why. */
export function leftOut(list: unknown[], why: (x: any) => string | null): { count: number; text: string } {
  const bad = list.map((x, i) => ({ x: x as any, i, reason: isObject(x) ? why(x) : 'not an object' })).filter(b => b.reason)
  const name = (b: { x: any; i: number }) => { const n = b.x?.title ?? b.x?.name ?? b.x?.id; return `entry ${b.i + 1}${n == null ? '' : ` ${JSON.stringify(String(n).slice(0, 80))}`}` }
  return { count: bad.length, text: bad.length ? `; not shown: ${bad.map(b => `${name(b)} (${b.reason})`).join(', ')}` : '' }
}
