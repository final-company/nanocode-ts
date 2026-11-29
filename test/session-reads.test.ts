import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { AgentRuntime } from 'nanocode-ts'
import { Sql } from 'nanocode-ts/node'

const root = mkdtempSync(join(tmpdir(), 'nc-session-reads-'))
after(() => rmSync(root, { recursive: true, force: true }))

const turns = 120
const window = 30
const encoder = new TextEncoder()

function median(counts: readonly number[]): number {
  const sorted = [...counts].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

function reply(step: number): Response {
  const events = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'm' + step,
          type: 'message',
          role: 'assistant',
          model: 'claude-haiku-5-5',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 8, output_tokens: 0 },
        },
      },
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ] as const
  const body = events
    .map(([name, data]) => 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n')
    .join('')
  return new Response(encoder.encode(body), { headers: { 'content-type': 'text/event-stream' } })
}

test('a turn on a live session runs no more SQL statements at its last turns than at its first', async () => {
  const module = await WebAssembly.compile(
    readFileSync(new URL(import.meta.resolve('nanocode-ts/nanocode_wasm.wasm'))),
  )
  const host = Sql.open(join(root, 'session.sqlite'))
  let statements = 0
  const sql: typeof host = {
    ...host,
    transaction(kind, operation, batch, access, reach) {
      statements += batch.length
      return host.transaction(kind, operation, batch, access, reach)
    },
  }
  const runtime = await AgentRuntime.instantiate(module, sql, { published() {} })
  let step = 0
  await runtime.open(
    {
      scope: 's',
      session_id: '01a22500-0000-7000-8000-000000000001',
      provider: 'claude',
      model: 'claude-haiku-5-5',
      endpoint: 'https://api.anthropic.com/v1/messages',
      subscription: false,
      code_mode: false,
      hands: false,
      tools: [],
    },
    { dispatch: async () => reply(step++) },
  )
  const counts: number[] = []
  try {
    for (let turn = 0; turn < turns; turn++) {
      const before = statements
      const id = 't' + turn
      await runtime.submit('s', { request_id: id, prompt: 'go', metadata: {} })
      for (;;) {
        const next = (await runtime.pending('s'))[0]
        if (!next) break
        await runtime.drive(next.report.request_id)
      }
      assert.equal((await runtime.turn('s', id))?.report.status, 'completed')
      counts.push(statements - before)
    }
  } finally {
    await runtime.dispose()
    host.close()
  }

  const first = median(counts.slice(0, window))
  const last = median(counts.slice(-window))
  assert.ok(
    last <= first,
    'the last ' +
      window +
      ' turns ran a median ' +
      last +
      ' statements, the first ' +
      window +
      ' ' +
      first +
      ': ' +
      counts.join(' '),
  )
})
