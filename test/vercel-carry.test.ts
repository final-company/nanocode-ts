import * as assert from 'node:assert/strict'
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { test } from 'node:test'

type Run = { carried: string[]; run: string }

function child(args: readonly string[]): {
  answered?: boolean
  prompts?: string[]
  runs: Run[]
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

test('a session without gateLog.rotate.carry reads and continues runs that carry wrote', () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-carry-'))
  try {
    const written = child(['run', dir, '1', '12', '1'])
    const carried = written.runs.filter((run) => run.carried.length > 0)
    assert.ok(carried.length >= 2, JSON.stringify(written.runs))
    assert.deepEqual(written.prompts, turns(1, 12))

    const read = child(['read', dir, '0', '0', '0'])
    assert.equal(read.unloaded, 'Journal.NotLoadedError')
    assert.equal(read.answered, true)

    const continued = child(['run', dir, '13', '24', '0'])
    assert.deepEqual(continued.prompts, turns(1, 24))
    const after = continued.runs.slice(written.runs.length)
    assert.ok(after.length >= 1, JSON.stringify(continued.runs))
    assert.ok(
      after.every((run) => run.carried.length === 0),
      JSON.stringify(after),
    )
  } finally {
    Fs.rmSync(dir, { force: true, recursive: true })
  }
})
