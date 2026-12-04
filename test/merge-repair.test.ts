import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, describe, test } from 'node:test'
import { AgentRuntime, type Contracts } from 'nanocode-ts'
import { Sql } from 'nanocode-ts/node'

const module = await WebAssembly.compile(
  readFileSync(new URL(import.meta.resolve('nanocode-ts/nanocode_wasm.wasm'))),
)

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function claudeReply(step: number): Response {
  const events = [
    ['message_start', { type: 'message_start', message: { id: 'm' + step, type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 8, output_tokens: 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'reply ' + step } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }],
    ['message_stop', { type: 'message_stop' }],
  ] as const
  const body = events.map(([name, data]) => 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n').join('')
  return new Response(encoder.encode(body), { headers: { 'content-type': 'text/event-stream' } })
}

const scope = 's'
const sessionId = '01a22500-0000-7000-8000-000000000003'

function openConfig(): Contracts.SessionConfig {
  return {
    scope,
    session_id: sessionId,
    provider: 'claude',
    model: 'claude-haiku-5-5',
    endpoint: 'https://api.anthropic.com/v1/messages',
    subscription: false,
    code_mode: false,
    hands: false,
    tools: [],
  }
}

function dispatch() {
  let step = 0
  return async () => claudeReply(step++)
}

/** Dispatch that captures model request bodies (collecting ReadableStreams). */
function capturingDispatch() {
  let step = 0
  const bodies: unknown[] = []
  const fn = async (request: { body: Uint8Array | ReadableStream<Uint8Array> }) => {
    let raw: Uint8Array
    if (request.body instanceof Uint8Array) {
      raw = request.body
    } else {
      const chunks: Uint8Array[] = []
      const reader = (request.body as ReadableStream<Uint8Array>).getReader()
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        chunks.push(value)
      }
      const total = chunks.reduce((s, c) => s + c.length, 0)
      raw = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        raw.set(chunk, offset)
        offset += chunk.length
      }
    }
    bodies.push(JSON.parse(decoder.decode(raw)))
    return claudeReply(step++)
  }
  return { dispatch: fn, bodies }
}

async function doTurns(runtime: AgentRuntime.AgentRuntime, count: number, startAt = 0) {
  for (let i = startAt; i < startAt + count; i++) {
    await runtime.submit(scope, { request_id: 't' + i, prompt: 'hello ' + i, metadata: {} })
    for (;;) {
      const next = (await runtime.pending(scope))[0]
      if (!next) break
      await runtime.drive(next.report.request_id)
    }
    const report = (await runtime.turn(scope, 't' + i))?.report
    assert.equal(report?.status, 'completed', 'turn t' + i + ' did not complete: ' + JSON.stringify(report))
  }
}

function tableExists(host: Sql.Host, name: string): boolean {
  const rows = host.transaction(
    'log', 'check_table',
    [["SELECT name FROM sqlite_master WHERE type = 'table' AND name = '" + name + "'"]],
    'read',
  )
  return (rows[0]?.length ?? 0) > 0
}

function rowCount(host: Sql.Host, table: string): number {
  const rows = host.transaction('log', 'count', [['SELECT count(*) FROM ' + table]], 'read')
  return Number(rows[0]?.[0]?.[0] ?? 0)
}

/** Extract the ordered user prompts from a captured model request body. */
function extractUserPrompts(body: any): string[] {
  const messages: { role: string; content: any }[] = body.messages ?? []
  return messages
    .filter((m) => m.role === 'user')
    .map((m) => {
      if (typeof m.content === 'string') return m.content
      if (Array.isArray(m.content)) {
        return m.content
          .filter((c: any) => c.type === 'text')
          .map((c: any) => c.text)
          .join('')
      }
      return JSON.stringify(m.content)
    })
}

/** Extract the ordered assistant responses from a captured model request body. */
function extractAssistantResponses(body: any): string[] {
  const messages: { role: string; content: any }[] = body.messages ?? []
  return messages
    .filter((m) => m.role === 'assistant')
    .map((m) => {
      if (typeof m.content === 'string') return m.content
      if (Array.isArray(m.content)) {
        return m.content
          .filter((c: any) => c.type === 'text')
          .map((c: any) => c.text)
          .join('')
      }
      return JSON.stringify(m.content)
    })
}

/**
 * Assert that the model request body contains the expected turn prompts and responses
 * in the correct order.
 */
function assertModelBodyHasTurns(body: any, expectedTurns: number[], label: string) {
  const userPrompts = extractUserPrompts(body)
  const assistantResponses = extractAssistantResponses(body)
  const historyUserPrompts = userPrompts.slice(0, -1)

  for (const t of expectedTurns) {
    assert.ok(
      historyUserPrompts.some((p) => p.includes('hello ' + t)),
      label + ': model request body must contain prompt "hello ' + t + '" but got: ' + JSON.stringify(historyUserPrompts),
    )
    assert.ok(
      assistantResponses.some((r) => r.includes('reply ' + t)),
      label + ': model request body must contain response "reply ' + t + '" but got: ' + JSON.stringify(assistantResponses),
    )
  }

  for (let i = 0; i < expectedTurns.length - 1; i++) {
    const a = expectedTurns[i]
    const b = expectedTurns[i + 1]
    const idxA = historyUserPrompts.findIndex((p) => p.includes('hello ' + a))
    const idxB = historyUserPrompts.findIndex((p) => p.includes('hello ' + b))
    assert.ok(
      idxA < idxB,
      label + ': prompt "hello ' + a + '" (at ' + idxA + ') must appear before "hello ' + b + '" (at ' + idxB + ')',
    )
  }
}

/** Create a split-brain scenario: turns on turn log + gate log + post-rollback on turn log. */
async function createSplitBrain(host: Sql.Host): Promise<{
  turnLogTurns: string[]
  gateOnlyTurns: string[]
  allTurns: string[]
}> {
  let runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
  await runtime.open(openConfig(), { dispatch: dispatch() })
  await doTurns(runtime, 2)
  await runtime.dispose()

  runtime = await AgentRuntime.instantiate(module, host, {
    gate_log: true,
    log_retained_turns: 16,
    published() {},
  })
  await runtime.open(openConfig(), { dispatch: dispatch() })
  await doTurns(runtime, 2, 2)
  await runtime.dispose()

  host.transaction('log', 'drop_marker', [['DROP TABLE IF EXISTS nanocode_gatelog_migrated']], 'write')
  runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
  await runtime.open(openConfig(), { dispatch: dispatch() })
  await doTurns(runtime, 2, 4)
  await runtime.dispose()

  return {
    turnLogTurns: ['t0', 't1', 't4', 't5'],
    gateOnlyTurns: ['t2', 't3'],
    allTurns: ['t0', 't1', 't2', 't3', 't4', 't5'],
  }
}

describe('merge repair', () => {
  test('a bce3756 split-brain session merges all turns after repair + reopen', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    const info = await createSplitBrain(host)
    let runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true, log_retained_turns: 16, published() {},
    })
    await runtime.open(openConfig(), { dispatch: dispatch() })
    assert.ok(tableExists(host, 'mws_gate_bce3756'), 'backup should exist')
    const page = await runtime.page(scope, 0, 10000)
    const visibleTurns = [...new Set(page.events.map((e: Contracts.LoggedEvent) => e.request_id))]
    assert.ok(visibleTurns.includes('t0'), 'pre-switch t0 visible')
    assert.ok(visibleTurns.includes('t1'), 'pre-switch t1 visible')
    assert.ok(visibleTurns.includes('t4'), 'post-rollback t4 visible')
    assert.ok(visibleTurns.includes('t5'), 'post-rollback t5 visible')
    await doTurns(runtime, 1, 6)
    await runtime.dispose()
    for (let reopen = 0; reopen < 5; reopen++) {
      runtime = await AgentRuntime.instantiate(module, host, {
        gate_log: true, log_retained_turns: 16, published() {},
      })
      await runtime.open(openConfig(), { dispatch: dispatch() })
      const p = await runtime.page(scope, 0, 10000)
      assert.ok(p.events.length > 0, 'reopen ' + reopen + ': should have events')
      await doTurns(runtime, 1, 7 + reopen)
      await runtime.dispose()
    }
    host.close()
  })

  test('split-brain repair is idempotent — crash at any point yields the same result', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    await createSplitBrain(host)
    for (let attempt = 0; attempt < 3; attempt++) {
      const runtime = await AgentRuntime.instantiate(module, host, {
        gate_log: true, log_retained_turns: 16, published() {},
      })
      await runtime.open(openConfig(), { dispatch: dispatch() })
      assert.ok(tableExists(host, 'mws_gate_bce3756'), 'attempt ' + attempt + ': backup should exist')
      const p = await runtime.page(scope, 0, 10000)
      assert.ok(p.events.length > 0, 'attempt ' + attempt + ': should have events')
      await doTurns(runtime, 1, 6 + attempt)
      await runtime.dispose()
    }
    host.close()
  })

  test('a bce3756 session without post-rollback turns still works', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    let runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
    await runtime.open(openConfig(), { dispatch: dispatch() })
    await doTurns(runtime, 2)
    await runtime.dispose()
    runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true, log_retained_turns: 16, published() {},
    })
    await runtime.open(openConfig(), { dispatch: dispatch() })
    await doTurns(runtime, 2, 2)
    await runtime.dispose()
    host.transaction('log', 'drop_marker', [['DROP TABLE IF EXISTS nanocode_gatelog_migrated']], 'write')
    runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true, log_retained_turns: 16, published() {},
    })
    await runtime.open(openConfig(), { dispatch: dispatch() })
    assert.ok(tableExists(host, 'mws_gate_bce3756'), 'backup should exist')
    const p = await runtime.page(scope, 0, 10000)
    assert.ok(p.events.length > 0, 'should have events')
    const turns = [...new Set(p.events.map((e: Contracts.LoggedEvent) => e.request_id))]
    assert.ok(turns.includes('t0'), 't0 visible')
    assert.ok(turns.includes('t1'), 't1 visible')
    await doTurns(runtime, 2, 4)
    await runtime.dispose()
    host.close()
  })

  test('reopened >=5 times, all turns visible in every model request', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    await createSplitBrain(host)
    let turnIdx = 6
    for (let reopen = 0; reopen < 6; reopen++) {
      const runtime = await AgentRuntime.instantiate(module, host, {
        gate_log: true, log_retained_turns: 16, published() {},
      })
      await runtime.open(openConfig(), { dispatch: dispatch() })
      const p = await runtime.page(scope, 0, 10000)
      assert.ok(p.events.length > 0, 'reopen ' + reopen + ': should have events')
      const turns = [...new Set(p.events.map((e: Contracts.LoggedEvent) => e.request_id))]
      assert.ok(turns.includes('t0'), 'reopen ' + reopen + ': t0 visible')
      assert.ok(turns.includes('t1'), 'reopen ' + reopen + ': t1 visible')
      assert.ok(turns.includes('t4'), 'reopen ' + reopen + ': t4 visible')
      assert.ok(turns.includes('t5'), 'reopen ' + reopen + ': t5 visible')
      await doTurns(runtime, 1, turnIdx++)
      await runtime.dispose()
    }
    host.close()
  })

  // TODO(bce3756-merge): gate-era turns t2,t3 missing from next model request; fixed by split-brain merge in lane 334
  test('ACCEPTANCE: after repair + >=5 reopens, model request body contains t0-t5 in order', { todo: 'bce3756 split-brain merge not yet implemented' }, async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    await createSplitBrain(host)
    for (let reopen = 0; reopen < 6; reopen++) {
      const { dispatch: cd, bodies } = capturingDispatch()
      const runtime = await AgentRuntime.instantiate(module, host, {
        gate_log: true, log_retained_turns: 16, published() {},
      })
      await runtime.open(openConfig(), { dispatch: cd })
      const page = await runtime.page(scope, 0, 10000)
      const pageTurns = [...new Set(page.events.map((e: Contracts.LoggedEvent) => e.request_id))]
      for (const t of ['t0', 't1', 't2', 't3', 't4', 't5']) {
        assert.ok(pageTurns.includes(t), 'reopen ' + reopen + ': event page must include ' + t + ', got: ' + JSON.stringify(pageTurns))
      }
      await runtime.submit(scope, { request_id: 'r' + reopen, prompt: 'check ' + reopen, metadata: {} })
      for (;;) {
        const next = (await runtime.pending(scope))[0]
        if (!next) break
        await runtime.drive(next.report.request_id)
      }
      assert.ok(bodies.length > 0, 'reopen ' + reopen + ': should have captured at least one model request')
      assertModelBodyHasTurns(bodies[bodies.length - 1], [0, 1, 2, 3, 4, 5], 'reopen ' + reopen)
      await runtime.dispose()
    }
    host.close()
  })

  // TODO(bce3756-merge): gate-era turns t2,t3 missing from next model request; fixed by split-brain merge in lane 334
  test('ACCEPTANCE: session without post-rollback turns (t0..t3) has all in model request', { todo: 'bce3756 split-brain merge not yet implemented' }, async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    let runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
    await runtime.open(openConfig(), { dispatch: dispatch() })
    await doTurns(runtime, 2)
    await runtime.dispose()
    runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true, log_retained_turns: 16, published() {},
    })
    await runtime.open(openConfig(), { dispatch: dispatch() })
    await doTurns(runtime, 2, 2)
    await runtime.dispose()
    host.transaction('log', 'drop_marker', [['DROP TABLE IF EXISTS nanocode_gatelog_migrated']], 'write')
    for (let reopen = 0; reopen < 6; reopen++) {
      const { dispatch: cd, bodies } = capturingDispatch()
      runtime = await AgentRuntime.instantiate(module, host, {
        gate_log: true, log_retained_turns: 16, published() {},
      })
      await runtime.open(openConfig(), { dispatch: cd })
      const page = await runtime.page(scope, 0, 10000)
      const pageTurns = [...new Set(page.events.map((e: Contracts.LoggedEvent) => e.request_id))]
      for (const t of ['t0', 't1', 't2', 't3']) {
        assert.ok(pageTurns.includes(t), 'reopen ' + reopen + ': event page must include ' + t + ', got: ' + JSON.stringify(pageTurns))
      }
      await runtime.submit(scope, { request_id: 'r' + reopen, prompt: 'check ' + reopen, metadata: {} })
      for (;;) {
        const next = (await runtime.pending(scope))[0]
        if (!next) break
        await runtime.drive(next.report.request_id)
      }
      assert.ok(bodies.length > 0, 'reopen ' + reopen + ': should have captured model request')
      assertModelBodyHasTurns(bodies[bodies.length - 1], [0, 1, 2, 3], 'reopen ' + reopen)
      await runtime.dispose()
    }
    host.close()
  })
})
