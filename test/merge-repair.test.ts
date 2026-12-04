import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { AgentRuntime, type Contracts } from 'nanocode-ts'
import { Sql } from 'nanocode-ts/node'

const module = await WebAssembly.compile(
  readFileSync(new URL(import.meta.resolve('nanocode-ts/nanocode_wasm.wasm'))),
)

const encoder = new TextEncoder()

type ClaudeBlock = {
  id?: string
  input?: unknown
  name?: string
  text?: string
  tool_use_id?: string
  type: string
}

type ClaudeMessage = {
  content: string | ClaudeBlock[]
  role: string
}

type CapturedRequest = {
  messages: ClaudeMessage[]
}

function claudeTextReply(step: number, text = 'reply ' + step): Response {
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
    ['content_block_start', { content_block: { text: '', type: 'text' }, index: 0, type: 'content_block_start' }],
    ['content_block_delta', { delta: { text, type: 'text_delta' }, index: 0, type: 'content_block_delta' }],
    ['content_block_stop', { index: 0, type: 'content_block_stop' }],
    [
      'message_delta',
      { delta: { stop_reason: 'end_turn', stop_sequence: null }, type: 'message_delta', usage: { output_tokens: 1 } },
    ],
    ['message_stop', { type: 'message_stop' }],
  ] as const
  const body = events
    .map(([name, data]) => 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n')
    .join('')
  return new Response(encoder.encode(body), { headers: { 'content-type': 'text/event-stream' } })
}

function claudeToolReply(step: number, callId: string, toolName: string, input: object): Response {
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
      { content_block: { id: callId, input: {}, name: toolName, type: 'tool_use' }, index: 0, type: 'content_block_start' },
    ],
    [
      'content_block_delta',
      { delta: { partial_json: JSON.stringify(input), type: 'input_json_delta' }, index: 0, type: 'content_block_delta' },
    ],
    ['content_block_stop', { index: 0, type: 'content_block_stop' }],
    [
      'message_delta',
      { delta: { stop_reason: 'tool_use', stop_sequence: null }, type: 'message_delta', usage: { output_tokens: 4 } },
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

const echoTool: Contracts.HostTool = {
  description: 'Echoes text',
  effect: 'none',
  parameters: {
    properties: { value: { type: 'string' } },
    required: ['value'],
    type: 'object',
  },
  name: 'echo',
}

function openConfig(tools: Contracts.HostTool[] = []): Contracts.SessionConfig {
  return {
    code_mode: false,
    endpoint: 'https://api.anthropic.com/v1/messages',
    hands: false,
    model: 'claude-haiku-5-5',
    provider: 'claude',
    scope,
    session_id: sessionId,
    subscription: false,
    tools,
  }
}

function capturingDispatch(options: {
  reply?: (step: number, request: CapturedRequest) => Response
  requests?: CapturedRequest[]
} = {}) {
  const requests = options.requests ?? []
  let step = 0
  return {
    dispatch: async (request: { body: Uint8Array | ReadableStream<Uint8Array> | string }) => {
      const text = await new Response(request.body).text()
      const parsed = JSON.parse(text) as CapturedRequest
      requests.push(parsed)
      const current = step++
      return options.reply ? options.reply(current, parsed) : claudeTextReply(current)
    },
    requests,
  }
}

function blocksOf(message: ClaudeMessage): ClaudeBlock[] {
  return typeof message.content === 'string'
    ? [{ text: message.content, type: 'text' }]
    : message.content
}

function userPrompts(messages: ClaudeMessage[]): string[] {
  const prompts: string[] = []
  for (const message of messages) {
    if (message.role !== 'user') continue
    const blocks = blocksOf(message)
    if (blocks.every((block) => block.type === 'tool_result')) continue
    const text = blocks
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('')
    prompts.push(text)
  }
  return prompts
}

function assertValidConversation(
  messages: ClaudeMessage[],
  expectedPrompts: readonly string[],
  label: string,
): void {
  assert.ok(messages.length > 0, label + ': model request must have messages')
  assert.equal(messages[0]?.role, 'user', label + ': conversation must start with user')
  assert.equal(messages.at(-1)?.role, 'user', label + ': conversation must end with user')

  for (let i = 1; i < messages.length; i++) {
    assert.notEqual(
      messages[i]?.role,
      messages[i - 1]?.role,
      label + ': invalid role alternation at index ' + i + ': ' + JSON.stringify(messages.map((m) => m.role)),
    )
  }

  for (let i = 0; i < messages.length; i++) {
    const blocks = blocksOf(messages[i]!)
    const uses = blocks.filter((block) => block.type === 'tool_use').map((block) => block.id)
    if (uses.length > 0) {
      assert.equal(messages[i]?.role, 'assistant', label + ': tool_use must be in assistant message')
      const next = messages[i + 1]
      assert.ok(next !== undefined, label + ': tool_use at ' + i + ' has no following user message')
      assert.equal(next.role, 'user', label + ': tool_use at ' + i + ' not followed by user message')
      const resultIds = blocksOf(next)
        .filter((block) => block.type === 'tool_result')
        .map((block) => block.tool_use_id)
      assert.deepEqual(
        resultIds,
        uses,
        label + ': tool_result IDs do not match tool_use IDs at index ' + i,
      )
    }
    const results = blocks.filter((block) => block.type === 'tool_result')
    if (results.length > 0) {
      assert.equal(messages[i]?.role, 'user', label + ': tool_result must be in user message')
      const prev = messages[i - 1]
      assert.ok(prev !== undefined && prev.role === 'assistant', label + ': orphan tool_result at ' + i)
      const prevUses = blocksOf(prev)
        .filter((block) => block.type === 'tool_use')
        .map((block) => block.id)
      assert.deepEqual(
        results.map((block) => block.tool_use_id),
        prevUses,
        label + ': orphan or mismatched tool_result at index ' + i,
      )
    }
  }

  const actualPrompts = userPrompts(messages)
  assert.deepEqual(actualPrompts, expectedPrompts, label + ': prompts mismatch')
}

async function doTurns(
  runtime: AgentRuntime.AgentRuntime,
  count: number,
  startAt = 0,
  promptFor: (index: number) => string = (index) => 'hello ' + index,
) {
  for (let i = startAt; i < startAt + count; i++) {
    await runtime.submit(scope, { metadata: {}, prompt: promptFor(i), request_id: 't' + i })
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
    'log',
    'check_table',
    [["SELECT name FROM sqlite_master WHERE type = 'table' AND name = '" + name + "'"]],
    'read',
  )
  return (rows[0]?.length ?? 0) > 0
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function createRawBce3756SplitBrain(
  host: Sql.Host,
  options: { postRollback?: boolean; tools?: Contracts.HostTool[] } = {},
): Promise<void> {
  const tools = options.tools ?? []
  const withTools = tools.length > 0
  const toolExec = withTools
    ? async (request: { input: unknown; name: string }) => ({
        content: 'echoed:' + JSON.stringify(request.input),
      })
    : undefined

  // Phase 1: Pre-switch turns t0, t1 on nanocode_log (gate_log: false)
  let runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
  await runtime.open(openConfig(tools), {
    dispatch: capturingDispatch({
      reply(step) {
        if (withTools && step === 1) return claudeToolReply(step, 'call_t1', 'echo', { value: 'pre' })
        return claudeTextReply(step, 'reply_p1_' + step)
      },
    }).dispatch,
    ...(toolExec ? { tool: toolExec } : {}),
  })
  await doTurns(runtime, 2, 0)
  await runtime.dispose()

  await sleepMs(5)

  // Phase 2: Simulate bce3756 unscoped migration failure — hide nanocode_log so
  // mws_gate starts completely fresh with ONLY t2, t3 (the exact bce3756 bug)
  host.transaction('log', 'hide_log', [['ALTER TABLE nanocode_log RENAME TO nanocode_log_hidden']], 'write')
  runtime = await AgentRuntime.instantiate(module, host, {
    gate_log: true,
    log_retained_turns: 16,
    published() {},
  })
  await runtime.open(openConfig(tools), {
    dispatch: capturingDispatch({
      reply(step) {
        if (withTools && step === 0) return claudeToolReply(step, 'call_t2', 'echo', { value: 'bce' })
        return claudeTextReply(step, 'reply_p2_' + step)
      },
    }).dispatch,
    ...(toolExec ? { tool: toolExec } : {}),
  })
  await doTurns(runtime, 2, 2)
  await runtime.dispose()
  host.transaction('log', 'restore_log', [['ALTER TABLE nanocode_log_hidden RENAME TO nanocode_log']], 'write')

  if (options.postRollback !== false) {
    await sleepMs(5)
    // Phase 3: Post-rollback turns t4, t5 written to nanocode_log (gate_log: false)
    runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
    await runtime.open(openConfig(tools), {
      dispatch: capturingDispatch({
        reply(step) {
          if (withTools && step === 0) return claudeToolReply(step, 'call_t4', 'echo', { value: 'post' })
          return claudeTextReply(step, 'reply_p3_' + step)
        },
      }).dispatch,
      ...(toolExec ? { tool: toolExec } : {}),
    })
    await doTurns(runtime, 2, 4)
    await runtime.dispose()
  }
}

describe('merge repair', () => {
  test('a raw bce3756 split-brain session merges t0-t5 in exact order in outgoing model requests across >=5 reopens', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    await createRawBce3756SplitBrain(host)

    assert.ok(!tableExists(host, 'nanocode_gatelog_migrated'), 'no migration marker before repair')
    assert.ok(!tableExists(host, 'mws_gate_bce3756'), 'no backup before repair')

    // Repair on reopen with gate_log: true
    const firstCap = capturingDispatch()
    let runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: firstCap.dispatch })

    assert.ok(tableExists(host, 'mws_gate_bce3756'), 'backup table should exist')
    assert.ok(tableExists(host, 'nanocode_gatelog_migrated'), 'migration marker should be written after merge')

    const marker = host.transaction('log', 'marker', [['SELECT migrated_at FROM nanocode_gatelog_migrated']], 'read')
    assert.ok(String(marker[0]?.[0]?.[0] ?? '').startsWith('merged:'), 'marker should record merged repair')

    // Run t6 and inspect ACTUAL outgoing model HTTP request body
    await doTurns(runtime, 1, 6)
    assert.equal(firstCap.requests.length, 1, 'exactly one model request for t6')
    assertValidConversation(
      firstCap.requests[0]!.messages,
      ['hello 0', 'hello 1', 'hello 2', 'hello 3', 'hello 4', 'hello 5', 'hello 6'],
      'initial repair t6',
    )

    // Verify event page also exposes ALL merged turns in order
    const page = await runtime.page(scope, 0, 10000)
    const visibleTurns = [...new Set(page.events.map((e: Contracts.LoggedEvent) => e.request_id).filter(Boolean))]
    assert.deepEqual(visibleTurns, ['t0', 't1', 't2', 't3', 't4', 't5', 't6'])
    await runtime.dispose()

    // Reopen 6 times (>= 5 reopens) and assert ALL turns t0-t5 + accumulated turns in EVERY model request
    const expected = ['hello 0', 'hello 1', 'hello 2', 'hello 3', 'hello 4', 'hello 5', 'hello 6']
    for (let reopen = 0; reopen < 6; reopen++) {
      const turnIdx = 7 + reopen
      expected.push('hello ' + turnIdx)
      const cap = capturingDispatch()
      runtime = await AgentRuntime.instantiate(module, host, {
        gate_log: true,
        log_retained_turns: 16,
        published() {},
      })
      await runtime.open(openConfig(), { dispatch: cap.dispatch })
      await doTurns(runtime, 1, turnIdx)
      assert.equal(cap.requests.length, 1, 'reopen ' + reopen + ': one model request')
      assertValidConversation(cap.requests[0]!.messages, expected, 'reopen ' + reopen)
      await runtime.dispose()
    }
    host.close()
  })

  test('repairs a session ALREADY touched by 32e511971 (PK-less mws_gate_bce3756 with duplicate rows)', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    await createRawBce3756SplitBrain(host, { postRollback: false })

    // Simulate 32e511971 running TWICE: PK-less backup table gets duplicate rows,
    // no migration marker, and subsequent turns t4-t5 go to nanocode_log
    for (let run = 0; run < 2; run++) {
      host.transaction(
        'log',
        'sim_32e511971',
        [
          ['CREATE TABLE IF NOT EXISTS mws_gate_bce3756 AS SELECT * FROM mws_gate WHERE 0'],
          ['INSERT OR IGNORE INTO mws_gate_bce3756 SELECT * FROM mws_gate'],
        ],
        'write',
      )
    }
    await sleepMs(5)
    let runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
    await runtime.open(openConfig(), { dispatch: capturingDispatch().dispatch })
    await doTurns(runtime, 2, 4)
    await runtime.dispose()

    // Now reopen with gate_log: true — our repair must merge t0-t1 + t2-t3 + t4-t5 cleanly
    const cap = capturingDispatch()
    runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: cap.dispatch })
    await doTurns(runtime, 1, 6)
    assertValidConversation(
      cap.requests[0]!.messages,
      ['hello 0', 'hello 1', 'hello 2', 'hello 3', 'hello 4', 'hello 5', 'hello 6'],
      '32e511971 repair t6',
    )
    await runtime.dispose()

    // Reopen 5 times and verify every request has all turns in order
    const expected = ['hello 0', 'hello 1', 'hello 2', 'hello 3', 'hello 4', 'hello 5', 'hello 6']
    for (let reopen = 0; reopen < 5; reopen++) {
      const turnIdx = 7 + reopen
      expected.push('hello ' + turnIdx)
      const reopenCap = capturingDispatch()
      runtime = await AgentRuntime.instantiate(module, host, {
        gate_log: true,
        log_retained_turns: 16,
        published() {},
      })
      await runtime.open(openConfig(), { dispatch: reopenCap.dispatch })
      await doTurns(runtime, 1, turnIdx)
      assertValidConversation(reopenCap.requests[0]!.messages, expected, '32e511971 reopen ' + reopen)
      await runtime.dispose()
    }
    host.close()
  })

  test('repairs when mws_gate and mws_root were cleared leaving only mws_gate_bce3756 and nanocode_log', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    await createRawBce3756SplitBrain(host)

    // Back up mws_gate like 32e511971, then clear mws_gate and mws_root completely
    host.transaction(
      'log',
      'backup_only',
      [
        ['CREATE TABLE IF NOT EXISTS mws_gate_bce3756 AS SELECT * FROM mws_gate WHERE 0'],
        ['INSERT INTO mws_gate_bce3756 SELECT * FROM mws_gate'],
        ['DELETE FROM mws_gate'],
        ['DELETE FROM mws_root'],
      ],
      'write',
    )

    const cap = capturingDispatch()
    const runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: cap.dispatch })
    await doTurns(runtime, 1, 6)
    assertValidConversation(
      cap.requests[0]!.messages,
      ['hello 0', 'hello 1', 'hello 2', 'hello 3', 'hello 4', 'hello 5', 'hello 6'],
      'backup-only repair t6',
    )
    await runtime.dispose()
    host.close()
  })

  test('preserves tool_use and tool_result pairing across pre-switch, bce3756-window, and post-rollback turns', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    await createRawBce3756SplitBrain(host, { tools: [echoTool] })

    const cap = capturingDispatch()
    let runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig([echoTool]), {
      dispatch: cap.dispatch,
      tool: async (request) => ({ content: 'echoed:' + JSON.stringify(request.input) }),
    })
    await doTurns(runtime, 1, 6)

    const messages = cap.requests[0]!.messages
    assertValidConversation(
      messages,
      ['hello 0', 'hello 1', 'hello 2', 'hello 3', 'hello 4', 'hello 5', 'hello 6'],
      'tool pairing repair t6',
    )

    // Verify all 3 tool calls (pre-switch call_t1, bce3756 call_t2, post-rollback call_t4) appear in order
    const toolIds = messages.flatMap((message) =>
      blocksOf(message)
        .filter((block) => block.type === 'tool_use')
        .map((block) => block.id),
    )
    assert.deepEqual(toolIds, ['call_t1', 'call_t2', 'call_t4'], 'all three eras tool calls present in order')
    await runtime.dispose()

    // Reopen and verify tool pairing persists
    const cap2 = capturingDispatch()
    runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig([echoTool]), {
      dispatch: cap2.dispatch,
      tool: async (request) => ({ content: 'echoed:' + JSON.stringify(request.input) }),
    })
    await doTurns(runtime, 1, 7)
    assertValidConversation(
      cap2.requests[0]!.messages,
      ['hello 0', 'hello 1', 'hello 2', 'hello 3', 'hello 4', 'hello 5', 'hello 6', 'hello 7'],
      'tool pairing reopen t7',
    )
    await runtime.dispose()
    host.close()
  })

  test('overlapping mws_gate (t0-t3) and nanocode_log (t0-t1, t4-t5) merges without duplicating t0-t1', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })

    // Phase 1: t0, t1 on nanocode_log
    let runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
    await runtime.open(openConfig(), { dispatch: capturingDispatch().dispatch })
    await doTurns(runtime, 2, 0)
    await runtime.dispose()

    // Phase 2: Properly migrate t0-t1 to gate log, then run t2-t3 on gate log
    runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: capturingDispatch().dispatch })
    await doTurns(runtime, 2, 2)
    await runtime.dispose()

    // Phase 3: Rollback — drop marker, add t4-t5 on nanocode_log
    host.transaction('log', 'drop_marker', [['DROP TABLE IF EXISTS nanocode_gatelog_migrated']], 'write')
    runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
    await runtime.open(openConfig(), { dispatch: capturingDispatch().dispatch })
    await doTurns(runtime, 2, 4)
    await runtime.dispose()

    // Phase 4: Reopen with gate_log: true — merges without duplicating t0-t1
    const cap = capturingDispatch()
    runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: cap.dispatch })
    await doTurns(runtime, 1, 6)
    assertValidConversation(
      cap.requests[0]!.messages,
      ['hello 0', 'hello 1', 'hello 2', 'hello 3', 'hello 4', 'hello 5', 'hello 6'],
      'overlapping merge t6',
    )
    await runtime.dispose()
    host.close()
  })

  test('a bce3756 session without post-rollback turns merges t0-t1 and t2-t3 in order', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    await createRawBce3756SplitBrain(host, { postRollback: false })

    const cap = capturingDispatch()
    const runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: cap.dispatch })
    await doTurns(runtime, 1, 4)
    assertValidConversation(
      cap.requests[0]!.messages,
      ['hello 0', 'hello 1', 'hello 2', 'hello 3', 'hello 4'],
      'no post-rollback repair t4',
    )
    await runtime.dispose()
    host.close()
  })

  test('resume: true path repairs split-brain without sending an unmerged speculative request', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    await createRawBce3756SplitBrain(host)

    const cap = capturingDispatch()
    const runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
      resume: true,
    })
    await runtime.open(openConfig(), { dispatch: cap.dispatch })
    await doTurns(runtime, 1, 6)
    assert.equal(cap.requests.length, 1, 'should not send an unmerged speculative request')
    assertValidConversation(
      cap.requests[0]!.messages,
      ['hello 0', 'hello 1', 'hello 2', 'hello 3', 'hello 4', 'hello 5', 'hello 6'],
      'resume: true repair t6',
    )
    await runtime.dispose()
    host.close()
  })

  test('orders turns by timestamp window even when request IDs are non-monotonic', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    const submitTurn = async (runtime: AgentRuntime.AgentRuntime, request_id: string, prompt: string) => {
      await runtime.submit(scope, { metadata: {}, prompt, request_id })
      for (;;) {
        const next = (await runtime.pending(scope))[0]
        if (!next) break
        await runtime.drive(next.report.request_id)
      }
      const report = (await runtime.turn(scope, request_id))?.report
      assert.equal(report?.status, 'completed')
    }

    // Phase 1: pre-switch with reverse-lexicographical IDs
    let runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
    await runtime.open(openConfig(), { dispatch: capturingDispatch().dispatch })
    await submitTurn(runtime, 'z-pre-0', 'pre 0')
    await submitTurn(runtime, 'y-pre-1', 'pre 1')
    await runtime.dispose()

    await sleepMs(15)

    // Phase 2: bce3756 window with IDs smaller than pre-switch IDs
    host.transaction('log', 'hide_log', [['ALTER TABLE nanocode_log RENAME TO nanocode_log_hidden']], 'write')
    runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: capturingDispatch().dispatch })
    await submitTurn(runtime, 'a-bce-2', 'bce 2')
    await submitTurn(runtime, 'b-bce-3', 'bce 3')
    await runtime.dispose()
    host.transaction('log', 'restore_log', [['ALTER TABLE nanocode_log_hidden RENAME TO nanocode_log']], 'write')

    await sleepMs(15)

    // Phase 3: post-rollback with mixed IDs
    runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
    await runtime.open(openConfig(), { dispatch: capturingDispatch().dispatch })
    await submitTurn(runtime, 'm-post-4', 'post 4')
    await submitTurn(runtime, 'c-post-5', 'post 5')
    await runtime.dispose()

    const cap = capturingDispatch()
    runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: cap.dispatch })
    await submitTurn(runtime, 'k-after-6', 'after 6')
    assertValidConversation(
      cap.requests[0]!.messages,
      ['pre 0', 'pre 1', 'bce 2', 'bce 3', 'post 4', 'post 5', 'after 6'],
      'non-monotonic IDs timestamp ordering',
    )
    await runtime.dispose()
    host.close()
  })

  test('crash-at-every-step idempotency — crashing before or after every write transaction yields identical merged state', async () => {
    // First measure how many write transactions a full repair executes
    const probeHost = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    await createRawBce3756SplitBrain(probeHost)
    const writeOps: string[] = []
    const countingHost: Contracts.SqlHost = {
      sole_writer: true,
      transaction(kind, operation, statements, access) {
        if (access !== 'read') writeOps.push(operation)
        return probeHost.transaction(kind, operation, statements, access)
      },
    }
    const probeRuntime = await AgentRuntime.instantiate(module, countingHost, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await probeRuntime.open(openConfig(), { dispatch: capturingDispatch().dispatch })
    await probeRuntime.dispose()
    probeHost.close()

    assert.ok(writeOps.length >= 4, 'expected >= 4 write transactions during merge repair, got ' + writeOps.join(', '))

    // Crash BEFORE commit AND AFTER commit at EVERY write transaction boundary
    for (const mode of ['before', 'after'] as const) {
      for (let crashAt = 1; crashAt <= writeOps.length; crashAt++) {
        const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
        await createRawBce3756SplitBrain(host)

        let writeCount = 0
        let dead = false
        const crashingHost: Contracts.SqlHost = {
          sole_writer: true,
          transaction(kind, operation, statements, access) {
            if (dead) throw new Error('simulated crash after write #' + crashAt)
            if (access !== 'read') {
              writeCount++
              if (writeCount === crashAt && mode === 'before') {
                dead = true
                throw new Error('simulated crash before write #' + crashAt + ' (' + operation + ')')
              }
              const result = host.transaction(kind, operation, statements, access)
              if (writeCount === crashAt && mode === 'after') {
                dead = true
                throw new Error('simulated crash after write #' + crashAt + ' (' + operation + ')')
              }
              return result
            }
            return host.transaction(kind, operation, statements, access)
          },
        }

        const crashed = await AgentRuntime.instantiate(module, crashingHost, {
          gate_log: true,
          log_retained_turns: 16,
          published() {},
        })
        await assert.rejects(
          () => crashed.open(openConfig(), { dispatch: capturingDispatch().dispatch }),
          /simulated crash|not committed|durability store/,
          'crash ' + mode + ' #' + crashAt + ' should reject',
        )
        await crashed.dispose()

        // Retry cleanly after crash and verify full merged history in outgoing model request
        const cap = capturingDispatch()
        let recovered = await AgentRuntime.instantiate(module, host, {
          gate_log: true,
          log_retained_turns: 16,
          published() {},
        })
        await recovered.open(openConfig(), { dispatch: cap.dispatch })
        await doTurns(recovered, 1, 6)
        assertValidConversation(
          cap.requests[0]!.messages,
          ['hello 0', 'hello 1', 'hello 2', 'hello 3', 'hello 4', 'hello 5', 'hello 6'],
          'crash ' + mode + ' #' + crashAt + ' (' + writeOps[crashAt - 1] + ') recovery t6',
        )
        await recovered.dispose()

        // Verify subsequent reopens stay clean
        const expected = ['hello 0', 'hello 1', 'hello 2', 'hello 3', 'hello 4', 'hello 5', 'hello 6']
        for (let reopen = 0; reopen < 2; reopen++) {
          const turnIdx = 7 + reopen
          expected.push('hello ' + turnIdx)
          const reopenCap = capturingDispatch()
          recovered = await AgentRuntime.instantiate(module, host, {
            gate_log: true,
            log_retained_turns: 16,
            published() {},
          })
          await recovered.open(openConfig(), { dispatch: reopenCap.dispatch })
          await doTurns(recovered, 1, turnIdx)
          assertValidConversation(
            reopenCap.requests[0]!.messages,
            expected,
            'crash ' + mode + ' #' + crashAt + ' reopen ' + reopen,
          )
          await recovered.dispose()
        }
        host.close()
      }
    }
  })

  function extractUserPrompts(body: CapturedRequest): string[] {
    const messages = body.messages ?? []
    return messages
      .filter((m) => m.role === 'user')
      .map((m) => {
        if (typeof m.content === 'string') return m.content
        if (Array.isArray(m.content)) {
          return m.content
            .filter((c) => c.type === 'text' && typeof c.text === 'string')
            .map((c) => c.text)
            .join('')
        }
        return JSON.stringify(m.content)
      })
  }

  function extractAssistantResponses(body: CapturedRequest): string[] {
    const messages = body.messages ?? []
    return messages
      .filter((m) => m.role === 'assistant')
      .map((m) => {
        if (typeof m.content === 'string') return m.content
        if (Array.isArray(m.content)) {
          return m.content
            .filter((c) => c.type === 'text' && typeof c.text === 'string')
            .map((c) => c.text)
            .join('')
        }
        return JSON.stringify(m.content)
      })
  }

  function assertModelBodyHasTurns(body: CapturedRequest, expectedTurns: number[], label: string) {
    const prompts = extractUserPrompts(body)
    const assistantResponses = extractAssistantResponses(body)
    const historyUserPrompts = prompts.slice(0, -1)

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
      const a = expectedTurns[i]!
      const b = expectedTurns[i + 1]!
      const idxA = historyUserPrompts.findIndex((p) => p.includes('hello ' + a))
      const idxB = historyUserPrompts.findIndex((p) => p.includes('hello ' + b))
      assert.ok(
        idxA < idxB,
        label + ': prompt "hello ' + a + '" (at ' + idxA + ') must appear before "hello ' + b + '" (at ' + idxB + ')',
      )
    }
  }

  async function createSplitBrain(host: Sql.Host): Promise<void> {
    let step = 0
    const sequentialDispatch = async () => claudeTextReply(step++)

    let runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
    await runtime.open(openConfig(), { dispatch: sequentialDispatch })
    await doTurns(runtime, 2)
    await runtime.dispose()

    runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: sequentialDispatch })
    await doTurns(runtime, 2, 2)
    await runtime.dispose()

    host.transaction('log', 'drop_marker', [['DROP TABLE IF EXISTS nanocode_gatelog_migrated']], 'write')
    runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
    await runtime.open(openConfig(), { dispatch: sequentialDispatch })
    await doTurns(runtime, 2, 4)
    await runtime.dispose()
  }

  test('ACCEPTANCE: after repair + >=5 reopens, model request body contains t0-t5 in order', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    await createSplitBrain(host)
    for (let reopen = 0; reopen < 6; reopen++) {
      const { dispatch: cd, requests: bodies } = capturingDispatch()
      const runtime = await AgentRuntime.instantiate(module, host, {
        gate_log: true,
        log_retained_turns: 16,
        published() {},
      })
      await runtime.open(openConfig(), { dispatch: cd })
      const page = await runtime.page(scope, 0, 10000)
      const pageTurns = [...new Set(page.events.map((e: Contracts.LoggedEvent) => e.request_id))]
      for (const t of ['t0', 't1', 't2', 't3', 't4', 't5']) {
        assert.ok(
          pageTurns.includes(t),
          'reopen ' + reopen + ': event page must include ' + t + ', got: ' + JSON.stringify(pageTurns),
        )
      }
      await runtime.submit(scope, { request_id: 'r' + reopen, prompt: 'check ' + reopen, metadata: {} })
      for (;;) {
        const next = (await runtime.pending(scope))[0]
        if (!next) break
        await runtime.drive(next.report.request_id)
      }
      assert.ok(bodies.length > 0, 'reopen ' + reopen + ': should have captured at least one model request')
      assertModelBodyHasTurns(bodies[bodies.length - 1]!, [0, 1, 2, 3, 4, 5], 'reopen ' + reopen)
      await runtime.dispose()
    }
    host.close()
  })

  test('ACCEPTANCE: session without post-rollback turns (t0..t3) has all in model request', async () => {
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    let step = 0
    const sequentialDispatch = async () => claudeTextReply(step++)

    let runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
    await runtime.open(openConfig(), { dispatch: sequentialDispatch })
    await doTurns(runtime, 2)
    await runtime.dispose()
    runtime = await AgentRuntime.instantiate(module, host, {
      gate_log: true,
      log_retained_turns: 16,
      published() {},
    })
    await runtime.open(openConfig(), { dispatch: sequentialDispatch })
    await doTurns(runtime, 2, 2)
    await runtime.dispose()
    host.transaction('log', 'drop_marker', [['DROP TABLE IF EXISTS nanocode_gatelog_migrated']], 'write')
    for (let reopen = 0; reopen < 6; reopen++) {
      const { dispatch: cd, requests: bodies } = capturingDispatch()
      runtime = await AgentRuntime.instantiate(module, host, {
        gate_log: true,
        log_retained_turns: 16,
        published() {},
      })
      await runtime.open(openConfig(), { dispatch: cd })
      const page = await runtime.page(scope, 0, 10000)
      const pageTurns = [...new Set(page.events.map((e: Contracts.LoggedEvent) => e.request_id))]
      for (const t of ['t0', 't1', 't2', 't3']) {
        assert.ok(
          pageTurns.includes(t),
          'reopen ' + reopen + ': event page must include ' + t + ', got: ' + JSON.stringify(pageTurns),
        )
      }
      await runtime.submit(scope, { request_id: 'r' + reopen, prompt: 'check ' + reopen, metadata: {} })
      for (;;) {
        const next = (await runtime.pending(scope))[0]
        if (!next) break
        await runtime.drive(next.report.request_id)
      }
      assert.ok(bodies.length > 0, 'reopen ' + reopen + ': should have captured model request')
      assertModelBodyHasTurns(bodies[bodies.length - 1]!, [0, 1, 2, 3], 'reopen ' + reopen)
      await runtime.dispose()
    }
    host.close()
  })
})
