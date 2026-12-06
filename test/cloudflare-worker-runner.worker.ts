import wasm from 'nanocode-ts/nanocode_wasm.wasm'
import type * as Contracts from '../src/Contracts.ts'
import * as Remote from '../src/Remote.ts'
import * as App from '../src/cloudflare/internal/AppEntry.ts'
import * as Forward from '../src/cloudflare/Forward.ts'
import * as GateStore from '../src/cloudflare/internal/GateStore.ts'
import type * as Lease from '../src/cloudflare/internal/Lease.ts'
import * as RemoteSql from '../src/cloudflare/internal/RemoteSql.ts'
import * as SessionMigration from '../src/cloudflare/internal/SessionMigration.ts'
import * as WorkerRunner from '../src/cloudflare/internal/WorkerRunner.ts'

type Env = App.Env & {
  ACCESS_TOKEN: string
  BEGIN_DELAY_MS?: string
  CHILD_DELAY_MS?: string
  CHILD_FINAL_DELAY_MS?: string
  GATE_STORE: DurableObjectNamespace<GateStore.Store>
  LOG_URL?: string
  MODEL_DELAY_FIXED_MS?: string
  PYTHON_SCI?: string
  REMOTE_CHILDREN?: string
  SUBSCRIBED?: string
  SUBSCRIPTION_DELAY_MS?: string
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const recordedRequests = new Map<
  string,
  {
    messages: unknown[]
    model?: string
    output_config?: unknown
    reasoning?: unknown
    subscription: boolean
  }[]
>()
const recordedAborts = new Map<string, number>()

function sse(events: readonly [string, unknown][]): Response {
  const body = events
    .map((entry) => `event: ${entry[0]}\ndata: ${JSON.stringify(entry[1])}\n\n`)
    .join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      const record = part as { content?: unknown; text?: unknown } | null
      return typeof record?.text === 'string'
        ? record.text
        : typeof record?.content === 'string'
          ? record.content
          : ''
    })
    .join('')
}

let modelSeq = 0

// A Codex (Responses API) reply: one assistant message.
function responsesReply(model: string | undefined): Response {
  modelSeq++
  const id = 'resp_' + modelSeq
  const item = {
    content: [{ text: 'codex reply', type: 'output_text' }],
    id: 'msg_' + modelSeq,
    role: 'assistant',
    status: 'completed',
    type: 'message',
  }
  const events = [
    { response: { id, status: 'in_progress' }, type: 'response.created' },
    {
      item: { ...item, content: [], status: 'in_progress' },
      output_index: 0,
      type: 'response.output_item.added',
    },
    {
      content_index: 0,
      delta: 'codex reply',
      item_id: item.id,
      output_index: 0,
      type: 'response.output_text.delta',
    },
    { item, output_index: 0, type: 'response.output_item.done' },
    {
      response: {
        id,
        model: model ?? 'gpt-6.1-sol',
        output: [item],
        status: 'completed',
        usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
      },
      type: 'response.completed',
    },
  ]
  return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req_' + id },
  })
}

async function fakeModel(
  request: Request,
  env: Env,
  forwarded?: App.ModelDispatch | App.SocketDispatch,
): Promise<Response> {
  const url = new URL(request.url)
  if (url.pathname === '/warm' || url.pathname === '/prime')
    return new Response(null, { status: 204 })
  if (url.pathname === '/metrics') return Response.json({ ok: true })
  const header = request.headers.get('x-nanocode-model')
  const dispatch =
    forwarded ??
    (header
      ? (JSON.parse(header) as { authority?: { session_name?: string }; subscription?: boolean })
      : {})
  const sessionName = dispatch.authority?.session_name ?? 'default'
  const raw = await request.text()
  const body = JSON.parse(raw) as {
    input?: unknown[]
    messages?: { content: unknown; role: string }[]
    model?: string
    output_config?: unknown
    reasoning?: unknown
  }
  const list = recordedRequests.get(sessionName) ?? []
  if (Array.isArray(body.input)) {
    list.push({
      messages: body.input,
      model: body.model,
      reasoning: body.reasoning,
      subscription: dispatch.subscription === true,
    })
    recordedRequests.set(sessionName, list)
    return responsesReply(body.model)
  }
  const messages = body.messages ?? []
  list.push({
    messages,
    model: body.model,
    output_config: body.output_config,
    subscription: dispatch.subscription === true,
  })
  recordedRequests.set(sessionName, list)

  const delay = Number(env.MODEL_DELAY_FIXED_MS ?? '0')
  if (delay > 0) await sleep(delay)

  const last = messages[messages.length - 1]
  const lastBlocks = Array.isArray(last?.content)
    ? (last.content as { content?: unknown; type?: string }[])
    : []
  const toolResult = lastBlocks.find((block) => block.type === 'tool_result')
  const promptText =
    [...messages]
      .reverse()
      .map((message) => (message.role === 'user' ? textOf(message.content) : ''))
      .find((value) => value.length > 0) ?? ''

  if (!toolResult && promptText.includes('HANG_BEFORE_HEADERS'))
    return await new Promise<Response>((_, reject) => {
      const onAbort = () => {
        recordedAborts.set(sessionName, (recordedAborts.get(sessionName) ?? 0) + 1)
        reject(new Error('model request aborted'))
      }
      if (request.signal.aborted) {
        onAbort()
        return
      }
      request.signal.addEventListener('abort', onAbort, { once: true })
    })
  if (!toolResult && promptText.includes('HANG_STREAM'))
    return new Response(new ReadableStream({ start() {} }), {
      headers: { 'content-type': 'text/event-stream' },
    })
  if (!toolResult && promptText.includes('REJECT_400'))
    return Response.json(
      { error: { message: 'prompt is too long', type: 'invalid_request_error' }, type: 'error' },
      { status: 400 },
    )

  modelSeq++
  const id = 'msg_' + modelSeq
  const useTool = !toolResult && promptText.includes('USE_TOOL')
  const bash = !toolResult && /USE_BASH (.+)$/.exec(promptText)?.[1]
  const firstUserText =
    messages
      .map((message) => (message.role === 'user' ? textOf(message.content) : ''))
      .find((value) => value.length > 0) ?? ''
  const execCode = !toolResult
    ? /USE_EXEC(?:_AFTER_CRASH)? (.+)$/.exec(promptText)?.[1]
    : firstUserText.includes('USE_EXEC_AFTER_CRASH') &&
        textOf(toolResult.content).includes('interrupted by a host crash')
      ? /USE_EXEC_AFTER_CRASH (.+)$/.exec(firstUserText)?.[1]
      : undefined
  const block: [unknown, unknown] = execCode
    ? [
        { id: 'toolu_' + modelSeq, input: {}, name: 'exec', type: 'tool_use' },
        {
          partial_json: JSON.stringify({ code: execCode }),
          type: 'input_json_delta',
        },
      ]
    : bash
      ? [
          { id: 'toolu_' + modelSeq, input: {}, name: 'Bash', type: 'tool_use' },
          { partial_json: JSON.stringify({ command: bash }), type: 'input_json_delta' },
        ]
      : useTool
        ? [
            { id: 'toolu_' + modelSeq, input: {}, name: 'Lookup', type: 'tool_use' },
            {
              partial_json: JSON.stringify({ key: 'alpha' }),
              type: 'input_json_delta',
            },
          ]
        : [
            { text: '', type: 'text' },
            { text: 'reply:' + promptText.slice(0, 64), type: 'text_delta' },
          ]

  return sse([
    [
      'message_start',
      {
        message: {
          content: [],
          id,
          model: body.model ?? 'claude-haiku-5-5',
          role: 'assistant',
          stop_reason: null,
          stop_sequence: null,
          type: 'message',
          usage: { input_tokens: Math.ceil(raw.length / 4), output_tokens: 0 },
        },
        type: 'message_start',
      },
    ],
    ['content_block_start', { content_block: block[0], index: 0, type: 'content_block_start' }],
    ['content_block_delta', { delta: block[1], index: 0, type: 'content_block_delta' }],
    ['content_block_stop', { index: 0, type: 'content_block_stop' }],
    [
      'message_delta',
      {
        delta: {
          stop_reason: useTool || bash || execCode ? 'tool_use' : 'end_turn',
          stop_sequence: null,
        },
        type: 'message_delta',
        usage: { output_tokens: 4 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ])
}

type Block = { content?: unknown; id?: string; input?: unknown; name?: string; type?: string }

function blocks(message: { content: unknown }): Block[] {
  return Array.isArray(message.content) ? (message.content as Block[]) : []
}

async function record(env: Env, entry: Record<string, unknown>): Promise<void> {
  if (env.LOG_URL)
    await (await fetch(env.LOG_URL, { body: JSON.stringify(entry), method: 'POST' })).body?.cancel()
}

async function childrenModel(
  request: Request,
  env: Env,
  forwarded?: App.ModelDispatch | App.SocketDispatch,
): Promise<Response> {
  const url = new URL(request.url)
  if (url.pathname === '/warm' || url.pathname === '/prime')
    return new Response(null, { status: 204 })
  if (url.pathname === '/metrics') return Response.json({ ok: true })
  const body = (await request.json()) as {
    messages?: { content: unknown; role: string }[]
    model?: string
  }
  const messages = body.messages ?? []
  const prompt = textOf(messages.find((message) => message.role === 'user')?.content)
  const uses = messages.flatMap((message) =>
    message.role === 'assistant'
      ? blocks(message).filter((block) => block.type === 'tool_use')
      : [],
  )
  const child = /child task (\d+)/.exec(prompt)?.[1]
  const who = child ? 'child-' + child : 'root'

  const step = ((): { input?: unknown; name?: string; phase: string; text?: string } => {
    if (child) {
      if (uses.length === 0) return { input: { key: who }, name: 'Lookup', phase: 'lookup' }
      if (!uses.some((use) => use.name === 'submit_result'))
        return {
          input: { output: 'child-result-' + child },
          name: 'submit_result',
          phase: 'submit',
        }
      return { phase: 'final', text: 'child done ' + child }
    }
    const count = Number(/SPAWN(\d)/.exec(prompt)?.[1] ?? '0')
    if (count === 0) return { phase: 'reply', text: 'reply:' + prompt.slice(0, 64) }
    const spawned = uses.filter((use) => use.name === 'spawn_agent').length
    if (spawned < count)
      return {
        input: { role: 'worker', task: 'USE_TOOL child task ' + (spawned + 1) },
        name: 'spawn_agent',
        phase: 'spawn',
      }
    const history = JSON.stringify(messages)
    if (
      Array.from({ length: count }, (_, k) => k + 1).some(
        (k) => !history.includes('child-result-' + k),
      )
    )
      return {
        input: { key: 'root-poll' },
        name: prompt.includes('EXTERNAL') ? 'Poll' : 'Lookup',
        phase: 'poll',
      }
    return { phase: 'final', text: 'root done' }
  })()

  await record(env, {
    kind: 'model',
    messages: JSON.stringify(messages),
    phase: step.phase,
    subagent: (forwarded as App.ModelDispatch | undefined)?.subagent ?? null,
    who,
  })
  if (step.phase === 'submit') await sleep(Number(env.CHILD_DELAY_MS ?? '0'))
  if (child && step.phase === 'final') await sleep(Number(env.CHILD_FINAL_DELAY_MS ?? '0'))
  if (step.phase === 'poll') await sleep(100)

  modelSeq++
  const block: [unknown, unknown] = step.name
    ? [
        { id: 'toolu_' + modelSeq, input: {}, name: step.name, type: 'tool_use' },
        { partial_json: JSON.stringify(step.input), type: 'input_json_delta' },
      ]
    : [
        { text: '', type: 'text' },
        { text: step.text, type: 'text_delta' },
      ]
  return sse([
    [
      'message_start',
      {
        message: {
          content: [],
          id: 'msg_' + modelSeq,
          model: body.model ?? 'claude-haiku-5-5',
          role: 'assistant',
          stop_reason: null,
          stop_sequence: null,
          type: 'message',
          usage: { input_tokens: 10, output_tokens: 0 },
        },
        type: 'message_start',
      },
    ],
    ['content_block_start', { content_block: block[0], index: 0, type: 'content_block_start' }],
    ['content_block_delta', { delta: block[1], index: 0, type: 'content_block_delta' }],
    ['content_block_stop', { index: 0, type: 'content_block_stop' }],
    [
      'message_delta',
      {
        delta: { stop_reason: step.name ? 'tool_use' : 'end_turn', stop_sequence: null },
        type: 'message_delta',
        usage: { output_tokens: 4 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ])
}

export const children = App.create<Env>({
  authenticate: (request, env) =>
    Remote.bearerToken(request) === env.ACCESS_TOKEN ? 'acct' : null,
  egress: (env) =>
    Forward.create({ fetch: (request, dispatch) => childrenModel(request, env, dispatch) }),
  chaos: true,
  hands: 'attached',
  remoteSubagents: true,
  subagents: true,
  tools: {
    call: async (call, env) => {
      await record(env, {
        input: call.input,
        kind: 'tool',
        name: call.name,
        session: call.authority.session_name,
        session_id: (call.context as { session_id?: unknown } | null)?.session_id ?? null,
      })
      return 'value-of-' + String((call.input as { key?: unknown } | null)?.key)
    },
    definitions: [
      {
        description: 'Looks up a key.',
        effect: 'idempotent',
        name: 'Lookup',
        parameters: {
          properties: { key: { type: 'string' } },
          required: ['key'],
          type: 'object',
        },
      },
      {
        description: 'Polls a key.',
        effect: 'external',
        name: 'Poll',
        parameters: {
          properties: { key: { type: 'string' } },
          required: ['key'],
          type: 'object',
        },
      },
    ],
  },
  workspace: false,
})

export class ChildrenSession extends children.AgentSession {
  private readonly objectEnv: Env
  private readonly objectState: DurableObjectState

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.objectEnv = env
    this.objectState = ctx
  }

  override async begin(request: Parameters<typeof children.AgentSession.prototype.begin>[0]) {
    if (request.child)
      await record(this.objectEnv, {
        kind: 'child',
        session_id: (JSON.parse(request.child.info) as { spec: { session_id: string } }).spec
          .session_id,
        turn: JSON.parse(request.child.turn) as unknown,
      })
    const begun = await super.begin(request)
    if ('child_notices' in begun && begun.child_notices)
      await record(this.objectEnv, { kind: 'notices', notices: begun.child_notices })
    return begun
  }

  override async childDone(
    request: Parameters<typeof children.AgentSession.prototype.childDone>[0],
  ) {
    await record(this.objectEnv, { kind: 'child-done', notice: request })
    return super.childDone(request)
  }

  async testInspect(): Promise<{
    metadata: Record<string, string>
    tables: Record<string, number>
  }> {
    const sql = this.objectState.storage.sql
    const tables: Record<string, number> = {}
    for (const row of sql
      .exec<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .toArray())
      if (!row.name.startsWith('_cf_'))
        tables[row.name] = Number(
          sql.exec<{ n: number }>('SELECT count(*) AS n FROM "' + row.name + '"').one().n,
        )
    const metadata: Record<string, string> = {}
    for (const row of sql
      .exec<{ key: string; value: string }>('SELECT key, value FROM metadata')
      .toArray())
      metadata[row.key] = row.value
    return { metadata, tables }
  }
}

export const nanocode = App.create<Env>({
  authenticate: (request, env) =>
    Remote.bearerToken(request) === env.ACCESS_TOKEN ? 'acct' : null,
  egress: (env) =>
    Forward.create({ fetch: (request, dispatch) => fakeModel(request, env, dispatch) }),
  hands: 'attached',
  payers: ['deployment', 'plan'],
  subagents: false,
  subscription: async (_account, env) => {
    await sleep(Number(env.SUBSCRIPTION_DELAY_MS ?? '0'))
    return env.SUBSCRIBED === '1'
  },
  tools: {
    call: async () => 'file-content-ok',
    definitions: [
      {
        description: 'Looks up a key.',
        effect: 'idempotent',
        name: 'Lookup',
        parameters: {
          properties: { key: { type: 'string' } },
          required: ['key'],
          type: 'object',
        },
      },
    ],
  },
  workspace: {
    pythonSci: (env) =>
      env.PYTHON_SCI === '1'
        ? {
            mode: 'all',
            run: async (request) => ({
              files: [],
              kind: 'exited',
              status: 0,
              stderr: '',
              stdout: 'sci ran ' + request.argv.join(' ') + '\n',
            }),
          }
        : undefined,
  },
})

const gateStoreFactory = GateStore.create()
export const GateStoreObject = gateStoreFactory.GateStore

const BaseSession = nanocode.AgentSession

const trackedRpcs = [
  'ackSteers',
  'appendSubagentEvents',
  'begin',
  'blobGet',
  'blobPut',
  'cancelTurn',
  'clearCancelled',
  'clearPartialGates',
  'deliverEvents',
  'enqueueSteer',
  'enqueueTurn',
  'exportGateLog',
  'handAllowed',
  'handCancel',
  'handExecute',
  'handList',
  'handRecord',
  'handRecover',
  'leaseHeld',
  'markGateStoreMigrated',
  'markRecorded',
  'readMeta',
  'readOpen',
  'readSubagentEvents',
  'saveMetadata',
  'saveSubagentDirectory',
  'setAlarm',
  'setMigrating',
  'sqlRead',
  'sqlTransaction',
  'subagentDirectory',
] as const

const proto = BaseSession.prototype as unknown as Record<string, (...args: unknown[]) => unknown>
for (const name of trackedRpcs) {
  const original = proto[name]
  if (typeof original !== 'function') continue
  proto[name] = function (this: AgentSession, ...args: unknown[]) {
    return this.trackRpc(name, () => original.apply(this, args))
  }
}

export class AgentSession extends BaseSession {
  private activeCount = 0
  private activeMs = 0
  private activeStart = 0
  private readonly doState: DurableObjectState
  private rpcBreakdown: Record<string, number> = {}
  private rpcTotal = 0

  private readonly beginDelayMs: number

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.doState = ctx
    this.beginDelayMs = Number(env.BEGIN_DELAY_MS ?? '0')
  }

  override async begin(request: Lease.BeginRequest): Promise<Lease.Begun> {
    await sleep(this.beginDelayMs)
    return super.begin(request)
  }

  trackRpc<T>(name: string, run: () => T): T {
    this.rpcTotal++
    this.rpcBreakdown[name] = (this.rpcBreakdown[name] ?? 0) + 1
    this.enterActive()
    try {
      const result = run()
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        return Promise.resolve(result).finally(() => this.leaveActive()) as unknown as T
      }
      this.leaveActive()
      return result
    } catch (error) {
      this.leaveActive()
      throw error
    }
  }

  private enterActive(): void {
    if (this.activeCount++ === 0) this.activeStart = performance.now()
  }

  private leaveActive(): void {
    if (--this.activeCount === 0) this.activeMs += performance.now() - this.activeStart
  }

  async testInspect(): Promise<{
    active_ms: number
    metadata: Record<string, string>
    rpc_breakdown: Record<string, number>
    rpc_total: number
    tables: Record<string, number>
  }> {
    const tableNames = this.doState.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .toArray()
      .map((row) => row.name)
      .filter((name) => !name.startsWith('_cf_'))
    const tables: Record<string, number> = {}
    for (const name of tableNames) {
      const row = this.doState.storage.sql
        .exec<{ n: number }>('SELECT count(*) AS n FROM "' + name + '"')
        .one()
      tables[name] = Number(row.n)
    }
    const metadata: Record<string, string> = {}
    if (tables.metadata !== undefined) {
      for (const row of this.doState.storage.sql
        .exec<{ key: string; value: string }>('SELECT key, value FROM metadata')
        .toArray()) {
        metadata[row.key] = row.value
      }
    }
    const out = {
      active_ms: Math.round(this.activeMs * 1000) / 1000,
      metadata,
      rpc_breakdown: { ...this.rpcBreakdown },
      rpc_total: this.rpcTotal,
      tables,
    }
    this.activeMs = 0
    this.rpcBreakdown = {}
    this.rpcTotal = 0
    return out
  }

  async testExec(statements: readonly [string, ...SqlStorageValue[]][]): Promise<void> {
    this.doState.storage.transactionSync(() => {
      for (const statement of statements) {
        const [sql, ...params] = statement
        this.doState.storage.sql.exec(sql, ...params)
      }
    })
  }
}

type TestStub = DurableObjectStub<AgentSession>

function stubFor(env: Env, name: string): TestStub {
  const id = env.SESSIONS.idFromName(JSON.stringify(['acct', name]))
  return env.SESSIONS.get(id) as TestStub
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname === '/test/requests') {
      const name = url.searchParams.get('session') ?? ''
      return Response.json({
        aborts: recordedAborts.get(name) ?? 0,
        requests: recordedRequests.get(name) ?? [],
      })
    }

    if (url.pathname === '/test/inspect') {
      const name = url.searchParams.get('session') ?? ''
      return Response.json(await stubFor(env, name).testInspect())
    }

    if (url.pathname === '/test/seed-legacy' && request.method === 'POST') {
      const body = (await request.json()) as { session: string; statements: string[] }
      const stub = stubFor(env, body.session)
      const begun = await stub.begin({ scope: 'owner' })
      if (begun.kind !== 'leased') return Response.json({ error: 'busy' }, 500)
      const sql = RemoteSql.create(stub, { epoch: begun.epoch, valueLimit: begun.value_limit })
      sql.commitNext({
        bind: {
          authority: JSON.stringify({ account_id: 'acct', session_name: body.session }),
          'claude_orchestration:owner': 'direct',
          'codex_orchestration:owner': 'code_mode',
          'executor:owner': '',
          'model:owner': 'claude-haiku-5-5',
          'model_provider:owner': 'claude',
        },
        session_id: begun.session_id,
      })
      await sql.transaction(
        'log',
        'legacy_fixture',
        body.statements.map((statement) => [statement]),
        'write',
      )
      return Response.json({ ok: true, session_id: begun.session_id })
    }

    if (url.pathname === '/test/child-inspect') {
      const name = url.searchParams.get('session') ?? ''
      const stub = env.SESSIONS.get(env.SESSIONS.idFromName(JSON.stringify(['acct', name])))
      return Response.json(
        await (stub as unknown as DurableObjectStub<ChildrenSession>).testInspect(),
      )
    }

    if (url.pathname === '/test/exec' && request.method === 'POST') {
      const body = (await request.json()) as {
        session: string
        statements: [string, ...SqlStorageValue[]][]
      }
      await stubFor(env, body.session).testExec(body.statements)
      return Response.json({ ok: true })
    }

    if (url.pathname === '/test/enqueue-steer' && request.method === 'POST') {
      const body = (await request.json()) as { prompt: string; request_id: string; session: string }
      const result = await stubFor(env, body.session).enqueueSteer({
        prompt: body.prompt,
        request_id: body.request_id,
        scope: 'owner',
      })
      return Response.json(result)
    }

    if (url.pathname === '/test/take-lease' && request.method === 'POST') {
      // Another runner (a second isolate or the object's alarm) leasing the session.
      const body = (await request.json()) as { session: string }
      const begun = await stubFor(env, body.session).begin({ scope: 'owner' })
      return Response.json({ kind: begun.kind })
    }

    if (url.pathname === '/test/fence' && request.method === 'POST') {
      const body = (await request.json()) as { session: string }
      const stub = stubFor(env, body.session)
      const a = await stub.begin({ scope: 'owner' })
      const b = await stub.begin({ scope: 'owner' })
      if (a.kind !== 'leased' || b.kind !== 'leased')
        return Response.json({ error: 'failed to lease' }, 500)

      const staleSql = await stub.sqlTransaction({
        access: 'write',
        epoch: a.epoch,
        kind: 'log',
        operation: 'fence_test',
        statements: [['SELECT 1']],
      })
      const staleBlobPut = await stub.blobPut({
        bytes: new Uint8Array([1, 2, 3]),
        epoch: a.epoch,
        key: 'k1',
      })
      const staleBlobGet = await stub.blobGet({ epoch: a.epoch, key: 'k1' })
      const staleDeliver = await stub.deliverEvents({ epoch: a.epoch, scope: 'owner' })
      const staleExport = await stub.exportGateLog({ epoch: a.epoch, scope: 'owner' })
      const staleMark = await stub.markGateStoreMigrated({
        epoch: a.epoch,
        session_id: a.session_id,
      })

      let remoteSqlThrewStale = false
      const staleHost = RemoteSql.create(stub, { epoch: a.epoch, valueLimit: a.value_limit })
      try {
        await staleHost.transaction('log', 'fence_host', [['SELECT 1']], 'write')
      } catch (error) {
        remoteSqlThrewStale = error instanceof RemoteSql.StaleLeaseError
      }

      const validBlobPut = await stub.blobPut({
        bytes: new Uint8Array([4, 5, 6]),
        epoch: b.epoch,
        key: 'k2',
      })
      const validBlobGet = await stub.blobGet({ epoch: b.epoch, key: 'k2' })

      return Response.json({
        epoch_a: a.epoch,
        epoch_b: b.epoch,
        remote_sql_threw_stale: remoteSqlThrewStale,
        stale_blob_get: staleBlobGet.kind,
        stale_blob_put: staleBlobPut.kind,
        stale_deliver: staleDeliver.kind,
        stale_export: staleExport.kind,
        stale_mark: staleMark.kind,
        stale_sql: staleSql.kind,
        valid_blob_bytes: validBlobGet.kind === 'blob' ? [...(validBlobGet.bytes ?? [])] : null,
        valid_blob_put: validBlobPut.kind,
      })
    }

    if (url.pathname === '/test/migrate-gatestore' && request.method === 'POST') {
      const body = (await request.json()) as {
        continue_prompt?: string
        continue_request_id?: string
        session: string
      }
      const stub = stubFor(env, body.session)
      const router = GateStore.connect(env.GATE_STORE)
      const gsStub = router.get('acct\0' + body.session)
      const first = await SessionMigration.toGateStore({
        gateStore: gsStub,
        scope: 'owner',
        stub,
      })
      const second = await SessionMigration.toGateStore({
        gateStore: gsStub,
        scope: 'owner',
        stub,
      })
      let continued: unknown = null
      if (body.continue_prompt && body.continue_request_id && first.status === 'migrated') {
        const turnResult = await WorkerRunner.runTurn({
          claudeOrchestration: 'direct',
          dispatch: async (call, signal) =>
            fakeModel(
              new Request('https://egress.internal/model', {
                body:
                  call.body instanceof Uint8Array
                    ? (call.body as Uint8Array<ArrayBuffer>)
                    : call.body.pipeThrough(new FixedLengthStream(call.length)),
                headers: {
                  'content-type': 'application/octet-stream',
                  'x-nanocode-model': JSON.stringify({
                    authority: {
                      account_id: 'acct',
                      session_id: first.session_id,
                      session_name: body.session,
                    },
                    endpoint: call.endpoint,
                    headers: call.headers,
                    origin: call.origin,
                    provider: call.provider,
                    subagent: call.subagent,
                    subscription: false,
                  }),
                },
                method: 'POST',
                signal,
              }),
              env,
            ),
          model: 'claude-haiku-5-5',
          prompt: body.continue_prompt,
          provider: 'claude',
          requestId: body.continue_request_id,
          scope: 'owner',
          sessionId: first.session_id,
          store: gsStub,
          wasm,
        })
        continued = turnResult.report
      }
      return Response.json({ continued, first, second })
    }

    if (url.pathname === '/test/worker-kill' && request.method === 'POST') {
      // Drill: a Worker turn killed at its prompt's gate write, or after it, then retried.
      // Once killed, the Worker reaches neither its store nor its caller.
      const body = (await request.json()) as {
        kill: 'before_ack' | 'ack_landed' | 'after_ack'
        session: string
      }
      const gsStub = GateStore.connect(env.GATE_STORE).get('acct\0' + body.session)
      const sessionId = 'drill-' + body.session
      const run = async (kill: typeof body.kill | null, requestId: string, prompt: string) => {
        const timeline: string[] = []
        let appends = 0
        let dead = false
        const die = () => {
          if (!dead) timeline.push('killed')
          dead = true
          return new Error('drill: killed')
        }
        const live = <T>(call: () => T): T => {
          if (dead) throw die()
          return call()
        }
        const store: Contracts.GateShard = {
          async append(req) {
            if (dead) throw die()
            appends++
            if (kill === 'before_ack' && appends === 1) throw die()
            if (kill === 'after_ack' && appends === 2) throw die()
            const out = await gsStub.append(req)
            timeline.push('append ' + appends)
            if (kill === 'ack_landed' && appends === 1) throw die()
            return out
          },
          chunks: (req) => live(() => gsStub.chunks(req)),
          claim: (session) => live(() => gsStub.claim(session)),
          live: (session) => live(() => gsStub.live(session)),
          liveAfter: (req) => live(() => gsStub.liveAfter(req)),
          putTemplate: (req) => live(() => gsStub.putTemplate(req)),
          template: (digest) => live(() => gsStub.template(digest)),
          tip: (session) => live(() => gsStub.tip(session)),
        } as Contracts.GateShard
        try {
          const result = await WorkerRunner.runTurn({
            claudeOrchestration: 'direct',
            dispatch: async (call, signal) =>
              fakeModel(
                new Request('https://egress.internal/model', {
                  body:
                    call.body instanceof Uint8Array
                      ? (call.body as Uint8Array<ArrayBuffer>)
                      : call.body.pipeThrough(new FixedLengthStream(call.length)),
                  headers: {
                    'content-type': 'application/octet-stream',
                    'x-nanocode-model': JSON.stringify({
                      authority: { session_name: body.session },
                    }),
                  },
                  method: 'POST',
                  signal,
                }),
                env,
              ),
            model: 'claude-haiku-5-5',
            prompt,
            provider: 'claude',
            published: (events) => {
              if (dead) return
              for (const event of events) {
                const described = event.event as { kind?: string; type?: string }
                timeline.push(
                  'event ' + (described.kind ?? described.type ?? '?') + ' ' + event.request_id,
                )
              }
            },
            requestId,
            scope: 'owner',
            sessionId,
            store,
            wasm,
          })
          return { error: null, state: result.report.status, timeline }
        } catch (error) {
          return { error: String(error), state: null, timeline }
        }
      }
      const killed = await run(body.kill, 'drill1', 'drill prompt one')
      const retried = await run(null, 'drill1', 'drill prompt one')
      const next = await run(null, 'drill2', 'drill prompt two')
      return Response.json({ killed, next, retried })
    }

    if (url.pathname === '/test/delete-session' && request.method === 'POST') {
      const body = (await request.json()) as { session: string }
      const deleted = await nanocode.deleteSession(env, { account: 'acct', name: body.session })
      return Response.json({ deleted })
    }

    if (env.REMOTE_CHILDREN === '1') return children.fetch(request, env, ctx)
    return nanocode.fetch(request, env, ctx)
  },
} satisfies ExportedHandler<Env>
