import * as assert from 'node:assert/strict'
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { test } from 'node:test'

function child(args: readonly string[]): { calls: number; liveChunks: number; prompts: string[] } {
  const result = ChildProcess.spawnSync(
    process.execPath,
    [Path.join(import.meta.dirname, 'vercel-live.child.ts'), ...args],
    { encoding: 'utf8', timeout: 240_000 },
  )
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout.trim().split('\n').at(-1)!)
}

const turns = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, n) => 'Turn ' + (from + n) + ': go on.')

test('a session with live: false writes no live chunks and still answers and resumes', () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-live-'))
  try {
    const written = child([dir, '1', '4', 'off'])
    assert.deepEqual(written.prompts, turns(1, 4))
    assert.equal(written.liveChunks, 0)

    const resumed = child([dir, '5', '6', 'off'])
    assert.deepEqual(resumed.prompts, turns(1, 6))
    assert.equal(resumed.liveChunks, 0)
  } finally {
    Fs.rmSync(dir, { force: true, recursive: true })
  }
})

test('a session without the live option writes live chunks', () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-live-'))
  try {
    const written = child([dir, '1', '2', 'default'])
    assert.deepEqual(written.prompts, turns(1, 2))
    assert.ok(written.liveChunks > 0, String(written.liveChunks))
  } finally {
    Fs.rmSync(dir, { force: true, recursive: true })
  }
})
