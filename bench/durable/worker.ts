import { App, Forward } from 'nanocode-ts-bench-app'

type Env = App.Env & {
  ACCESS_TOKEN: string
  KILL_LOG_URL?: string
  MODEL_DELAY_MS?: string
  PAYLOAD: string
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const stats = {
  alarms: 0,
  bound_bytes: 0,
  deletes: 0,
  inserts: 0,
  others: 0,
  selects: 0,
  statements: 0,
  syncs: 0,
  transactions: 0,
  updates: 0,
}
let cursors: [{ rowsRead: number; rowsWritten: number }, string][] = []
const queryRows = new Map<string, number>()
const queries = new Map<string, number>()
const queryBytes = new Map<string, number>()
const instrumented = new Set<object>()
const model = { requests: 0, last_messages: 0, last_request_bytes: 0, tool_result_bytes: 0 }

function utf8(text: string) {
  return new TextEncoder().encode(text).byteLength
}

function boundBytes(values: readonly unknown[]) {
  let total = 0
  for (const value of values)
    if (typeof value === 'string') total += utf8(value)
    else if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) total += value.byteLength
    else if (typeof value === 'number' || typeof value === 'bigint') total += 8
  return total
}

function instrument(ctx: DurableObjectState) {
  const sql = Object.getPrototypeOf(ctx.storage.sql) as SqlStorage
  if (!instrumented.has(sql)) {
    instrumented.add(sql)
    const exec = sql.exec
    sql.exec = function (this: SqlStorage, query: string, ...values: SqlStorageValue[]) {
      stats.statements++
      const verb = /^\s*(\w+)/.exec(query)?.[1]?.toLowerCase()
      if (verb === 'select' || verb === 'with') stats.selects++
      else if (verb === 'insert' || verb === 'replace') stats.inserts++
      else if (verb === 'update') stats.updates++
      else if (verb === 'delete') stats.deletes++
      else stats.others++
      if (verb === 'insert' || verb === 'replace' || verb === 'update')
        stats.bound_bytes += boundBytes(values)
      const key = query.replace(/\s+/g, ' ').trim().slice(0, 90)
      queries.set(key, (queries.get(key) ?? 0) + 1)
      queryBytes.set(key, (queryBytes.get(key) ?? 0) + boundBytes(values))
      const cursor = exec.call(this, query, ...values)
      cursors.push([cursor, key])
      return cursor
    } as SqlStorage['exec']
  }
  const storage = Object.getPrototypeOf(ctx.storage) as DurableObjectStorage
  if (!instrumented.has(storage)) {
    instrumented.add(storage)
    const transactionSync = storage.transactionSync
    storage.transactionSync = function <T>(this: DurableObjectStorage, closure: () => T): T {
      stats.transactions++
      return transactionSync.call(this, closure) as T
    } as DurableObjectStorage['transactionSync']
    const setAlarm = storage.setAlarm
    storage.setAlarm = function (
      this: DurableObjectStorage,
      ...args: Parameters<DurableObjectStorage['setAlarm']>
    ) {
      stats.alarms++
      return setAlarm.apply(this, args)
    } as DurableObjectStorage['setAlarm']
    const sync = storage.sync
    storage.sync = function (this: DurableObjectStorage) {
      stats.syncs++
      return sync.call(this)
    } as DurableObjectStorage['sync']
  }
}

function take(detail: boolean) {
  let rows_read = 0
  let rows_written = 0
  for (const [cursor, key] of cursors) {
    rows_read += cursor.rowsRead
    rows_written += cursor.rowsWritten
    queryRows.set(key, (queryRows.get(key) ?? 0) + cursor.rowsRead)
  }
  cursors = []
  const taken = {
    ...stats,
    model: { ...model },
    rows_read,
    rows_written,
    ...(detail
      ? {
          queries: Object.fromEntries(
            [...queries]
              .sort((a, b) => b[1] - a[1])
              .map(([key, count]) => [
                key,
                [count, queryBytes.get(key) ?? 0, queryRows.get(key) ?? 0],
              ]),
          ),
        }
      : {}),
  }
  for (const key of Object.keys(stats) as (keyof typeof stats)[]) stats[key] = 0
  if (detail) {
    queries.clear()
    queryBytes.clear()
    queryRows.clear()
  }
  return taken
}

const encoder = new TextEncoder()

function sse(events: [string, unknown][]) {
  return new Response(
    encoder.encode(
      events
        .map(([name, data]) => 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n')
        .join(''),
    ),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

function text(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => (typeof part === 'string' ? part : ((part as { text?: string }).text ?? '')))
    .join('')
}

async function fake(request: Request, env: Env): Promise<Response> {
  const path = new URL(request.url).pathname
  if (!path.endsWith('/v1/messages')) return new Response(null, { status: 204 })
  const raw = await request.text()
  if (env.KILL_LOG_URL) {
    const digest = [
      ...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw))),
    ]
      .slice(0, 8)
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('')
    await fetch(env.KILL_LOG_URL + '/model?digest=' + digest + '&bytes=' + raw.length)
  }
  if (env.MODEL_DELAY_MS) await sleep(Math.random() * Number(env.MODEL_DELAY_MS))
  const body = JSON.parse(raw) as { messages: { role: string; content: unknown }[]; model: string }
  model.requests++
  model.last_messages = body.messages.length
  model.last_request_bytes = raw.length
  const last = body.messages.at(-1)!
  const result = Array.isArray(last.content)
    ? (last.content as { type: string; content?: unknown }[]).find(
        (block) => block.type === 'tool_result',
      )
    : undefined
  let k = -1
  for (let index = body.messages.length - 1; index >= 0 && k < 0; index--) {
    const message = body.messages[index]!
    if (message.role !== 'user') continue
    const found = /turn (\d+) u/.exec(text(message.content))
    if (found) k = Number(found[1])
  }
  const id = 'msg_' + model.requests
  const block: [unknown, unknown] = result
    ? [
        { type: 'text', text: '' },
        { type: 'text_delta', text: ('answer ' + k + ' ').padEnd(500, 'a') },
      ]
    : [
        { type: 'tool_use', id: 'toolu_' + k + '_' + model.requests, name: 'Read', input: {} },
        {
          type: 'input_json_delta',
          partial_json: JSON.stringify({ file_path: '/workspace/payload.txt' }),
        },
      ]
  if (result) model.tool_result_bytes = utf8(text(result.content))
  return sse([
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: Math.ceil(raw.length / 4), output_tokens: 0 },
        },
      },
    ],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: block[0] }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: block[1] }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: result ? 'end_turn' : 'tool_use', stop_sequence: null },
        usage: { output_tokens: 4 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ])
}

export const nanocode = App.create<Env>({
  authenticate: (request, env) =>
    request.headers.get('authorization') === 'Bearer ' + env.ACCESS_TOKEN ? 'bench' : null,
  egress: (env) => Forward.create({ fetch: (request) => fake(request, env) }),
  hands: 'attached',
  subagents: false,
  tools: {
    call: async (call, env) => {
      const input = call.input as { file_path?: unknown } | null
      if (input?.file_path !== '/workspace/payload.txt') throw new Error('unexpected path')
      if (env.KILL_LOG_URL)
        await fetch(env.KILL_LOG_URL + '/tool?call=' + encodeURIComponent(call.context.call_id))
      if (env.MODEL_DELAY_MS) await sleep(Math.random() * Number(env.MODEL_DELAY_MS))
      return env.PAYLOAD
    },
    definitions: [
      {
        description: 'Reads a file and returns its contents.',
        name: 'Read',
        parameters: {
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
          type: 'object',
        },
      },
    ],
  },
  workspace: false,
})

const hosted = nanocode.AgentSession

export class AgentSession extends hosted {
  private readonly bench: DurableObjectState

  constructor(ctx: DurableObjectState, env: Env) {
    instrument(ctx)
    super(ctx, env)
    this.bench = ctx
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.has('x-bench-stats'))
      return Response.json({
        database_bytes: this.bench.storage.sql.databaseSize,
        stats: take(request.headers.get('x-bench-stats') === 'detail'),
      })
    return super.fetch(request)
  }
}

export default {
  fetch: (request: Request, env: Env) => {
    if (new URL(request.url).pathname === '/health') return Response.json({ ok: true })
    return nanocode.fetch(request, env)
  },
} satisfies ExportedHandler<Env>
