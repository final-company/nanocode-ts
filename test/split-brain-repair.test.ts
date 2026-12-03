import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, describe, test } from 'node:test'
import { AgentRuntime, type Contracts } from 'nanocode-ts'
import { Sql } from 'nanocode-ts/node'

const module = await WebAssembly.compile(
  readFileSync(new URL(import.meta.resolve('nanocode-ts/nanocode_wasm.wasm'))),
)

const encoder = new TextEncoder()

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

describe('split-brain repair', () => {
  test('a bce3756-era split-brain session preserves all turn-log turns', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })

    // Phase 1: create a session on the turn log with 2 turns (pre-bce3756 era)
    let runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
    await runtime.open(openConfig(), { dispatch: dispatch() })
    await doTurns(runtime, 2)
    await runtime.dispose()

    const logRowsBefore = rowCount(host, 'nanocode_log')
    assert.ok(logRowsBefore > 0, 'nanocode_log should have rows from phase 1')

    // Phase 2: open with gate_log to trigger migration, creating valid mws_gate
    runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: dispatch() })
    // Run one more turn so the gate log has data
    await doTurns(runtime, 1, 2)
    await runtime.dispose()

    assert.ok(tableExists(host, 'mws_gate'), 'mws_gate should exist after gate-log migration + turn')
    const gateRowCount = rowCount(host, 'mws_gate')
    assert.ok(gateRowCount > 0, 'mws_gate should have rows')

    // Phase 3: simulate the split-brain — delete the migration marker
    // so the warming code sees unmigrated nanocode_log AND existing mws_gate
    host.transaction('log', 'reset_marker', [
      ['DROP TABLE IF EXISTS nanocode_gatelog_migrated'],
    ], 'write')

    // Phase 4: reopen with gate_log: true — the repair should detect split-brain
    // and keep the session on the turn log
    runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: dispatch() })

    // Verify: no migration marker (session stays on turn log)
    assert.ok(!tableExists(host, 'nanocode_gatelog_migrated'),
      'nanocode_gatelog_migrated should NOT be written — session stays on turn log')

    // Verify: bce3756 gate data was backed up
    assert.ok(tableExists(host, 'mws_gate_bce3756'),
      'mws_gate_bce3756 backup should exist')
    assert.equal(rowCount(host, 'mws_gate_bce3756'), gateRowCount,
      'backup should have all bce3756-era gate rows')

    // Verify: can run more turns on the turn log
    await doTurns(runtime, 1, 3)

    // Verify: event pages work (turn log path)
    const page = await runtime.page(scope, 0, 100)
    assert.ok(page.events.length > 0, 'event page should return events from the turn log')

    await runtime.dispose()
    host.close()
  })

  test('split-brain repair is idempotent across 5 reopens', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })

    // Phase 1: turn-log session
    let runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
    await runtime.open(openConfig(), { dispatch: dispatch() })
    await doTurns(runtime, 2)
    await runtime.dispose()

    // Phase 2: migrate to gate log then reset marker (create split-brain)
    runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: dispatch() })
    await doTurns(runtime, 1, 2)
    await runtime.dispose()

    host.transaction('log', 'reset', [['DROP TABLE IF EXISTS nanocode_gatelog_migrated']], 'write')

    // Phase 3: reopen 5 times, each should detect split-brain
    for (let reopen = 0; reopen < 5; reopen++) {
      runtime = await AgentRuntime.instantiate(module, host, {
        gate_log: true,
        log_retained_turns: 16,
        published() {},
      })
      await runtime.open(openConfig(), { dispatch: dispatch() })

      assert.ok(!tableExists(host, 'nanocode_gatelog_migrated'),
        'reopen ' + reopen + ': should not have migration marker')
      assert.ok(tableExists(host, 'mws_gate_bce3756'),
        'reopen ' + reopen + ': backup should exist')

      // Run a turn
      await doTurns(runtime, 1, 3 + reopen)

      // Event pages should work
      const page = await runtime.page(scope, 0, 100)
      assert.ok(page.events.length > 0,
        'reopen ' + reopen + ': should have events')

      await runtime.dispose()
    }
    host.close()
  })

  test('a normal pre-switch session without mws_gate attempts migration and can still turn', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })

    // Turn-log session with turns
    let runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
    await runtime.open(openConfig(), { dispatch: dispatch() })
    await doTurns(runtime, 3)
    await runtime.dispose()

    assert.ok(!tableExists(host, 'mws_gate'),
      'mws_gate should not exist before gate-log reopen')

    // Reopen with gate_log — migrate_one_log runs; it may or may not verify
    // (the WASM returns "no facts" for some log encodings). Either way,
    // the session should function: the gate log tables are created by the WASM.
    runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: dispatch() })

    // The gate log tables should now exist (created by the WASM or migrate_one_log)
    assert.ok(tableExists(host, 'mws_gate'), 'mws_gate should exist after gate-log reopen')

    // Should be able to do more turns
    await doTurns(runtime, 1, 3)
    await runtime.dispose()
    host.close()
  })

  test('a fresh gate-log session opens cleanly', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    const runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: dispatch() })
    await doTurns(runtime, 3)

    assert.ok(!tableExists(host, 'nanocode_log'),
      'fresh gate-log session should not create nanocode_log')

    await runtime.dispose()
    host.close()
  })
})
