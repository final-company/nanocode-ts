import * as Remote from '../src/Remote.ts'
import * as App from '../src/cloudflare/internal/AppEntry.ts'
import * as Forward from '../src/cloudflare/Forward.ts'
import type * as Lease from '../src/cloudflare/internal/Lease.ts'
import * as RemoteSql from '../src/cloudflare/internal/RemoteSql.ts'

type Env = App.Env & {
  ACCESS_TOKEN: string
  BEGIN_DELAY_MS?: string
  CHILD_DELAY_MS?: string
  CHILD_FINAL_DELAY_MS?: string
  LOG_URL?: string
  MODEL_DELAY_FIXED_MS?: string
  NO_WORKSPACE?: string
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
    tools: string[]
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
        ? record.text.startsWith('<system-reminder>')
          ? ''
          : record.text
        : typeof record?.content === 'string'
          ? record.content
          : ''
    })
    .join('')
}

let modelSeq = 0

// A Codex (Responses API) reply: one assistant message.
function responsesReply(
  model: string | undefined,
  input: readonly unknown[] = [],
  tools: readonly { name?: string; type?: string }[] = [],
): Response {
  modelSeq++
  const id = 'resp_' + modelSeq
  const inputText = JSON.stringify(input)
  const hasToolOutput = input.some(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      ((entry as { type?: unknown }).type === 'function_call_output' ||
        (entry as { type?: unknown }).type === 'custom_tool_call_output'),
  )
  if (!hasToolOutput && inputText.includes('USE_HAND_TOOL')) {
    const tool = tools.find((t) => t.name === 'bash' || t.name === 'exec')
    const isCustom = tool?.type === 'custom' || (!tool && inputText.includes('codex'))
    const toolName = tool?.name ?? (isCustom ? 'exec' : 'bash')
    const callItem = isCustom
      ? {
          call_id: 'call_' + modelSeq,
          id: 'ctc_' + modelSeq,
          input: 'text("codex-hand")',
          name: toolName,
          status: 'completed',
          type: 'custom_tool_call',
        }
      : {
          arguments:
            toolName === 'exec'
              ? JSON.stringify({ code: 'text("codex-hand")' })
              : JSON.stringify({ command: 'echo hand' }),
          call_id: 'call_' + modelSeq,
          id: 'fc_' + modelSeq,
          name: toolName,
          status: 'completed',
          type: 'function_call',
        }
    const events = [
      { response: { id, status: 'in_progress' }, type: 'response.created' },
      {
        item: isCustom
          ? { ...callItem, input: '', status: 'in_progress' }
          : { ...callItem, arguments: '', status: 'in_progress' },
        output_index: 0,
        type: 'response.output_item.added',
      },
      isCustom
        ? {
            delta: (callItem as { input: string }).input,
            item_id: callItem.id,
            output_index: 0,
            type: 'response.custom_tool_call_input.delta',
          }
        : {
            delta: (callItem as { arguments: string }).arguments,
            item_id: callItem.id,
            output_index: 0,
            type: 'response.function_call_arguments.delta',
          },
      { item: callItem, output_index: 0, type: 'response.output_item.done' },
      {
        response: {
          id,
          model: model ?? 'gpt-6.1-sol',
          output: [callItem],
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
    tools?: { name?: string }[]
  }
  const list = recordedRequests.get(sessionName) ?? []
  const toolNames = (body.tools ?? []).map((tool) => tool.name ?? '').filter(Boolean)
  if (Array.isArray(body.input)) {
    list.push({
      messages: body.input,
      model: body.model,
      reasoning: body.reasoning,
      subscription: dispatch.subscription === true,
      tools: toolNames,
    })
    recordedRequests.set(sessionName, list)
    return responsesReply(body.model, body.input, body.tools)
  }
  const messages = body.messages ?? []
  list.push({
    messages,
    model: body.model,
    output_config: body.output_config,
    subscription: dispatch.subscription === true,
    tools: toolNames,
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
  const handTool = !toolResult && promptText.includes('USE_HAND_TOOL')
  const handToolName =
    (body.tools ?? []).find((t) => t.name === 'bash' || t.name === 'Bash' || t.name === 'exec')
      ?.name ?? 'bash'
  const firstUserText =
    messages
      .map((message) => (message.role === 'user' ? textOf(message.content) : ''))
      .find((value) => value.length > 0) ?? ''
  if (firstUserText.includes('USE_EXEC_TWICE') && toolResult) await sleep(200)
  const execCode = !toolResult
    ? /USE_EXEC(?:_AFTER_CRASH|_TWICE)? (.+)$/.exec(promptText)?.[1]
    : firstUserText.includes('USE_EXEC_AFTER_CRASH') &&
        textOf(toolResult.content).includes('interrupted by a host crash')
      ? /USE_EXEC_AFTER_CRASH (.+)$/.exec(firstUserText)?.[1]
      : firstUserText.includes('USE_EXEC_TWICE') &&
          textOf(toolResult.content).includes('first-hand-ok') &&
          !textOf(toolResult.content).includes('second-hand-ok')
        ? /USE_EXEC_TWICE (.+)$/.exec(firstUserText)?.[1]
        : undefined
  const block: [unknown, unknown] = execCode
    ? [
        { id: 'toolu_' + modelSeq, input: {}, name: 'exec', type: 'tool_use' },
        {
          partial_json: JSON.stringify({ code: execCode }),
          type: 'input_json_delta',
        },
      ]
    : handTool
      ? [
          { id: 'toolu_' + modelSeq, input: {}, name: handToolName, type: 'tool_use' },
          {
            partial_json: JSON.stringify(
              handToolName === 'exec' ? { code: 'text("hand")' } : { command: 'echo hand' },
            ),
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
          stop_reason: useTool || bash || execCode || handTool ? 'tool_use' : 'end_turn',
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
      if (row.key === '') Object.assign(metadata, JSON.parse(row.value))
      else metadata[row.key] = row.value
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

export const handOnly = App.create<Env>({
  authenticate: (request, env) =>
    Remote.bearerToken(request) === env.ACCESS_TOKEN ? 'acct' : null,
  egress: (env) =>
    Forward.create({ fetch: (request, dispatch) => fakeModel(request, env, dispatch) }),
  hands: 'attached',
  recoveryDelayMs: 1_000,
  remoteTimeoutMs: 2_000,
  subagents: false,
  workspace: false,
})

export class HandOnlySession extends handOnly.AgentSession {}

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
  'handAllowed',
  'handCancel',
  'handExecute',
  'handList',
  'handRecord',
  'handRecover',
  'leaseHeld',
  'markRecorded',
  'readMeta',
  'readOpen',
  'readSubagentEvents',
  'saveMetadata',
  'saveSubagentDirectory',
  'saveTurnReport',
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
  private readonly turnReportCursors: { rowsWritten: number }[] = []

  private readonly beginDelayMs: number

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.doState = ctx
    this.beginDelayMs = Number(env.BEGIN_DELAY_MS ?? '0')
    const sql = ctx.storage.sql
    const exec = sql.exec
    const cursors = this.turnReportCursors
    Object.defineProperty(sql, 'exec', {
      configurable: true,
      value: function (this: SqlStorage, query: string, ...values: SqlStorageValue[]) {
        const cursor = exec.call(this, query, ...values)
        if (query.includes('INTO turn_reports')) cursors.push(cursor)
        return cursor
      },
    })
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
    turn_report_rows_written: number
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
        if (row.key === '') Object.assign(metadata, JSON.parse(row.value))
        else metadata[row.key] = row.value
      }
    }
    const out = {
      active_ms: Math.round(this.activeMs * 1000) / 1000,
      metadata,
      rpc_breakdown: { ...this.rpcBreakdown },
      rpc_total: this.rpcTotal,
      tables,
      turn_report_rows_written: this.turnReportCursors.reduce(
        (total, cursor) => total + cursor.rowsWritten,
        0,
      ),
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
        stale_sql: staleSql.kind,
        valid_blob_bytes: validBlobGet.kind === 'blob' ? [...(validBlobGet.bytes ?? [])] : null,
        valid_blob_put: validBlobPut.kind,
      })
    }

    if (url.pathname === '/test/delete-session' && request.method === 'POST') {
      const body = (await request.json()) as { session: string }
      const deleted = await nanocode.deleteSession(env, { account: 'acct', name: body.session })
      return Response.json({ deleted })
    }

    if (env.REMOTE_CHILDREN === '1') return children.fetch(request, env, ctx)
    if (env.NO_WORKSPACE === '1') return handOnly.fetch(request, env, ctx)
    return nanocode.fetch(request, env, ctx)
  },
} satisfies ExportedHandler<Env>
