import * as assert from 'node:assert/strict'
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

type Run = { carried: string[]; run: string }

function child(args: readonly string[]): {
  answered?: boolean
  batches?: number
  deleted?: number
  expandedTypes?: string[]
  head?: string
  last?: number
  lastRequest?: string
  liveTypes?: string[]
  prompts?: string[]
  runs: Run[]
  sawTurnMessage?: boolean
  unloaded?: string
} {
  const result = ChildProcess.spawnSync(
    process.execPath,
    [Path.join(import.meta.dirname, 'vercel-carry.child.ts'), ...args],
    { encoding: 'utf8', timeout: 240_000 },
  )
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout.trim().split('\n').at(-1)!)
}

const turns = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, n) => 'Turn ' + (from + n) + ': go on.')

test('an unadopted rotated successor recovers a prompt stranded on its completed predecessor', () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-carry-'))
  try {
    const recovered = child(['stranded', dir, '0', '0', 'default'])
    assert.deepEqual(recovered.prompts, ['Turn 1: before rotate.', 'Turn 2: stranded prompt.'])
    assert.equal(recovered.runs.length, 2, JSON.stringify(recovered.runs))
    assert.deepEqual(recovered.runs[1]!.carried, [recovered.runs[1]!.run])
  } finally {
    Fs.rmSync(dir, { force: true, recursive: true })
  }
})

for (const [label, until] of [
  ['at the turn that rotated it', ['12', 'rotated']],
  ['after 10 turns', ['10']],
] as const)
  test(`a rotated head run opens ${label} once the World purged every run before it`, async () => {
    const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-carry-'))
    try {
      const written = child(['run', dir, '1', ...until.slice(0, 1), 'default', ...until.slice(1)])
      assert.ok(written.runs.length >= 3, JSON.stringify(written.runs))

      const local = Path.dirname(createRequire(import.meta.url).resolve('@workflow/world-local'))
      const [{ databaseFor }, { purgeRunData }] = (await Promise.all([
        import(pathToFileURL(Path.join(local, 'db', 'index.js')).href),
        import(pathToFileURL(Path.join(local, 'storage', 'run-retention.js')).href),
      ])) as [
        { databaseFor(dataDir: string): unknown },
        { purgeRunData(db: unknown, runId: string): void },
      ]
      const db = databaseFor(Path.join(dir, 'world'))
      for (const run of written.runs.slice(0, -1)) purgeRunData(db, run.run)

      const resumed = child(['resume', dir, written.lastRequest!, '0', '1'])
      assert.equal(resumed.head, written.runs.at(-1)!.run)
      assert.equal(resumed.answered, true)
      assert.ok(resumed.batches! > 0)
      const first = written.last! + 1
      const continued = child(['run', dir, String(first), String(first + 11), '1'])
      assert.deepEqual(continued.prompts, turns(1, first + 11))
    } finally {
      Fs.rmSync(dir, { force: true, recursive: true })
    }
  })

for (const carry of ['1'])
  test(`a rotated session ${carry === '1' ? 'with' : 'without'} gateLog.rotate.carry resolves, reads and continues after the World deleted every earlier run's data`, () => {
    const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-expire-'))
    try {
      const written = child(['run', dir, '1', '12', carry, 'rotated'])
      assert.ok(written.runs.length >= 3, JSON.stringify(written.runs))

      const expired = child(['expire', dir, '0', '0', carry])
      assert.equal(expired.deleted, written.runs.length - 1)
      assert.equal(expired.head, written.runs.at(-1)!.run)

      const resumed = child(['resume', dir, written.lastRequest!, '0', carry])
      assert.equal(resumed.head, expired.head)
      assert.equal(resumed.answered, true)
      assert.ok(resumed.batches! > 0)

      const first = written.last! + 1
      const continued = child(['run', dir, String(first), String(first + 11), carry, 'rotated'])
      assert.deepEqual(continued.prompts, turns(1, continued.last!))
      assert.ok(continued.runs.length > written.runs.length, JSON.stringify(continued.runs))

      const again = child(['expire', dir, '0', '0', carry])
      assert.equal(again.deleted, continued.runs.length - 1)
      const reread = child(['resume', dir, continued.lastRequest!, '0', carry])
      assert.equal(reread.answered, true)

      const next = continued.last! + 1
      const after = child(['run', dir, String(next), String(next + 3), carry])
      assert.deepEqual(after.prompts, turns(1, after.last!))
    } finally {
      Fs.rmSync(dir, { force: true, recursive: true })
    }
  })
