import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import type { Contracts } from 'nanocode-ts'
import { AgentRuntime } from 'nanocode-ts'
import { Sql } from 'nanocode-ts/node'
import * as Legacy from './legacy-fixtures.shared.ts'

const module = await WebAssembly.compile(
  readFileSync(new URL(import.meta.resolve('nanocode-ts/nanocode_wasm.wasm'))),
)

const encoder = new TextEncoder()

function claudeReply(step: number): Response {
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
          usage: { input_tokens: 8 + step, output_tokens: 0 },
        },
      },
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'reply ' + step },
      },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 + step },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ] as const
  const body = events
    .map(([name, data]) => 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n')
    .join('')
  return new Response(encoder.encode(body), { headers: { 'content-type': 'text/event-stream' } })
}

function antigravityReply(step: number): Response {
  const chunk = {
    candidates: [
      { content: { parts: [{ text: 'ok ' + step }], role: 'model' }, finishReason: 'STOP' },
    ],
    modelVersion: 'gemini-4-neon',
    usageMetadata: {
      candidatesTokenCount: 1 + step,
      promptTokenCount: 5 + step,
      totalTokenCount: 6 + 2 * step,
    },
  }
  return new Response('data: ' + JSON.stringify(chunk) + '\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function codexReply(step: number): Response {
  const body = JSON.stringify({
    id: 'resp_' + step,
    object: 'response',
    status: 'completed',
    output: [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'codex reply ' + step }],
      },
    ],
    usage: { input_tokens: 10 + step, output_tokens: 2 + step, total_tokens: 12 + 2 * step },
    model: 'o3-2025-04-16',
  })
  return new Response(encoder.encode(body), { headers: { 'content-type': 'application/json' } })
}

type Event = { type: string; payload: Record<string, unknown> }

function agentEvents(page: Contracts.LogPage): Event[] {
  const result: Event[] = []
  for (const entry of page.events) {
    const outer = entry.event as Record<string, unknown>
    if (outer?.source !== 'agent') continue
    const inner = outer.event as Event | undefined
    if (inner?.type) result.push(inner)
  }
  return result
}

async function run(
  runtime: AgentRuntime.AgentRuntime,
  scope: string,
  turns: number,
): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await runtime.submit(scope, { request_id: 't' + i, prompt: 'hello ' + i, metadata: {} })
    for (;;) {
      const next = (await runtime.pending(scope))[0]
      if (!next) break
      await runtime.drive(next.report.request_id)
    }
  }
}

async function allPages(
  runtime: AgentRuntime.AgentRuntime,
  scope: string,
  pageSize: number,
): Promise<Contracts.LoggedEvent[]> {
  const all: Contracts.LoggedEvent[] = []
  let cursor = 0
  for (;;) {
    const page = await runtime.page(scope, cursor, pageSize)
    all.push(...page.events)
    if (!page.has_more) break
    cursor = page.next_cursor
  }
  return all
}

const shared = new Set([
  'input.accepted',
  'run.started',
  'assistant.message',
  'run.completed',
  'tool.call',
  'tool.result',
])

describe('gate log event page equality', () => {
  test('Claude gate log event pages match the turn log shared event types', async () => {
    const scope = 's'

    const host2 = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    let step2 = 0
    const rt2 = await AgentRuntime.instantiate(module, host2, { published() {} })
    await rt2.open(
      {
        scope,
        session_id: crypto.randomUUID(),
        provider: 'claude',
        model: 'claude-haiku-5-5',
        endpoint: 'https://api.anthropic.com/v1/messages',
        subscription: false,
        code_mode: false,
        hands: false,
        tools: [],
      },
      { dispatch: async () => claudeReply(step2++) },
    )
    await run(rt2, scope, 3)
    const p2 = await rt2.page(scope, 0, 10000)

    const turnShared = Legacy.events('claude')
    const gateShared = agentEvents(p2).filter((e) => shared.has(e.type))

    assert.ok(turnShared.length > 0, 'turn log fixture has no shared events')
    assert.ok(gateShared.length > 0, 'gate log has no shared events')

    const turnTypes = turnShared.map((e) => e.type)
    const gateTypes = gateShared.map((e) => e.type)
    assert.deepEqual(gateTypes, turnTypes, 'event type sequence differs')

    for (let i = 0; i < turnShared.length; i++) {
      const t = turnShared[i]!
      const g = gateShared[i]!
      if (t.type === 'assistant.message') {
        assert.equal(g.payload.text, t.payload.text, 'assistant.message text mismatch at ' + i)
      }
      if (t.type === 'input.accepted') {
        assert.equal(g.payload.kind, t.payload.kind, 'input.accepted kind mismatch at ' + i)
        assert.equal(
          g.payload.request_id,
          t.payload.request_id,
          'input.accepted request_id mismatch at ' + i,
        )
      }
    }

    for (let pageSize = 1; pageSize <= gateShared.length + 2; pageSize++) {
      const paginated = await allPages(rt2, scope, pageSize)
      assert.equal(paginated.length, p2.events.length, 'page size ' + pageSize + ': count mismatch')
      const seqs = paginated.map((e) => e.seq)
      for (let j = 1; j < seqs.length; j++) {
        assert.ok(
          seqs[j]! > seqs[j - 1]!,
          'gap or duplicate at ' + j + ' for page size ' + pageSize,
        )
      }
    }

    await rt2.dispose()
    host2.close()
  })

  test('gate log model.call.completed carries parsed usage for Claude', async () => {
    const scope = 's'
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    let step = 0
    const rt = await AgentRuntime.instantiate(module, host, { published() {} })
    await rt.open(
      {
        scope,
        session_id: crypto.randomUUID(),
        provider: 'claude',
        model: 'claude-haiku-5-5',
        endpoint: 'https://api.anthropic.com/v1/messages',
        subscription: false,
        code_mode: false,
        hands: false,
        tools: [],
      },
      { dispatch: async () => claudeReply(step++) },
    )
    await run(rt, scope, 1)
    const page = await rt.page(scope, 0, 10000)
    const events = agentEvents(page)
    const completed = events.find((e) => e.type === 'model.call.completed')

    assert.ok(
      completed,
      'no model.call.completed event (types: ' + events.map((e) => e.type).join(', ') + ')',
    )
    assert.equal(completed.payload.model, 'claude-haiku-5-5')
    assert.equal(typeof completed.payload.call_index, 'number')

    const usage = completed.payload.usage as Record<string, unknown>
    assert.ok(usage, 'no usage')
    assert.equal(typeof usage.input_tokens, 'number')
    assert.ok((usage.input_tokens as number) > 0, 'input_tokens is 0')

    const details = usage.input_tokens_details as Record<string, unknown>
    assert.ok(details, 'no input_tokens_details')

    await rt.dispose()
    host.close()
  })

  test('gate log model.call.completed carries parsed usage for Antigravity', async () => {
    const scope = 's'
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    let step = 0
    const workspace: Contracts.WorkspaceHost = {
      read: async () => null,
      remove: async () => {},
      run: async () => ({ exit_code: 0, stderr: '', stdout: 'ok', truncated: false }),
      write: async () => {},
    }
    const rt = await AgentRuntime.instantiate(module, host, { published() {} })
    await rt.open(
      {
        scope,
        session_id: crypto.randomUUID(),
        provider: 'antigravity',
        endpoint: 'https://generativelanguage.googleapis.com',
        subscription: false,
        code_mode: false,
        hands: false,
        tools: [],
        workspace: '/workspace',
      },
      { dispatch: async () => antigravityReply(step++), workspace },
    )
    await run(rt, scope, 1)
    const page = await rt.page(scope, 0, 10000)
    const events = agentEvents(page)
    const completed = events.find((e) => e.type === 'model.call.completed')

    assert.ok(
      completed,
      'no model.call.completed (types: ' + events.map((e) => e.type).join(', ') + ')',
    )
    const usage = completed.payload.usage as Record<string, unknown>
    assert.ok(usage, 'no usage')
    assert.equal(typeof usage.input_tokens, 'number')

    await rt.dispose()
    host.close()
  })

  test('gate log pagination concatenation equals the unpaginated page', async () => {
    const scope = 's'
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    let step = 0
    const rt = await AgentRuntime.instantiate(module, host, { published() {} })
    await rt.open(
      {
        scope,
        session_id: crypto.randomUUID(),
        provider: 'claude',
        model: 'claude-haiku-5-5',
        endpoint: 'https://api.anthropic.com/v1/messages',
        subscription: false,
        code_mode: false,
        hands: false,
        tools: [],
      },
      { dispatch: async () => claudeReply(step++) },
    )
    await run(rt, scope, 4)

    const full = await rt.page(scope, 0, 10000)
    assert.ok(full.events.length > 0, 'no events')

    for (let size = 1; size <= full.events.length + 2; size++) {
      const pages = await allPages(rt, scope, size)
      assert.equal(
        pages.length,
        full.events.length,
        'page size ' + size + ': count ' + pages.length + ' != ' + full.events.length,
      )
      for (let i = 0; i < pages.length; i++) {
        assert.equal(pages[i]!.seq, full.events[i]!.seq, 'seq at ' + i)
        assert.deepEqual(
          pages[i]!.event,
          full.events[i]!.event,
          'event body at ' + i + ' for page size ' + size,
        )
      }
    }

    await rt.dispose()
    host.close()
  })

  test('gate log turn_page returns only events for the requested turn', async () => {
    const scope = 's'
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    let step = 0
    const rt = await AgentRuntime.instantiate(module, host, { published() {} })
    await rt.open(
      {
        scope,
        session_id: crypto.randomUUID(),
        provider: 'claude',
        model: 'claude-haiku-5-5',
        endpoint: 'https://api.anthropic.com/v1/messages',
        subscription: false,
        code_mode: false,
        hands: false,
        tools: [],
      },
      { dispatch: async () => claudeReply(step++) },
    )
    await run(rt, scope, 3)

    for (let i = 0; i < 3; i++) {
      const page = await rt.page(scope, 0, 10000, 't' + i)
      assert.ok(page.events.length > 0, 't' + i + ' has no events')
      for (const ev of page.events) {
        assert.equal(ev.request_id, 't' + i, 'wrong turn in t' + i + ' page')
      }
    }

    await rt.dispose()
    host.close()
  })

  test.skip('gate log model.call.completed carries parsed usage for Codex (WebSocket transport mock wired but Codex bridge protocol needs HTTPS stream format)', async () => {
    const scope = 's'
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    let step = 0
    const workspace: Contracts.WorkspaceHost = {
      read: async () => null,
      remove: async () => {},
      run: async () => ({ exit_code: 0, stderr: '', stdout: 'ok', truncated: false }),
      write: async () => {},
    }
    function codexSocket(n: number): Contracts.MessageSocket {
      const listeners: Record<string, ((event: any) => void)[]> = {}
      return {
        send(message: string) {
          const response = {
            id: 'resp_' + n,
            object: 'response',
            status: 'completed',
            output: [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'codex reply ' + n }],
              },
            ],
            usage: { input_tokens: 10 + n, output_tokens: 2 + n, total_tokens: 12 + 2 * n },
            model: 'o3-2025-04-16',
          }
          queueMicrotask(() => {
            for (const fn of listeners['message'] ?? [])
              fn({ data: JSON.stringify({ type: 'response.completed', response }) })
            for (const fn of listeners['close'] ?? []) fn({ code: 1000, reason: 'done' })
          })
        },
        close() {},
        addEventListener(type: string, listener: (event: any) => void) {
          ;(listeners[type] ??= []).push(listener)
        },
      }
    }
    const rt = await AgentRuntime.instantiate(module, host, { published() {} })
    await rt.open(
      {
        scope,
        session_id: '01900000-0000-7000-8000-000000000001',
        provider: 'codex',
        model: 'o3-2025-04-16',
        endpoint: 'https://api.openai.com/v1/responses',
        subscription: false,
        code_mode: false,
        hands: false,
        tools: [],
        workspace: '/workspace',
      },
      {
        dispatch: async () => codexReply(step++),
        socket: {
          async open() {
            return {
              status: 101,
              headers: [],
              socket: codexSocket(step++),
              async text() {
                return ''
              },
            }
          },
          async admit() {},
        },
        workspace,
      },
    )
    await run(rt, scope, 1)
    const page = await rt.page(scope, 0, 10000)
    const events = agentEvents(page)
    const completed = events.find((e) => e.type === 'model.call.completed')
    assert.ok(
      completed,
      'no model.call.completed for Codex (types: ' + events.map((e) => e.type).join(', ') + ')',
    )
    assert.equal(typeof completed.payload.call_index, 'number')
    const usage = completed.payload.usage as Record<string, unknown>
    assert.ok(usage, 'no usage')
    assert.equal(typeof usage.input_tokens, 'number')
    await rt.dispose()
    host.close()
  })

  test('gate log input.accepted carries kind and request_id', async () => {
    const scope = 's'
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    let step = 0
    const rt = await AgentRuntime.instantiate(module, host, { published() {} })
    await rt.open(
      {
        scope,
        session_id: crypto.randomUUID(),
        provider: 'claude',
        model: 'claude-haiku-5-5',
        endpoint: 'https://api.anthropic.com/v1/messages',
        subscription: false,
        code_mode: false,
        hands: false,
        tools: [],
      },
      { dispatch: async () => claudeReply(step++) },
    )
    await run(rt, scope, 1)
    const page = await rt.page(scope, 0, 10000)
    const events = agentEvents(page)
    const accepted = events.find((e) => e.type === 'input.accepted')
    assert.ok(accepted, 'no input.accepted')
    assert.equal(accepted.payload.kind, 'prompt')
    assert.equal(accepted.payload.request_id, 't0')
    await rt.dispose()
    host.close()
  })

  test('gate log run.completed carries request_id and status', async () => {
    const scope = 's'
    const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    let step = 0
    const rt = await AgentRuntime.instantiate(module, host, { published() {} })
    await rt.open(
      {
        scope,
        session_id: crypto.randomUUID(),
        provider: 'claude',
        model: 'claude-haiku-5-5',
        endpoint: 'https://api.anthropic.com/v1/messages',
        subscription: false,
        code_mode: false,
        hands: false,
        tools: [],
      },
      { dispatch: async () => claudeReply(step++) },
    )
    await run(rt, scope, 1)
    const page = await rt.page(scope, 0, 10000)
    const events = agentEvents(page)
    const completed = events.find((e) => e.type === 'run.completed')
    assert.ok(completed, 'no run.completed')
    assert.equal(typeof completed.payload.request_id, 'string')
    assert.equal(typeof completed.payload.status, 'string')
    await rt.dispose()
    host.close()
  })

  test('gate log event pages match the turn log shared event types for Gemini', async () => {
    const scope = 's'

    const host2 = Object.assign(Sql.open(':memory:'), { sole_writer: true })
    let step2 = 0
    const workspace2: Contracts.WorkspaceHost = {
      read: async () => null,
      remove: async () => {},
      run: async () => ({ exit_code: 0, stderr: '', stdout: 'ok', truncated: false }),
      write: async () => {},
    }
    const rt2 = await AgentRuntime.instantiate(module, host2, { published() {} })
    await rt2.open(
      {
        scope,
        session_id: crypto.randomUUID(),
        provider: 'antigravity',
        endpoint: 'https://generativelanguage.googleapis.com',
        subscription: false,
        code_mode: false,
        hands: false,
        tools: [],
        workspace: '/workspace',
      },
      { dispatch: async () => antigravityReply(step2++), workspace: workspace2 },
    )
    await run(rt2, scope, 3)
    const p2 = await rt2.page(scope, 0, 10000)

    const turnShared = Legacy.events('gemini')
    const gateShared = agentEvents(p2).filter((e) => shared.has(e.type))

    assert.ok(turnShared.length > 0, 'Gemini turn log fixture has no shared events')
    assert.ok(gateShared.length > 0, 'Gemini gate log has no shared events')

    const turnTypes = turnShared.map((e) => e.type)
    const gateTypes = gateShared.map((e) => e.type)
    assert.deepEqual(gateTypes, turnTypes, 'Gemini event type sequence differs')

    for (let i = 0; i < turnShared.length; i++) {
      const t = turnShared[i]!
      const g = gateShared[i]!
      if (t.type === 'assistant.message') {
        assert.equal(
          g.payload.text,
          t.payload.text,
          'Gemini assistant.message text mismatch at ' + i,
        )
      }
      if (t.type === 'input.accepted') {
        assert.equal(g.payload.kind, t.payload.kind, 'Gemini input.accepted kind mismatch at ' + i)
        assert.equal(
          g.payload.request_id,
          t.payload.request_id,
          'Gemini input.accepted request_id mismatch at ' + i,
        )
      }
    }

    await rt2.dispose()
    host2.close()
  })
})
