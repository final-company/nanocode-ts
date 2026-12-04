import * as Fs from 'node:fs'
import * as Path from 'node:path'
import { parseArgs } from 'node:util'

type Dispatch = (request: {
  body: Uint8Array | ReadableStream<Uint8Array> | string
}) => Promise<Response>

type Event = { payload: Record<string, unknown>; type: string }

type Host = {
  close(): void
  sole_writer?: boolean
  transaction(
    kind: string,
    operation: string,
    statements: readonly (readonly unknown[])[],
    access: string,
  ): unknown[][][]
}

type Runtime = {
  dispose(): Promise<void>
  drive(requestId: string): Promise<unknown>
  open(config: object, options: object): Promise<void>
  page(scope: string, after: number, limit: number): Promise<{ events: { event: unknown }[] }>
  pending(scope: string): Promise<{ report: { request_id: string } }[]>
  submit(scope: string, input: object): Promise<unknown>
  turn(scope: string, requestId: string): Promise<{ report: { status: string } } | null>
}

type Session = { session_id: string; statements: string[] }

const { values } = parseArgs({
  options: {
    dist: { type: 'string' },
    output: {
      default: Path.join(import.meta.dirname, '..', 'test', 'legacy-fixtures.json'),
      type: 'string',
    },
  },
})
if (!values.dist)
  throw new Error('--dist names an old release dist directory, such as ~/rel/e60586f/package/dist')

const dist = Path.resolve(values.dist)
const { AgentRuntime } = (await import(Path.join(dist, 'index.js'))) as {
  AgentRuntime: {
    instantiate(module: WebAssembly.Module, host: Host, options: object): Promise<Runtime>
  }
}
const { Sql } = (await import(Path.join(dist, 'node', 'index.js'))) as {
  Sql: { open(file: string): Host }
}
const module = await WebAssembly.compile(Fs.readFileSync(Path.join(dist, 'nanocode_wasm.wasm')))
const build = JSON.parse(Fs.readFileSync(Path.join(dist, 'nanocode-wasm.json'), 'utf8')) as unknown

const encoder = new TextEncoder()

const echoTool = {
  description: 'Echoes text',
  effect: 'none',
  name: 'echo',
  parameters: { properties: { value: { type: 'string' } }, required: ['value'], type: 'object' },
}

const legacyTables = ['nanocode_checkpoint', 'nanocode_formats', 'nanocode_log']

const readTool = {
  description: 'Reads a file',
  effect: 'none',
  name: 'Read',
  parameters: {
    properties: { file_path: { type: 'string' } },
    required: ['file_path'],
    type: 'object',
  },
}

const nodeSession = '01a22500-0000-7000-8000-000000000003'

function sse(events: readonly (readonly [string, object])[]): Response {
  const body = events
    .map((entry) => 'event: ' + entry[0] + '\ndata: ' + JSON.stringify(entry[1]) + '\n\n')
    .join('')
  return new Response(encoder.encode(body), { headers: { 'content-type': 'text/event-stream' } })
}

function messageStart(step: number, inputTokens: number) {
  return [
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
        usage: { input_tokens: inputTokens, output_tokens: 0 },
      },
      type: 'message_start',
    },
  ] as const
}

function claudeText(step: number, text: string, usage = { input: 8, output: 1 }): Response {
  return sse([
    messageStart(step, usage.input),
    [
      'content_block_start',
      { content_block: { text: '', type: 'text' }, index: 0, type: 'content_block_start' },
    ],
    [
      'content_block_delta',
      { delta: { text, type: 'text_delta' }, index: 0, type: 'content_block_delta' },
    ],
    ['content_block_stop', { index: 0, type: 'content_block_stop' }],
    [
      'message_delta',
      {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        type: 'message_delta',
        usage: { output_tokens: usage.output },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ])
}

function claudeTool(step: number, callId: string, input: object, name = 'echo'): Response {
  return sse([
    messageStart(step, 8),
    [
      'content_block_start',
      {
        content_block: { id: callId, input: {}, name, type: 'tool_use' },
        index: 0,
        type: 'content_block_start',
      },
    ],
    [
      'content_block_delta',
      {
        delta: { partial_json: JSON.stringify(input), type: 'input_json_delta' },
        index: 0,
        type: 'content_block_delta',
      },
    ],
    ['content_block_stop', { index: 0, type: 'content_block_stop' }],
    [
      'message_delta',
      {
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        type: 'message_delta',
        usage: { output_tokens: 4 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ])
}

function antigravity(step: number): Response {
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

function counter(reply: (step: number) => Response): Dispatch {
  let step = 0
  return async () => reply(step++)
}

function claudeConfig(options: { scope: string; sessionId: string; tools?: readonly object[] }) {
  return {
    code_mode: false,
    endpoint: 'https://api.anthropic.com/v1/messages',
    hands: false,
    model: 'claude-haiku-5-5',
    provider: 'claude',
    scope: options.scope,
    session_id: options.sessionId,
    subscription: false,
    tools: options.tools ?? [],
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function memory(): Host {
  return Object.assign(Sql.open(':memory:'), { sole_writer: true })
}

function hello(from: number, count: number) {
  const ids = Array.from({ length: count }, (_, index) => 't' + (from + index))
  return { ids, prompts: ids.map((id) => 'hello ' + id.slice(1)) }
}

function rename(host: Host, from: string, to: string) {
  host.transaction('log', 'rename', [['ALTER TABLE ' + from + ' RENAME TO ' + to]], 'write')
}

async function phase(
  host: Host,
  options: {
    config: object
    dispatch: Dispatch
    gateLog: boolean
    ids: readonly string[]
    memoryBudget?: number
    prompts: readonly string[]
    scope: string
    tool?: ((request: { input: unknown }) => Promise<{ content: string }>) | undefined
    unfinished?: { id: string; prompt: string }
  },
) {
  const runtime = await AgentRuntime.instantiate(module, host, {
    gate_log: options.gateLog,
    ...(options.gateLog ? { log_retained_turns: 16 } : {}),
    ...(options.memoryBudget === undefined ? {} : { memory_budget: options.memoryBudget }),
    published() {},
  })
  await runtime.open(options.config, {
    dispatch: options.dispatch,
    ...(options.tool ? { tool: options.tool } : {}),
  })
  for (let index = 0; index < options.ids.length; index++) {
    const id = options.ids[index]!
    await runtime.submit(options.scope, {
      metadata: {},
      prompt: options.prompts[index]!,
      request_id: id,
    })
    for (;;) {
      const next = (await runtime.pending(options.scope))[0]
      if (!next) break
      await runtime.drive(next.report.request_id)
    }

    const status = (await runtime.turn(options.scope, id))?.report.status
    if (status !== 'completed') throw new Error('turn ' + id + ' ended ' + status)
  }

  if (options.unfinished)
    await runtime.submit(options.scope, {
      metadata: {},
      prompt: options.unfinished.prompt,
      request_id: options.unfinished.id,
    })
  await runtime.dispose()
}

function dump(host: Host, options: { sessionId: string; tables?: readonly string[] }): Session {
  const master = host.transaction(
    'log',
    'fixture_master',
    [
      [
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'",
      ],
    ],
    'read',
  )[0]!
  const kept = master.filter((row) => !options.tables || options.tables.includes(String(row[2])))
  const statements: string[] = []
  for (const row of kept) {
    const sql = String(row[3])
    if (row[0] === 'table')
      statements.push(sql.replace(/^CREATE TABLE /, 'CREATE TABLE IF NOT EXISTS '))
    else if (row[0] === 'index')
      statements.push(sql.replace(/^CREATE INDEX /, 'CREATE INDEX IF NOT EXISTS '))
  }

  for (const row of kept) {
    if (row[0] !== 'table') continue
    const table = String(row[1])
    const columns = host
      .transaction(
        'log',
        'fixture_columns',
        [['SELECT name FROM pragma_table_info(?1)', table]],
        'read',
      )[0]!
      .map((column) => 'quote("' + String(column[0]) + '")')
    const rows = host.transaction(
      'log',
      'fixture_rows',
      [
        [
          'SELECT \'INSERT OR REPLACE INTO "' +
            table +
            '" VALUES (\' || ' +
            columns.join(" || ',' || ") +
            " || ')' FROM \"" +
            table +
            '"',
        ],
      ],
      'read',
    )[0]!
    for (const insert of rows) statements.push(String(insert[0]))
  }

  return { session_id: options.sessionId, statements }
}

function load(host: Host, session: Session) {
  host.transaction(
    'log',
    'fixture_load',
    session.statements.map((statement) => [statement]),
    'write',
  )
}

function copy(session: Session): Host {
  const host = memory()
  load(host, session)
  return host
}

async function nodeChains() {
  const config = claudeConfig({ scope: 's', sessionId: nodeSession })
  const host = memory()
  await phase(host, {
    config,
    dispatch: counter((step) => claudeText(step, 'reply ' + step)),
    gateLog: false,
    scope: 's',
    ...hello(0, 2),
  })
  const turnLog = dump(host, { sessionId: nodeSession })
  await sleep(5)

  const split = copy(turnLog)
  rename(split, 'nanocode_log', 'nanocode_log_hidden')
  await phase(split, {
    config,
    dispatch: counter((step) => claudeText(step, 'reply_p2_' + step)),
    gateLog: true,
    scope: 's',
    ...hello(2, 1),
  })
  rename(split, 'nanocode_log_hidden', 'nanocode_log')
  const oneGate = dump(split, { sessionId: nodeSession })
  rename(split, 'nanocode_log', 'nanocode_log_hidden')
  await phase(split, {
    config,
    dispatch: counter((step) => claudeText(step, 'reply_p2_' + (step + 1))),
    gateLog: true,
    scope: 's',
    ...hello(3, 1),
  })
  rename(split, 'nanocode_log_hidden', 'nanocode_log')
  const twoGates = dump(split, { sessionId: nodeSession })
  await sleep(5)
  await phase(split, {
    config,
    dispatch: counter((step) => claudeText(step, 'reply_p3_' + step)),
    gateLog: false,
    scope: 's',
    ...hello(4, 2),
  })
  const splitBrain = dump(split, { sessionId: nodeSession })
  split.close()

  await phase(host, {
    config,
    dispatch: counter((step) => claudeText(step + 2, 'reply ' + (step + 2))),
    gateLog: true,
    scope: 's',
    ...hello(2, 2),
  })
  host.transaction(
    'log',
    'drop_marker',
    [['DROP TABLE IF EXISTS nanocode_gatelog_migrated']],
    'write',
  )
  const rollbackNoPost = dump(host, { sessionId: nodeSession })
  await phase(host, {
    config,
    dispatch: counter((step) => claudeText(step + 4, 'reply ' + (step + 4))),
    gateLog: false,
    scope: 's',
    ...hello(4, 2),
  })
  const rollback = dump(host, { sessionId: nodeSession })
  host.close()

  return {
    rollback,
    'rollback-no-post': rollbackNoPost,
    'split-brain': splitBrain,
    'split-brain-no-rollback': twoGates,
    'split-brain-one-gate': oneGate,
    'turn-log-2': turnLog,
  }
}

async function splitBrainTools() {
  const host = memory()
  const config = claudeConfig({ scope: 's', sessionId: nodeSession, tools: [echoTool] })
  const tool = async (request: { input: unknown }) => ({
    content: 'echoed:' + JSON.stringify(request.input),
  })
  const reply = (era: string, toolStep: number, callId: string, value: string): Dispatch => {
    let step = 0
    return async () => {
      const current = step++
      if (current === toolStep) return claudeTool(current, callId, { value })
      return claudeText(current, 'reply_' + era + '_' + current)
    }
  }

  await phase(host, {
    config,
    dispatch: reply('p1', 1, 'call_t1', 'pre'),
    gateLog: false,
    scope: 's',
    tool,
    ...hello(0, 2),
  })
  await sleep(5)
  rename(host, 'nanocode_log', 'nanocode_log_hidden')
  await phase(host, {
    config,
    dispatch: reply('p2', 0, 'call_t2', 'bce'),
    gateLog: true,
    scope: 's',
    tool,
    ...hello(2, 2),
  })
  rename(host, 'nanocode_log_hidden', 'nanocode_log')
  await sleep(5)
  await phase(host, {
    config,
    dispatch: reply('p3', 0, 'call_t4', 'post'),
    gateLog: false,
    scope: 's',
    tool,
    ...hello(4, 2),
  })

  const session = dump(host, { sessionId: nodeSession })
  host.close()
  return session
}

async function nonMonotonic() {
  const host = memory()
  const config = claudeConfig({ scope: 's', sessionId: nodeSession })
  const dispatch = () => counter((step) => claudeText(step, 'reply ' + step))
  await phase(host, {
    config,
    dispatch: dispatch(),
    gateLog: false,
    ids: ['z-pre-0', 'y-pre-1'],
    prompts: ['pre 0', 'pre 1'],
    scope: 's',
  })
  await sleep(15)
  rename(host, 'nanocode_log', 'nanocode_log_hidden')
  await phase(host, {
    config,
    dispatch: dispatch(),
    gateLog: true,
    ids: ['a-bce-2', 'b-bce-3'],
    prompts: ['bce 2', 'bce 3'],
    scope: 's',
  })
  rename(host, 'nanocode_log_hidden', 'nanocode_log')
  await sleep(15)
  await phase(host, {
    config,
    dispatch: dispatch(),
    gateLog: false,
    ids: ['m-post-4', 'c-post-5'],
    prompts: ['post 4', 'post 5'],
    scope: 's',
  })

  const session = dump(host, { sessionId: nodeSession })
  host.close()
  return session
}

async function inFlight(host: Host, options: { config: object; id: string; prompt: string }) {
  let reached!: () => void
  const held = new Promise<void>((resolve) => {
    reached = resolve
  })
  const runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
  await runtime.open(options.config, {
    dispatch: async () => claudeTool(0, 'toolu_in_flight', { file_path: '/in-flight' }, 'Read'),
    tools: {
      call: () => {
        reached()
        return new Promise<never>(() => {})
      },
    },
  })
  await runtime.submit('s', { metadata: {}, prompt: options.prompt, request_id: options.id })
  void runtime.drive(options.id)
  await held
}

async function strandedChains() {
  const config = claudeConfig({ scope: 's', sessionId: nodeSession, tools: [readTool] })
  const text = (from: number) => counter((step) => claudeText(step, 'reply ' + (from + step)))
  const host = memory()
  await phase(host, { config, dispatch: text(0), gateLog: false, scope: 's', ...hello(0, 2) })
  const turnLog = dump(host, { sessionId: nodeSession })

  const running = copy(turnLog)
  await inFlight(running, { config, id: 't2', prompt: 'hello 2' })
  const turnLogInFlight = dump(running, { sessionId: nodeSession })

  await phase(host, { config, dispatch: text(2), gateLog: true, scope: 's', ...hello(2, 1) })
  host.transaction(
    'log',
    'old_marker',
    [
      ['CREATE TABLE IF NOT EXISTS nanocode_gatelog_migrated (migrated_at TEXT NOT NULL)'],
      [
        "INSERT INTO nanocode_gatelog_migrated (migrated_at) SELECT datetime('now') WHERE NOT EXISTS (SELECT 1 FROM nanocode_gatelog_migrated)",
      ],
    ],
    'write',
  )
  await inFlight(host, { config, id: 't3', prompt: 'hello 3' })
  await phase(host, { config, dispatch: text(4), gateLog: true, scope: 's', ...hello(4, 1) })
  const stranded = dump(host, { sessionId: nodeSession })

  const queued = copy(turnLog)
  let release!: () => void
  let reached!: () => void
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  const called = new Promise<void>((resolve) => {
    reached = resolve
  })
  let step = 0
  const runtime = await AgentRuntime.instantiate(module, queued, {
    gate_log: false,
    published() {},
  })
  await runtime.open(config, {
    dispatch: async () =>
      step++ === 0
        ? claudeTool(0, 'toolu_queued', { file_path: '/queued' }, 'Read')
        : claudeText(step, 'reply ' + (step + 1)),
    tools: {
      call: async () => {
        reached()
        await released
        return 'read'
      },
    },
  })
  await runtime.submit('s', { metadata: {}, prompt: 'hello 2', request_id: 't2' })
  const driving = runtime.drive('t2')
  await called
  await runtime.submit('s', { metadata: {}, prompt: 'hello 3', request_id: 't3' })
  release()
  await driving
  for (;;) {
    const next = (await runtime.pending('s'))[0]
    if (!next) break
    await runtime.drive(next.report.request_id)
  }
  await runtime.dispose()
  const queuedTurn = dump(queued, { sessionId: nodeSession })

  return { 'queued-turn': queuedTurn, stranded, 'turn-log-in-flight': turnLogInFlight }
}

async function workerChain() {
  const sessionId = '01a22500-0000-7000-8000-00000000000a'
  const config = {
    ...claudeConfig({ scope: 'owner', sessionId }),
    claude_orchestration: 'direct',
  }
  const seed = (
    host: Host,
    options: { first: number; prompts: readonly string[]; unfinished?: string },
  ) =>
    phase(host, {
      config,
      dispatch: counter((step) => claudeText(step, 'seed reply ' + step)),
      gateLog: false,
      ids: options.prompts.map((_, index) => 'seed' + (options.first + index)),
      memoryBudget: 67108864,
      prompts: options.prompts,
      scope: 'owner',
      ...(options.unfinished
        ? { unfinished: { id: 'unfinished1', prompt: options.unfinished } }
        : {}),
    })

  const host = memory()
  await seed(host, { first: 1, prompts: ['legacy prompt 1'] })
  const one = dump(host, { sessionId, tables: legacyTables })
  await seed(host, { first: 2, prompts: ['legacy prompt 2'] })
  const two = dump(host, { sessionId, tables: legacyTables })
  await seed(host, { first: 4, prompts: ['turn log prompt 4'] })
  const four = dump(host, { sessionId, tables: legacyTables })
  host.close()

  const branch = copy(one)
  await seed(branch, { first: 2, prompts: [], unfinished: 'unfinished legacy mid-turn' })
  const midTurn = dump(branch, { sessionId, tables: legacyTables })
  branch.close()

  return {
    'worker-legacy-1': one,
    'worker-legacy-2': two,
    'worker-legacy-4': four,
    'worker-mid-turn': midTurn,
  }
}

async function events(options: {
  config: object
  dispatch: Dispatch
  workspace?: object
}): Promise<Event[]> {
  const host = memory()
  const runtime = await AgentRuntime.instantiate(module, host, { gate_log: false, published() {} })
  await runtime.open(options.config, {
    dispatch: options.dispatch,
    ...(options.workspace ? { workspace: options.workspace } : {}),
  })
  for (let index = 0; index < 3; index++) {
    await runtime.submit('s', { metadata: {}, prompt: 'hello ' + index, request_id: 't' + index })
    for (;;) {
      const next = (await runtime.pending('s'))[0]
      if (!next) break
      await runtime.drive(next.report.request_id)
    }
  }

  const page = await runtime.page('s', 0, 10000)
  await runtime.dispose()
  host.close()
  const shared = new Set([
    'assistant.message',
    'input.accepted',
    'run.completed',
    'run.started',
    'tool.call',
    'tool.result',
  ])
  return page.events.flatMap((entry) => {
    const outer = entry.event as {
      event?: { payload?: Record<string, unknown>; type?: string }
      source?: unknown
    }
    const inner = outer.event
    if (outer.source !== 'agent' || !inner?.type || !shared.has(inner.type)) return []
    const payload = inner.payload ?? {}
    if (inner.type === 'assistant.message')
      return [{ payload: { text: payload.text }, type: inner.type }]
    if (inner.type === 'input.accepted')
      return [{ payload: { kind: payload.kind, request_id: payload.request_id }, type: inner.type }]
    return [{ payload: {}, type: inner.type }]
  })
}

const sessions: Record<string, Session> = {
  ...(await nodeChains()),
  'non-monotonic': await nonMonotonic(),
  'split-brain-tools': await splitBrainTools(),
  ...(await strandedChains()),
  ...(await workerChain()),
}

const statements: string[] = []
const indices = new Map<string, number>()
const named: Record<string, { session_id: string; statements: number[] }> = {}
for (const name of Object.keys(sessions).sort()) {
  const session = sessions[name]!
  named[name] = {
    session_id: session.session_id,
    statements: session.statements.map((statement) => {
      const known = indices.get(statement)
      if (known !== undefined) return known
      indices.set(statement, statements.length)
      statements.push(statement)
      return statements.length - 1
    }),
  }
}

const fixtures = {
  build: {
    fingerprint: (build as { fingerprint: string }).fingerprint,
    nanocode_wasm: (build as { files: Record<string, string> }).files['nanocode_wasm.wasm'],
  },
  events: {
    claude: await events({
      config: claudeConfig({ scope: 's', sessionId: crypto.randomUUID() }),
      dispatch: counter((step) =>
        claudeText(step, 'reply ' + step, { input: 8 + step, output: 1 + step }),
      ),
    }),
    gemini: await events({
      config: {
        code_mode: false,
        endpoint: 'https://generativelanguage.googleapis.com',
        hands: false,
        provider: 'antigravity',
        scope: 's',
        session_id: crypto.randomUUID(),
        subscription: false,
        tools: [],
        workspace: '/workspace',
      },
      dispatch: counter(antigravity),
      workspace: {
        read: async () => null,
        remove: async () => {},
        run: async () => ({ exit_code: 0, stderr: '', stdout: 'ok', truncated: false }),
        write: async () => {},
      },
    }),
  },
  sessions: named,
  statements,
}

Fs.mkdirSync(Path.dirname(values.output), { recursive: true })
Fs.writeFileSync(values.output, JSON.stringify(fixtures) + '\n')
console.log(values.output + ' ' + Fs.statSync(values.output).size + ' bytes')
process.exit(0)
