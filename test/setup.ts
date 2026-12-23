// Every test's temp folders go into one, removed at the end: a run used to leave hundreds behind.
import { afterAll } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const dir = mkdtempSync(join(realpathSync(tmpdir()), 'bebop-tests-'))
process.env.TMPDIR = dir
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
