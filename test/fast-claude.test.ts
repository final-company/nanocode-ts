import * as assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import * as AgentRuntime from '../src/AgentRuntime.ts'
import * as Sql from '../src/cloudflare/Sql.ts'

const wasm = await WebAssembly.compile(
  readFileSync(new URL('../dist/nanocode_wasm_gates.wasm', import.meta.url)),
)

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function openSqlite(path: string) {
  rmSync(path, { force: true })
  const db = new DatabaseSync(path)
  const storage = {
    sql: {
      exec(query: string, ...values: unknown[]) {
        const st = db.prepare(query)
        st.setReturnArrays(true)
        const norm = values.map((v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v))
        const rows = st.all(...(norm as never[]))
        return {
          raw: () => rows[Symbol.iterator](),
          rowsRead: rows.length,
          rowsWritten: query.trim().toUpperCase().startsWith('SELECT') ? 0 : 1,
        }
      },
    },
    transactionSync<T>(fn: () => T): T {
      db.exec('BEGIN IMMEDIATE')
      try {
        const r = fn()
        db.exec('COMMIT')
        return r
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    },
  }
  return { db, sql: Sql.create(storage as never) }
}

function makeMockDispatch(onRequest?: (body: string) => void) {
  let call = 0
  return async (req: { body: Uint8Array | ReadableStream<Uint8Array> }) => {
    const bytes =
      req.body instanceof Uint8Array
        ? req.body
        : new Uint8Array(await new Response(req.body).arrayBuffer())
    const text = decoder.decode(bytes)
    onRequest?.(text)
    const id = call++
    const isRound1 =
      !text.includes('"tool_use_id":"toolu_fc_' + (id - 1) + '"') && !text.endsWith('"}]}]}')
    const needTool = text.lastIndexOf('"type":"tool_result"') < text.lastIndexOf('"text":"prompt-')
    const events = text.includes('"compaction":{"type":"summarize"}')
      ? [
          [
            'message_start',
            {
              type: 'message_start',
              message: {
                id: 'msg_' + id,
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-4-6',
                content: [],
                stop_reason: null,
                usage: { input_tokens: 150, output_tokens: 0 },
              },
            },
          ],
          [
            'content_block_start',
            {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'compaction', content: 'compact-summary', signature: 'sig' },
            },
          ],
          ['content_block_stop', { type: 'content_block_stop', index: 0 }],
          [
            'message_delta',
            {
              type: 'message_delta',
              delta: { stop_reason: 'compaction' },
              usage: { output_tokens: 1 },
            },
          ],
          ['message_stop', { type: 'message_stop' }],
        ]
      : needTool
        ? [
            [
              'message_start',
              {
                type: 'message_start',
                message: {
                  id: 'msg_' + id,
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-sonnet-4-6',
                  content: [],
                  stop_reason: null,
                  usage: { input_tokens: 100, output_tokens: 0 },
                },
              },
            ],
            [
              'content_block_start',
              {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'tool_use', id: 'toolu_fc_' + id, name: 'read', input: {} },
              },
            ],
            [
              'content_block_delta',
              {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'input_json_delta', partial_json: '{"path":"a.txt"}' },
              },
            ],
            ['content_block_stop', { type: 'content_block_stop', index: 0 }],
            [
              'message_delta',
              {
                type: 'message_delta',
                delta: { stop_reason: 'tool_use' },
                usage: { output_tokens: 5 },
              },
            ],
            ['message_stop', { type: 'message_stop' }],
          ]
        : [
            [
              'message_start',
              {
                type: 'message_start',
                message: {
                  id: 'msg_' + id,
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-sonnet-4-6',
                  content: [],
                  stop_reason: null,
                  usage: { input_tokens: 120, output_tokens: 0 },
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
                delta: { type: 'text_delta', text: 'Done ' + id },
              },
            ],
            ['content_block_stop', { type: 'content_block_stop', index: 0 }],
            [
              'message_delta',
              {
                type: 'message_delta',
                delta: { stop_reason: 'end_turn' },
                usage: { output_tokens: 4 },
              },
            ],
            ['message_stop', { type: 'message_stop' }],
          ]
    void isRound1
    const sse = events
      .map(([e, d]) => 'event: ' + e + '\ndata: ' + JSON.stringify(d) + '\n\n')
      .join('')
    return new Response(encoder.encode(sse), {
      headers: { 'content-type': 'text/event-stream', 'request-id': 'req_' + id },
    })
  }
}

async function runTurn(rt: AgentRuntime.AgentRuntime, requestId: string, prompt: string) {
  assert.equal((await rt.pending('s')).length, 0)
  const sub = await rt.submit('s', { metadata: {}, prompt, request_id: requestId })
  assert.equal(sub.submitted, 'accepted')
  for (;;) {
    const next = (await rt.pending('s'))[0]
    if (!next) break
    const d = await rt.drive(next.report.request_id)
    if (d.waiting) await new Promise((r) => setTimeout(r, 1))
  }
  const view = await rt.turn('s', requestId)
  assert.equal(view?.report.status, 'completed')
  return view!
}

test('FastClaude gatelog rows are 100% bidirectionally interoperable with full Rust runtime', async () => {
  const dbPath = join(tmpdir(), 'fast-claude-interop-' + Date.now() + '.sqlite')
  const { db, sql } = openSqlite(dbPath)
  const READ_TOOL = {
    description: 'Read a file',
    effect: 'none' as const,
    name: 'read',
    parameters: { properties: { path: { type: 'string' } }, type: 'object' },
  }
  const sessionId = '5e55104e-0800-4320-8000-00000000f00d'
  const baseCfg = {
    auto_compact_window_tokens: 200000,
    claude_orchestration: 'direct' as const,
    code_mode: false,
    endpoint: 'https://api.anthropic.com/v1/messages',
    model: 'claude-sonnet-4-6',
    provider: 'claude' as const,
    scope: 's',
    session_id: sessionId,
    subscription: false,
    tools: [READ_TOOL],
  }

  try {
    // 1. Write turns 0 & 1 via FastClaude
    let rt = await AgentRuntime.instantiate(wasm, sql, {
      live() {},
      log_restarts: 4,
      log_retained_turns: 8,
      memory_budget: Sql.valueLimitBytes,
      published() {},
      resume: true,
      wake() {},
    })
    await rt.open(baseCfg, {
      dispatch: makeMockDispatch(),
      tools: { call: async () => 'file-content-alpha' },
    })
    await runTurn(rt, 't-0', 'prompt-zero')
    await runTurn(rt, 't-1', 'prompt-one')
    // Duplicate submit is idempotent
    const dup = await rt.submit('s', { metadata: {}, prompt: 'prompt-one', request_id: 't-1' })
    assert.equal(dup.submitted, 'existing')
    await rt.dispose()

    // 2. Reopen SAME SQLite DB with FULL Rust runtime (via instructions) and run turn 2
    let rustBody = ''
    rt = await AgentRuntime.instantiate(wasm, sql, {
      live() {},
      log_restarts: 4,
      log_retained_turns: 8,
      memory_budget: Sql.valueLimitBytes,
      published() {},
      resume: true,
      wake() {},
    })
    await rt.open(baseCfg, {
      instructions: 'Force full Rust recovery check',
      dispatch: makeMockDispatch((b) => {
        rustBody = b
      }),
      tools: { call: async () => 'file-content-beta' },
    })
    await runTurn(rt, 't-2', 'prompt-two')
    await rt.dispose()
    assert.ok(rustBody.includes('prompt-zero'), 'full Rust saw FastClaude turn 0')
    assert.ok(rustBody.includes('prompt-one'), 'full Rust saw FastClaude turn 1')
    assert.ok(rustBody.includes('file-content-alpha'), 'full Rust saw FastClaude tool output')

    // 3. Reopen SAME SQLite DB with FastClaude again and run turn 3
    let fastBody = ''
    rt = await AgentRuntime.instantiate(wasm, sql, {
      live() {},
      log_restarts: 4,
      log_retained_turns: 8,
      memory_budget: Sql.valueLimitBytes,
      published() {},
      resume: true,
      wake() {},
    })
    await rt.open(baseCfg, {
      dispatch: makeMockDispatch((b) => {
        fastBody = b
      }),
      tools: { call: async () => 'file-content-gamma' },
    })
    await runTurn(rt, 't-3', 'prompt-three')
    await rt.dispose()
    assert.ok(fastBody.includes('prompt-zero'), 'FastClaude saw turn 0')
    assert.ok(fastBody.includes('prompt-two'), 'FastClaude saw full-Rust turn 2')
    assert.ok(fastBody.includes('file-content-beta'), 'FastClaude saw full-Rust tool output')
  } finally {
    db.close()
    rmSync(dbPath, { force: true })
  }
})

test('manual compact on a FastClaude session hands later turns to the full Rust runtime', async () => {
  const dbPath = join(tmpdir(), 'fast-claude-compact-' + Date.now() + '.sqlite')
  const { db, sql } = openSqlite(dbPath)
  const cfg = {
    auto_compact_window_tokens: 200000,
    claude_orchestration: 'direct' as const,
    code_mode: false,
    endpoint: 'https://api.anthropic.com/v1/messages',
    model: 'claude-sonnet-4-6',
    provider: 'claude' as const,
    scope: 's',
    session_id: '5e55104e-0800-4320-8000-00000000c0de',
    subscription: false,
    tools: [
      {
        description: 'Read a file',
        effect: 'none' as const,
        name: 'read',
        parameters: { properties: { path: { type: 'string' } }, type: 'object' },
      },
    ],
  }
  const bodies: string[] = []
  const open = async () => {
    const rt = await AgentRuntime.instantiate(wasm, sql, {
      live() {},
      log_restarts: 4,
      log_retained_turns: 8,
      memory_budget: Sql.valueLimitBytes,
      published() {},
      resume: true,
      wake() {},
    })
    await rt.open(cfg, {
      dispatch: makeMockDispatch((b) => bodies.push(b)),
      tools: { call: async () => 'file-content' },
    })
    return rt
  }
  const sent = async (rt: AgentRuntime.AgentRuntime, requestId: string, prompt: string) => {
    const from = bodies.length
    await runTurn(rt, requestId, prompt)
    return bodies.slice(from)
  }

  try {
    let rt = await open()
    await sent(rt, 't-0', 'prompt-zero')
    await sent(rt, 't-1', 'prompt-one')
    assert.deepEqual(await rt.compact(), { compacted: true })
    const afterCompact = await sent(rt, 't-2', 'prompt-two')
    assert.ok(afterCompact.length > 0)
    for (const body of afterCompact) {
      assert.ok(body.includes('compact-summary'), 'turn after compact sends the summary')
      assert.ok(!body.includes('prompt-zero'), 'turn after compact drops compacted turns')
    }
    await rt.dispose()

    rt = await open()
    const resumed = await sent(rt, 't-3', 'prompt-three')
    await rt.dispose()
    for (const body of resumed) {
      assert.ok(body.includes('compact-summary'), 'resumed turn sends the summary')
      assert.ok(body.includes('prompt-two'), 'resumed turn sends the turn after compact')
      assert.ok(!body.includes('prompt-zero'), 'resumed turn drops compacted turns')
    }
  } finally {
    db.close()
    rmSync(dbPath, { force: true })
  }
})
