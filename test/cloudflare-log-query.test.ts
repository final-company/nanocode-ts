import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { rolldown } from 'rolldown'
import workerdModule from 'workerd'

const workerd: string =
  typeof workerdModule === 'string'
    ? workerdModule
    : (workerdModule as unknown as { default: string }).default
const root = fileURLToPath(new URL('..', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'nanocode-log-query-cf-'))
const storage = join(dir, 'do')

type ClaudeTool = {
  name?: string
}

type ClaudeBlock = {
  type?: string
  tool_use_id?: string
  content?: string | readonly { type?: string; text?: string }[]
  text?: string
  is_error?: boolean
}

type ClaudeMessage = {
  role?: string
  content?: string | readonly ClaudeBlock[]
}

type ClaudeRequest = {
  model?: string
  tools?: readonly ClaudeTool[]
  messages?: readonly ClaudeMessage[]
}

type QueryOutput = {
  columns: readonly string[]
  rows: readonly (readonly (string | null)[])[]
  row_count: number
  truncated: boolean
}

type ToolCallSpec = {
  id: string
  name: string
  input: Record<string, unknown>
}

type TurnResponse = {
  status?: string
  request_id?: string
  error?: string
}

type MockHandler = (request: ClaudeRequest, callIndex: number) => string

function encodeSse(events: readonly (readonly [string, Record<string, unknown>])[]): string {
  return events
    .map(([name, data]) => 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n')
    .join('')
}

function textReplySse(messageId: string, replyText: string): string {
  return encodeSse([
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: messageId,
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 16, output_tokens: 0 },
        },
      },
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: replyText } },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 4 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ])
}

function toolUseSse(messageId: string, calls: readonly ToolCallSpec[]): string {
  const events: [string, Record<string, unknown>][] = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: messageId,
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 16, output_tokens: 0 },
        },
      },
    ],
  ]
  for (let index = 0; index < calls.length; index++) {
    const call = calls[index]
    if (!call) continue
    events.push([
      'content_block_start',
      {
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} },
      },
    ])
    events.push([
      'content_block_delta',
      {
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) },
      },
    ])
    events.push(['content_block_stop', { type: 'content_block_stop', index }])
  }
  events.push([
    'message_delta',
    {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { output_tokens: 12 },
    },
  ])
  events.push(['message_stop', { type: 'message_stop' }])
  return encodeSse(events)
}

function extractToolResults(request: ClaudeRequest): Map<string, { text: string; isError: boolean }> {
  const results = new Map<string, { text: string; isError: boolean }>()
  const messages = request.messages ?? []
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
      const content = block.content
      let text = ''
      if (typeof content === 'string') {
        text = content
      } else if (Array.isArray(content)) {
        text = content
          .map((item) => (typeof item.text === 'string' ? item.text : ''))
          .join('')
      }
      results.set(block.tool_use_id, { text, isError: block.is_error === true })
    }
  }
  return results
}

function toolNames(request: ClaudeRequest): string[] {
  return (request.tools ?? [])
    .map((tool) => tool.name)
    .filter((name): name is string => typeof name === 'string')
}

function parseQueryOutput(raw: string): QueryOutput {
  const parsed = JSON.parse(raw) as unknown
  assert.equal(typeof parsed, 'object')
  assert.notEqual(parsed, null)
  const record = parsed as Record<string, unknown>
  assert.ok(Array.isArray(record.columns), 'expected columns array in ' + raw)
  assert.ok(Array.isArray(record.rows), 'expected rows array in ' + raw)
  return parsed as QueryOutput
}

function rowByColumns(output: QueryOutput, rowIndex: number): Record<string, string | null> {
  const row = output.rows[rowIndex]
  assert.ok(row, 'missing row ' + rowIndex + ' in ' + JSON.stringify(output))
  const record: Record<string, string | null> = {}
  for (let index = 0; index < output.columns.length; index++) {
    const column = output.columns[index]
    if (column !== undefined) {
      record[column] = row[index] ?? null
    }
  }
  return record
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer))
  }
  return Buffer.concat(chunks)
}

async function bundle(mockPort: number): Promise<string> {
  const build = await rolldown({
    input: join(root, 'test', 'cloudflare-log-query.worker.ts'),
    platform: 'neutral',
    external: [/^cloudflare:/, /^node:/, /\.wasm$/],
    resolve: { conditionNames: ['workerd', 'worker', 'import', 'default'] },
    logLevel: 'silent',
  })
  const { output } = await build.generate({ format: 'esm' })
  await build.close()
  const modules: string[] = []
  const wasm = new Set<string>()
  for (const chunk of output) {
    if (chunk.type !== 'chunk') continue
    writeFileSync(join(dir, chunk.fileName), chunk.code)
    const name = JSON.stringify(chunk.fileName)
    const entry = '(name = ' + name + ', esModule = embed ' + name + ')'
    if (chunk.isEntry) modules.unshift(entry)
    else modules.push(entry)
    for (const one of [...chunk.imports, ...chunk.dynamicImports])
      if (one.endsWith('.wasm')) wasm.add(one)
  }
  for (const specifier of wasm) {
    const file = join(root, 'dist', basename(specifier))
    if (!existsSync(file)) continue
    copyFileSync(file, join(dir, basename(specifier)))
    modules.push(
      '(name = ' +
        JSON.stringify(specifier) +
        ', wasm = embed ' +
        JSON.stringify(basename(specifier)) +
        ')',
    )
  }
  assert.ok(wasm.has('nanocode-ts/nanocode_wasm.wasm'), 'bundle must import nanocode_wasm.wasm')
  mkdirSync(storage, { recursive: true })
  const config = join(dir, 'config.capnp')
  writeFileSync(
    config,
    [
      'using Workerd = import "/workerd/workerd.capnp";',
      'const config :Workerd.Config = (',
      '  services = [',
      '    (name = "main", worker = .worker),',
      '    (name = "storage", disk = (path = ' + JSON.stringify(storage) + ', writable = true)),',
      '    (name = "mock-claude", external = (address = "127.0.0.1:' +
        mockPort +
        '", http = ())),',
      '  ],',
      '  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")],',
      ');',
      'const worker :Workerd.Worker = (',
      '  modules = [' + modules.join(', ') + '],',
      '  compatibilityDate = "2026-10-01",',
      '  compatibilityFlags = ["nodejs_compat"],',
      '  bindings = [',
      '    (name = "GATE_STORE", durableObjectNamespace = "GateStore"),',
      '    (name = "MOCK_CLAUDE", service = "mock-claude"),',
      '  ],',
      '  durableObjectNamespaces = [',
      '    (className = "GateStore", uniqueKey = "nanocode-log-query-cloudflare", enableSql = true),',
      '  ],',
      '  durableObjectStorage = (localDisk = "storage"),',
      ');',
      '',
    ].join('\n'),
  )
  return config
}

function startWorkerd(config: string): Promise<{ url: string; proc: ChildProcess }> {
  const proc = spawn(workerd, ['serve', config, '--experimental', '--control-fd=3'], {
    cwd: dir,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  })
  let log = ''
  proc.stdout?.on('data', (chunk: Buffer) => {
    log += chunk.toString('utf8')
  })
  proc.stderr?.on('data', (chunk: Buffer) => {
    log += chunk.toString('utf8')
  })
  return new Promise((resolve, reject) => {
    let control = ''
    const fd3 = proc.stdio[3]
    assert.ok(fd3 && fd3 instanceof Readable, 'control-fd stream missing')
    fd3.on('data', (chunk: Buffer) => {
      control += chunk.toString('utf8')
      for (const line of control.split('\n')) {
        if (!line.trim()) continue
        try {
          const event = JSON.parse(line) as { event?: string; socket?: string; port?: number }
          if (event.event === 'listen' && event.socket === 'http' && typeof event.port === 'number')
            resolve({ url: 'http://127.0.0.1:' + event.port, proc })
        } catch {}
      }
    })
    proc.on('error', reject)
    proc.on('exit', (code) => reject(new Error('workerd exited ' + code + '\n' + log)))
  })
}

const queries = {
  turns: 'SELECT turn_id, prompt, response, status, outcome FROM nanocode_log_turns',
  toolCalls: "SELECT kind, tool, call_id, text FROM nanocode_log_events WHERE kind = 'tool_call'",
  grep: "SELECT scope, kind, snippet FROM nanocode_log_grep_events('WORKER_REPLY_0', '', '', 10)",
  count: "SELECT COUNT(*) FROM nanocode_log_events WHERE kind = 'tool_call'",
} as const

describe('WorkerRunner logQuery in Cloudflare workerd', { timeout: 120_000 }, () => {
  let mockServer: Server | undefined
  let workerServer: { url: string; proc: ChildProcess } | undefined
  let activeHandler: MockHandler | undefined
  let mockErrors: unknown[] = []
  let callCount = 0

  before(async () => {
    mockServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      try {
        const raw = await readBody(req)
        const encoding = req.headers['content-encoding']
        const bytes = encoding === 'gzip' ? gunzipSync(raw) : raw
        const parsed = JSON.parse(bytes.toString('utf8')) as ClaudeRequest
        assert.ok(activeHandler, 'no mock Claude handler registered')
        const sse = activeHandler(parsed, callCount++)
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
        res.end(sse)
      } catch (error) {
        mockErrors.push(error)
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: String(error) }))
      }
    })
    await new Promise<void>((resolve) => {
      mockServer!.listen(0, '127.0.0.1', () => resolve())
    })
    const address = mockServer.address() as AddressInfo
    const config = await bundle(address.port)
    workerServer = await startWorkerd(config)
  })

  after(async () => {
    const proc = workerServer?.proc
    workerServer = undefined
    if (proc && proc.exitCode === null) {
      const exited = new Promise((resolve) => proc.once('exit', resolve))
      proc.kill('SIGTERM')
      await exited
    }
    if (mockServer) {
      await new Promise<void>((resolve) => mockServer!.close(() => resolve()))
      mockServer = undefined
    }
    rmSync(dir, { recursive: true, force: true })
  })

  async function postTurn(
    prefix: 'warm' | 'cold' | 'disabled',
    session: string,
    requestId: string,
    prompt: string,
  ): Promise<TurnResponse> {
    assert.ok(workerServer, 'workerd is not running')
    const response = await fetch(
      workerServer.url + '/' + prefix + '/sessions/' + encodeURIComponent(session) + '/turns',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          request_id: requestId,
          prompt,
          claude_orchestration: 'direct',
        }),
      },
    )
    const body = (await response.json()) as TurnResponse
    assert.equal(response.status, 200, 'turn request failed: ' + JSON.stringify(body))
    return body
  }

  async function verifyLogQueryFlow(prefix: 'warm' | 'cold', session: string): Promise<void> {
    mockErrors = []
    callCount = 0
    const turn0Prompt = 'scan ' + prefix + ' alpha ledger'
    const captured: {
      turn1Tools?: string[]
      turns?: QueryOutput
      toolCalls?: QueryOutput
      grep?: QueryOutput
      count?: QueryOutput
    } = {}

    activeHandler = (request, step) => {
      const names = toolNames(request)
      if (step === 0) {
        assert.ok(names.includes('ledger_scan'), 'expected ledger_scan in ' + names.join(', '))
        assert.ok(names.includes('log_query'), 'expected log_query in ' + names.join(', '))
        return toolUseSse('msg_' + prefix + '_0a', [
          { id: 'toolu_worker_0', name: 'ledger_scan', input: { ledger_scan_arg: 'alpha' } },
        ])
      }
      if (step === 1) {
        const results = extractToolResults(request)
        const scan = results.get('toolu_worker_0')
        assert.ok(scan, 'missing tool_result for toolu_worker_0')
        assert.equal(scan.isError, false, 'ledger_scan failed: ' + scan.text)
        assert.ok(scan.text.includes('alpha'), 'unexpected ledger_scan result: ' + scan.text)
        return textReplySse('msg_' + prefix + '_0b', 'WORKER_REPLY_0')
      }
      if (step === 2) {
        captured.turn1Tools = names
        assert.ok(names.includes('log_query'), 'Turn 1 tools missing log_query: ' + names.join(', '))
        return toolUseSse('msg_' + prefix + '_1a', [
          { id: 'toolu_lq_turns', name: 'log_query', input: { sql: queries.turns } },
          { id: 'toolu_lq_calls', name: 'log_query', input: { sql: queries.toolCalls } },
          { id: 'toolu_lq_grep', name: 'log_query', input: { sql: queries.grep } },
          { id: 'toolu_lq_count', name: 'log_query', input: { sql: queries.count } },
        ])
      }
      if (step === 3) {
        const results = extractToolResults(request)
        const turnsRes = results.get('toolu_lq_turns')
        const callsRes = results.get('toolu_lq_calls')
        const grepRes = results.get('toolu_lq_grep')
        const countRes = results.get('toolu_lq_count')
        assert.ok(turnsRes && !turnsRes.isError, 'turns query failed: ' + JSON.stringify(turnsRes))
        assert.ok(callsRes && !callsRes.isError, 'tool_call query failed: ' + JSON.stringify(callsRes))
        assert.ok(grepRes && !grepRes.isError, 'grep query failed: ' + JSON.stringify(grepRes))
        assert.ok(countRes && !countRes.isError, 'count query failed: ' + JSON.stringify(countRes))
        captured.turns = parseQueryOutput(turnsRes.text)
        captured.toolCalls = parseQueryOutput(callsRes.text)
        captured.grep = parseQueryOutput(grepRes.text)
        captured.count = parseQueryOutput(countRes.text)
        return textReplySse('msg_' + prefix + '_1b', 'WORKER_REPLY_1')
      }
      throw new Error('unexpected Claude request step ' + step)
    }

    const turn0 = await postTurn(prefix, session, prefix + '-turn-0', turn0Prompt)
    assert.equal(turn0.status, 'completed', JSON.stringify(turn0))

    const turn1 = await postTurn(prefix, session, prefix + '-turn-1', 'query turn 0 logs')
    assert.equal(turn1.status, 'completed', JSON.stringify(turn1))

    assert.deepEqual(mockErrors, [])
    assert.equal(callCount, 4)
    assert.ok(captured.turn1Tools?.includes('log_query'))

    assert.ok(captured.turns, 'missing turns query result')
    const turnRows = captured.turns.rows.map((_, index) => rowByColumns(captured.turns!, index))
    const turn0Row = turnRows.find((row) => row.prompt === turn0Prompt)
    assert.ok(turn0Row, 'missing Turn 0 row in ' + JSON.stringify(turnRows))
    assert.equal(turn0Row.response, 'WORKER_REPLY_0')
    assert.equal(turn0Row.outcome, 'completed')
    assert.equal(turn0Row.status, 'finished')

    assert.ok(captured.toolCalls, 'missing toolCalls query result')
    const callRows = captured.toolCalls.rows.map((_, index) =>
      rowByColumns(captured.toolCalls!, index),
    )
    const scanRow = callRows.find((row) => row.call_id === 'toolu_worker_0')
    assert.ok(scanRow, 'missing toolu_worker_0 row in ' + JSON.stringify(callRows))
    assert.equal(scanRow.kind, 'tool_call')
    assert.equal(scanRow.tool, 'ledger_scan')
    assert.notEqual(scanRow.tool, '#0')

    assert.ok(captured.grep, 'missing grep query result')
    const grepRows = captured.grep.rows.map((_, index) => rowByColumns(captured.grep!, index))
    assert.ok(
      grepRows.some((row) => (row.snippet ?? '').includes('WORKER_REPLY_0')),
      'expected WORKER_REPLY_0 in grep rows: ' + JSON.stringify(grepRows),
    )

    assert.ok(captured.count, 'missing count query result')
    assert.equal(captured.count.rows.length, 1, JSON.stringify(captured.count))
    assert.equal(captured.count.rows[0]?.[0], '1', JSON.stringify(captured.count))
  }

  test('warm session (maxWarmSessions: 1) runs Turn 0 host tool and Turn 1 log_query over GateStore DO', async () => {
    await verifyLogQueryFlow('warm', 'warm-session-1')
  })

  test('cold session (maxWarmSessions: 0) resolves ledger_scan tool name and Turn 0 log_query after cold reopen', async () => {
    await verifyLogQueryFlow('cold', 'cold-session-1')
  })

  test('control arm (logQuery: false) does not expose log_query in Claude tools', async () => {
    mockErrors = []
    callCount = 0
    let seenTools: string[] = []
    activeHandler = (request, step) => {
      assert.equal(step, 0)
      seenTools = toolNames(request)
      return textReplySse('msg_disabled_0', 'DISABLED_REPLY')
    }

    const turn = await postTurn(
      'disabled',
      'disabled-session-1',
      'disabled-turn-0',
      'verify log_query absent',
    )
    assert.equal(turn.status, 'completed', JSON.stringify(turn))
    assert.deepEqual(mockErrors, [])
    assert.equal(callCount, 1)
    assert.ok(seenTools.includes('ledger_scan'), 'expected ledger_scan in ' + seenTools.join(', '))
    assert.ok(!seenTools.includes('log_query'), 'unexpected log_query in ' + seenTools.join(', '))
  })
})
