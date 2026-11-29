import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { Board } from 'nanocode-ts'
import { Sql } from 'nanocode-ts/node'

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
  )
}

function canonical(label: string, value: unknown) {
  assert.equal(JSON.stringify(value), JSON.stringify(sorted(value)), label + ' keys are not sorted')
}

for (const name of ['nanocode_board.wasm', 'nanocode_wasm.wasm']) {
  test('board reads from ' + name + ' answer every object with its keys sorted', async () => {
    const module = await WebAssembly.compile(
      readFileSync(new URL(import.meta.resolve('nanocode-ts/' + name))),
    )
    const sql = Sql.open(':memory:')
    const board = await Board.open({ sql, scope: 'order', actor: 'agent:a', module })
    try {
      const granted = await board.grant(
        { who: [{ kind: 'kind', id: 'agent' }], can: { '*': ['manage'] } },
        { key: 'grant-agents' },
      )
      canonical('grant', granted)
      for (const id of ['done', 'held', 'cancelled', 'failed'])
        canonical('post', await board.post({ id, spec: id, labels: { zone: 'z', area: 'a' } }))
      const done = await board.claim('done', { leaseMs: 60_000 })
      const held = await board.claim('held', { leaseMs: 60_000 })
      const failed = await board.claim('failed', { leaseMs: 60_000 })
      assert.ok(done.ok && held.ok && failed.ok)
      canonical('steer', await board.steer('held', 'go on'))
      canonical('reply', await board.reply('held', 'a reply'))
      canonical('finish', await board.finish('done', done.claim, { done: 'result' }))
      canonical('failed', await board.finish('failed', failed.claim, { failed: 'error' }))
      canonical('cancel', await board.cancel('cancelled', 'withdrawn'))
      canonical('rejection', await board.cancel('missing', 'no such task'))
      canonical('tasks', await board.tasks())
      canonical('held', await board.held())
      canonical('task', await board.task('held'))
      canonical('steers', await board.steers('held', held.claim))
      canonical('opened', await board.opened())
      canonical('maxText', await board.maxText())
    } finally {
      await board.close()
      sql.close()
    }
  })
}
