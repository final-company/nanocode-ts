import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { AgentRuntime, type Contracts } from 'nanocode-ts'
import { Sql } from 'nanocode-ts/node'
import * as Legacy from './legacy-fixtures.shared.ts'

const module = await WebAssembly.compile(
  readFileSync(new URL(import.meta.resolve('nanocode-ts/nanocode_wasm.wasm'))),
)

const encoder = new TextEncoder()

type ClaudeMessage = {
  content: string | { text?: string; type: string }[]
  role: string
}

function claudeReply(step: number): Response {
  const events = [
    [
      'message_start',
      {
        message: {
          content: [],
          id: 'm' + step,
          model: 'claude-haiku-5-5',
          role: 'assistant',
          stop_reason: null,
          stop_sequence: null,
          type: 'message',
          usage: { input_tokens: 8, output_tokens: 0 },
        },
        type: 'message_start',
      },
    ],
    [
      'content_block_start',
      { content_block: { text: '', type: 'text' }, index: 0, type: 'content_block_start' },
    ],
    [
      'content_block_delta',
      {
        delta: { text: 'reply ' + step, type: 'text_delta' },
        index: 0,
        type: 'content_block_delta',
      },
    ],
    ['content_block_stop', { index: 0, type: 'content_block_stop' }],
    [
      'message_delta',
      {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        type: 'message_delta',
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

const scope = 's'
const sessionId = '01a22500-0000-7000-8000-000000000003'

function openConfig(): Contracts.SessionConfig {
  return {
    code_mode: false,
    endpoint: 'https://api.anthropic.com/v1/messages',
    hands: false,
    model: 'claude-haiku-5-5',
    environment: { date: '2026-12-04' },
    provider: 'claude',
    scope,
    session_id: sessionId,
    subscription: false,
    tools: [],
  }
}

function dispatch(captured?: { messages: ClaudeMessage[] }[]) {
  let step = 0
  return async (request: { body: Uint8Array | ReadableStream<Uint8Array> | string }) => {
    if (captured) {
      const text = await new Response(request.body).text()
      captured.push(JSON.parse(text) as { messages: ClaudeMessage[] })
    }
    return claudeReply(step++)
  }
}

function userPrompts(messages: ClaudeMessage[]): string[] {
  return messages
    .filter((message) => message.role === 'user')
    .map((message) =>
      typeof message.content === 'string'
        ? message.content
        : message.content
            .filter((block) => block.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text)
            .join(''),
    )
}

async function doTurns(runtime: AgentRuntime.AgentRuntime, count: number, startAt = 0) {
  for (let i = startAt; i < startAt + count; i++) {
    await runtime.submit(scope, { metadata: {}, prompt: 'hello ' + i, request_id: 't' + i })
    for (;;) {
      const next = (await runtime.pending(scope))[0]
      if (!next) break
      await runtime.drive(next.report.request_id)
    }
    const report = (await runtime.turn(scope, 't' + i))?.report
    assert.equal(
      report?.status,
      'completed',
      'turn t' + i + ' did not complete: ' + JSON.stringify(report),
    )
  }
}

function tableExists(host: Sql.Host, name: string): boolean {
  const rows = host.transaction(
    'log',
    'check_table',
    [["SELECT name FROM sqlite_master WHERE type = 'table' AND name = '" + name + "'"]],
    'read',
  )
  return (rows[0]?.length ?? 0) > 0
}

function rowCount(host: Sql.Host, table: string): number {
  const rows = host.transaction('log', 'count', [['SELECT count(*) FROM ' + table]], 'read')
  return Number(rows[0]?.[0]?.[0] ?? 0)
}

describe('split-brain repair', () => {
  test('a bce3756-era split-brain session merges turn-log and gate-log turns into the gate log', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })

    Legacy.load(host, 'split-brain-one-gate')
    assert.ok(rowCount(host, 'nanocode_log') > 0, 'nanocode_log should have rows from phase 1')

    assert.ok(tableExists(host, 'mws_gate'), 'mws_gate should exist after bce3756 turn')
    const gateRowCount = rowCount(host, 'mws_gate')
    assert.ok(gateRowCount > 0, 'mws_gate should have rows')

    const requests: { messages: ClaudeMessage[] }[] = []
    const runtime = await AgentRuntime.instantiate(module, host, {
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: dispatch(requests) })

    assert.ok(
      tableExists(host, 'nanocode_gatelog_migrated'),
      'migration marker should be written after merge',
    )
    assert.ok(tableExists(host, 'mws_gate_bce3756'), 'mws_gate_bce3756 backup should exist')
    assert.equal(
      rowCount(host, 'mws_gate_bce3756'),
      gateRowCount,
      'backup should have all bce3756-era gate rows',
    )

    // Run t3 and verify t0, t1, t2, t3 are all in the outgoing model request
    await doTurns(runtime, 1, 3)
    assert.deepEqual(userPrompts(requests[0]!.messages), [
      'hello 0',
      'hello 1',
      'hello 2',
      'hello 3',
    ])

    const page = await runtime.page(scope, 0, 100)
    const turns = [
      ...new Set(page.events.map((e: Contracts.LoggedEvent) => e.request_id).filter(Boolean)),
    ]
    assert.deepEqual(turns, ['t0', 't1', 't2', 't3'])

    await runtime.dispose()
    host.close()
  })

  test('split-brain repair is idempotent across 5 reopens', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })

    Legacy.load(host, 'split-brain-one-gate')

    const expected = ['hello 0', 'hello 1', 'hello 2']
    for (let reopen = 0; reopen < 5; reopen++) {
      const turnIdx = 3 + reopen
      expected.push('hello ' + turnIdx)
      const requests: { messages: ClaudeMessage[] }[] = []
      const runtime = await AgentRuntime.instantiate(module, host, {
        log_retained_turns: 16,
        published() {},
      })
      await runtime.open(openConfig(), { dispatch: dispatch(requests) })

      assert.ok(
        tableExists(host, 'nanocode_gatelog_migrated'),
        'reopen ' + reopen + ': migration marker should exist',
      )
      assert.ok(tableExists(host, 'mws_gate_bce3756'), 'reopen ' + reopen + ': backup should exist')

      await doTurns(runtime, 1, turnIdx)
      assert.deepEqual(
        userPrompts(requests[0]!.messages),
        expected,
        'reopen ' + reopen + ': prompts mismatch',
      )

      const page = await runtime.page(scope, 0, 100)
      assert.ok(page.events.length > 0, 'reopen ' + reopen + ': should have events')

      await runtime.dispose()
    }
    host.close()
  })

  test('a normal pre-switch session without mws_gate migrates cleanly and keeps all turns in model requests', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })

    Legacy.load(host, 'turn-log-2')

    assert.ok(!tableExists(host, 'mws_gate'), 'mws_gate should not exist before gate-log reopen')

    const requests: { messages: ClaudeMessage[] }[] = []
    const runtime = await AgentRuntime.instantiate(module, host, {
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: dispatch(requests) })

    assert.ok(tableExists(host, 'mws_gate'), 'mws_gate should exist after migration')
    assert.ok(tableExists(host, 'nanocode_gatelog_migrated'), 'migration marker should exist')
    assert.ok(
      !tableExists(host, 'mws_gate_bce3756'),
      'normal migration should not create split-brain backup',
    )

    await doTurns(runtime, 1, 2)
    assert.deepEqual(userPrompts(requests[0]!.messages), ['hello 0', 'hello 1', 'hello 2'])
    await runtime.dispose()
    host.close()
  })

  test('a fresh gate-log session opens cleanly', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    const runtime = await AgentRuntime.instantiate(module, host, {
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: dispatch() })
    await doTurns(runtime, 3)

    assert.ok(
      !tableExists(host, 'nanocode_log'),
      'fresh gate-log session should not create nanocode_log',
    )

    await runtime.dispose()
    host.close()
  })
})
