// @ts-expect-error bundled external wasm module for workerd
import wasmGates from 'nanocode_wasm_gates.wasm'
import * as App from '../src/cloudflare/App.ts'
import * as Forward from '../src/cloudflare/Forward.ts'
import * as GateStore from '../src/cloudflare/internal/GateStore.ts'
import * as WorkerRunner from '../src/cloudflare/internal/WorkerRunner.ts'
import * as Remote from '../src/Remote.ts'
import type * as Contracts from '../src/Contracts.ts'

type Env = App.Env &
  WorkerRunner.Env & {
    MOCK_LLM_URL?: string
    SESSIONS: DurableObjectNamespace<AgentSession>
  }

const toolExecCounts = new Map<string, number>()
let batchKillAfter: { killed: boolean; limit: number; prefix: string } | undefined
const modelRequests = new Map<string, { messages: unknown[] }[]>()
const sseFaultQueue: ('drop' | '429' | '500' | '502' | 'ok')[] = []

function sseText(text: string): Response {
  const body = [
    'event: message_start',
    'data: ' +
      JSON.stringify({
        message: {
          content: [],
          id: 'msg_' + Math.random().toString(36).slice(2, 10),
          model: 'claude-haiku-5-5',
          role: 'assistant',
          stop_reason: null,
          stop_sequence: null,
          type: 'message',
          usage: { input_tokens: 10, output_tokens: 0 },
        },
        type: 'message_start',
      }),
    '',
    'event: content_block_start',
    'data: ' +
      JSON.stringify({
        content_block: { text: '', type: 'text' },
        index: 0,
        type: 'content_block_start',
      }),
    '',
    'event: content_block_delta',
    'data: ' +
      JSON.stringify({
        delta: { text, type: 'text_delta' },
        index: 0,
        type: 'content_block_delta',
      }),
    '',
    'event: content_block_stop',
    'data: ' + JSON.stringify({ index: 0, type: 'content_block_stop' }),
    '',
    'event: message_delta',
    'data: ' +
      JSON.stringify({
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        type: 'message_delta',
        usage: { output_tokens: 5 },
      }),
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
    '',
  ].join('\n')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' }, status: 200 })
}

function sseToolBatch(
  calls: { id: string; input: Record<string, unknown>; name: string }[],
): Response {
  const lines: string[] = [
    'event: message_start',
    'data: ' +
      JSON.stringify({
        message: {
          content: [],
          id: 'msg_' + Math.random().toString(36).slice(2, 10),
          model: 'claude-haiku-5-5',
          role: 'assistant',
          stop_reason: null,
          stop_sequence: null,
          type: 'message',
          usage: { input_tokens: 15, output_tokens: 0 },
        },
        type: 'message_start',
      }),
    '',
  ]
  for (let index = 0; index < calls.length; index++) {
    const call = calls[index]!
    lines.push(
      'event: content_block_start',
      'data: ' +
        JSON.stringify({
          content_block: { id: call.id, input: {}, name: call.name, type: 'tool_use' },
          index,
          type: 'content_block_start',
        }),
      '',
      'event: content_block_delta',
      'data: ' +
        JSON.stringify({
          delta: { partial_json: JSON.stringify(call.input), type: 'input_json_delta' },
          index,
          type: 'content_block_delta',
        }),
      '',
      'event: content_block_stop',
      'data: ' + JSON.stringify({ index, type: 'content_block_stop' }),
      '',
    )
  }
  lines.push(
    'event: message_delta',
    'data: ' +
      JSON.stringify({
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        type: 'message_delta',
        usage: { output_tokens: 20 },
      }),
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
    '',
  )
  return new Response(lines.join('\n'), {
    headers: { 'content-type': 'text/event-stream' },
    status: 200,
  })
}

function hasToolResult(messages: unknown[]): boolean {
  const last = messages.at(-1) as { content?: unknown; role?: string } | undefined
  if (!last || last.role !== 'user' || !Array.isArray(last.content)) return false
  return last.content.some(
    (item) =>
      typeof item === 'object' &&
      item !== null &&
      (item as { type?: string }).type === 'tool_result',
  )
}

function lastPromptText(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { content?: unknown; role?: string }
    if (msg.role !== 'user') continue
    if (typeof msg.content === 'string') return msg.content
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (typeof block === 'object' && block !== null && 'text' in block)
          return String((block as { text: unknown }).text)
      }
    }
  }
  return ''
}

async function fakeModel(request: Request): Promise<Response> {
  const url = new URL(request.url)
  if (url.pathname === '/warm' || url.pathname === '/prime')
    return new Response(null, { status: 204 })
  if (url.pathname === '/metrics') return Response.json({ ok: true })
  const raw = await request.text()
  if (!raw) return new Response(null, { status: 204 })
  const body = JSON.parse(raw) as { messages: unknown[] }
  const prompt = lastPromptText(body.messages)
  const tagMatch = /\[sess:([^\]]+)\]/.exec(prompt)
  const sessTag = tagMatch?.[1] ?? 'default'
  const list = modelRequests.get(sessTag) ?? []
  list.push({ messages: body.messages })
  modelRequests.set(sessTag, list)

  if (prompt.includes('EXTERNAL_LLM')) {
    const mode = sseFaultQueue.shift() ?? 'ok'
    if (mode === '429') {
      return new Response(
        JSON.stringify({ error: { message: 'rate limited', type: 'rate_limit_error' } }),
        { headers: { 'content-type': 'application/json', 'retry-after': '0' }, status: 429 },
      )
    }
    if (mode === '500' || mode === '502') {
      return new Response(
        JSON.stringify({ error: { message: 'upstream ' + mode, type: 'api_error' } }),
        { headers: { 'content-type': 'application/json' }, status: Number(mode) },
      )
    }
    if (mode === 'drop') {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder()
          controller.enqueue(
            enc.encode(
              'event: message_start\ndata: {"type":"message_start","message":{"id":"m_drop","type":"message","role":"assistant","content":[],"model":"claude-haiku-5-5","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":5,"output_tokens":0}}}\n\n',
            ),
          )
          controller.enqueue(
            enc.encode(
              'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
            ),
          )
          controller.enqueue(
            enc.encode(
              'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial_before_drop"}}\n\n',
            ),
          )
          controller.error(new Error('INJECTED_MID_SSE_TCP_RESET'))
        },
      })
      return new Response(stream, {
        headers: { 'content-type': 'text/event-stream' },
        status: 200,
      })
    }
    return sseText('RECOVERED_OK')
  }

  if (prompt.includes('SLOW_LLM')) {
    const msMatch = /SLOW_LLM:(\d+)/.exec(prompt)
    const delay = msMatch ? Number(msMatch[1]) : 400
    await new Promise((resolve) => setTimeout(resolve, delay))
  }

  if (!hasToolResult(body.messages)) {
    if (prompt.includes('PARALLEL_8:')) {
      const prefix = /PARALLEL_8:(\S+)/.exec(prompt)?.[1] ?? 'p8'
      const calls = Array.from({ length: 8 }, (_, idx) => ({
        id: prefix + '_call_' + idx,
        input: { key: prefix + '_item_' + idx },
        name: idx < 4 ? 'ext_charge' : 'idemp_read',
      }))
      return sseToolBatch(calls)
    }
    if (prompt.includes('EXT_TOOL:')) {
      const key = /EXT_TOOL:(\S+)/.exec(prompt)?.[1] ?? 'k1'
      return sseToolBatch([{ id: 'ext_' + key, input: { key }, name: 'ext_charge' }])
    }
    if (prompt.includes('GIANT_TOOL:')) {
      const mbMatch = /GIANT_TOOL:(\d+)/.exec(prompt)
      const bytes = mbMatch ? Number(mbMatch[1]) : 2_621_440
      return sseToolBatch([{ id: 'giant_' + bytes, input: { bytes }, name: 'giant_output' }])
    }
  }

  return sseText('ACK:' + prompt.slice(0, 64))
}

const toolsConfig = {
  async call(call: App.HostToolCall): Promise<unknown> {
    const input = (call.arguments ?? {}) as Record<string, unknown>
    if (call.name === 'ext_charge' || call.name === 'idemp_read') {
      const key = String(input.key ?? 'k')
      if (batchKillAfter && key.startsWith(batchKillAfter.prefix)) {
        let done = 0
        for (const [k, v] of toolExecCounts) {
          if (k.startsWith(batchKillAfter.prefix) && v > 0) done++
        }
        if (done >= batchKillAfter.limit && !batchKillAfter.killed) {
          batchKillAfter.killed = true
          throw new Error('INJECTED_WORKER_CRASH_MID_BATCH')
        }
      }
      const prev = toolExecCounts.get(key) ?? 0
      toolExecCounts.set(key, prev + 1)
      return 'executed:' + key + ':count=' + (prev + 1)
    }
    if (call.name === 'giant_output') {
      const size = Number(input.bytes ?? 2_621_440)
      const chunk = '0123456789abcdef'.repeat(64)
      return chunk.repeat(Math.ceil(size / chunk.length)).slice(0, size)
    }
    return 'unknown tool ' + call.name
  },
  definitions: [
    {
      description: 'External side-effect tool',
      effect: 'external' as const,
      name: 'ext_charge',
      parameters: {
        properties: { key: { type: 'string' } },
        required: ['key'],
        type: 'object',
      },
    },
    {
      description: 'Idempotent read tool',
      effect: 'idempotent' as const,
      name: 'idemp_read',
      parameters: {
        properties: { key: { type: 'string' } },
        required: ['key'],
        type: 'object',
      },
    },
    {
      description: 'Returns a multi-MiB tool output',
      effect: 'idempotent' as const,
      name: 'giant_output',
      parameters: {
        properties: { bytes: { type: 'number' } },
        required: ['bytes'],
        type: 'object',
      },
    },
  ],
}

const nanocode = App.create<Env>({
  authenticate: (request, env) =>
    Remote.bearerToken(request) === env.ACCESS_TOKEN ? 'acct' : null,
  egress: () => Forward.create({ fetch: (request) => fakeModel(request) }),
  subagents: false,
  tools: toolsConfig,
  workspace: {},
})

const shardedRunner = WorkerRunner.create<Env>({
  authenticate: (request, env) =>
    Remote.bearerToken(request) === env.ACCESS_TOKEN ? 'acct' : null,
  egress: () => Forward.create({ fetch: (request) => fakeModel(request) }),
  idleMs: 0,
  shards: 4,
  tools: toolsConfig,
  wasm: wasmGates,
})

const gateStoreFactory = GateStore.create()
export const GateStoreObject = gateStoreFactory.GateStore
export class AgentSession extends nanocode.AgentSession {}

function stubFor(env: Env, name: string): DurableObjectStub<AgentSession> {
  const id = env.SESSIONS.idFromName(JSON.stringify(['acct', name]))
  return env.SESSIONS.get(id)
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname.startsWith('/sharded/')) {
      const rewritten = new URL(request.url)
      rewritten.pathname = url.pathname.slice('/sharded'.length)
      return shardedRunner.fetch(new Request(rewritten.toString(), request), env)
    }

    if (url.pathname === '/test/tool-counts' && request.method === 'GET') {
      const prefix = url.searchParams.get('prefix') ?? ''
      const counts: Record<string, number> = {}
      for (const [k, v] of toolExecCounts) {
        if (!prefix || k.startsWith(prefix)) counts[k] = v
      }
      return Response.json({ counts })
    }

    if (url.pathname === '/test/arm-batch-kill' && request.method === 'POST') {
      const body = (await request.json()) as { limit: number; prefix: string }
      batchKillAfter = { killed: false, limit: body.limit, prefix: body.prefix }
      return Response.json({ armed: true })
    }

    if (url.pathname === '/test/enqueue-sse-faults' && request.method === 'POST') {
      const body = (await request.json()) as {
        faults: ('drop' | '429' | '500' | '502' | 'ok')[]
      }
      sseFaultQueue.push(...body.faults)
      return Response.json({ queued: sseFaultQueue.length })
    }

    if (url.pathname === '/test/requests' && request.method === 'GET') {
      const sess = url.searchParams.get('session') ?? 'default'
      return Response.json({ requests: modelRequests.get(sess) ?? [] })
    }

    if (url.pathname === '/test/split-brain' && request.method === 'POST') {
      const body = (await request.json()) as { session: string }
      const stub = stubFor(env, body.session)
      const leaseA = await stub.begin({ holder: 'worker-a', lease_ms: 250, scope: 'owner' })
      if (leaseA.kind !== 'leased') return Response.json({ error: 'a not leased' }, 500)

      const earlyB = await stub.begin({ holder: 'worker-b', lease_ms: 5_000, scope: 'owner' })
      await new Promise((resolve) => setTimeout(resolve, 300))
      const leaseB = await stub.begin({ holder: 'worker-b', lease_ms: 5_000, scope: 'owner' })
      if (leaseB.kind !== 'leased') return Response.json({ error: 'b not leased' }, 500)

      const checkA = await stub.checkLease({ epoch: leaseA.epoch })
      const checkB = await stub.checkLease({ epoch: leaseB.epoch })
      const staleSql = await stub.sqlTransaction({
        epoch: leaseA.epoch,
        kind: 'log',
        operation: 'stale_write',
        statements: [['SELECT 1']],
      })
      const staleDeliver = await stub.deliverEvents({
        epoch: leaseA.epoch,
        live: [],
        scope: 'owner',
      })
      const staleDir = await stub.saveSubagentDirectory({
        body: '{}',
        epoch: leaseA.epoch,
        scope: 'owner',
      })
      await stub.releaseLease({ epoch: leaseB.epoch })

      return Response.json({
        check_a: checkA.kind,
        check_b: checkB.kind,
        early_b: earlyB.kind,
        epoch_a: leaseA.epoch,
        epoch_b: leaseB.epoch,
        stale_deliver: staleDeliver.kind,
        stale_dir: staleDir.kind,
        stale_sql: staleSql.kind,
      })
    }

    if (url.pathname === '/test/giant-do-limits' && request.method === 'POST') {
      const body = (await request.json()) as { session: string }
      const stub = stubFor(env, body.session)
      const lease = await stub.begin({ scope: 'owner' })
      if (lease.kind !== 'leased') return Response.json({ error: 'busy' }, 500)
      const giantDir = JSON.stringify({ entries: 'x'.repeat(2_350_000) })
      const saved = await stub.saveSubagentDirectory({
        body: giantDir,
        epoch: lease.epoch,
        scope: 'owner',
      })
      const loaded = await stub.subagentDirectory({ scope: 'owner' })

      const gs = env.GATE_STORE.get(env.GATE_STORE.idFromName(body.session))
      const sess: Contracts.GateSession = { id: body.session, key: 123456n }
      const h = await gs.claim(sess)
      const giantTmpl = new Uint8Array(2_450_000)
      for (let i = 0; i < giantTmpl.length; i += 4096) giantTmpl[i] = (i >>> 12) & 0xff
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', giantTmpl))
      await gs.putTemplate({ body: giantTmpl, digest, epoch: h.epoch, session: sess })
      const readTmpl = await gs.template(digest)

      return Response.json({
        dir_match: loaded === giantDir,
        dir_saved: saved.kind,
        tmpl_len: readTmpl?.byteLength ?? -1,
        tmpl_match:
          readTmpl !== null &&
          readTmpl.byteLength === giantTmpl.byteLength &&
          readTmpl[0] === giantTmpl[0] &&
          readTmpl[4096] === giantTmpl[4096],
      })
    }

    if (url.pathname === '/test/duplicate-steer' && request.method === 'POST') {
      const body = (await request.json()) as { prompt: string; request_id: string; session: string }
      const stub = stubFor(env, body.session)
      const s1 = await stub.enqueueSteer({
        prompt: body.prompt,
        request_id: body.request_id,
        scope: 'owner',
      })
      const s2 = await stub.enqueueSteer({
        prompt: body.prompt,
        request_id: body.request_id,
        scope: 'owner',
      })
      return Response.json({ id1: s1.id, id2: s2.id, same_id: s1.id === s2.id })
    }

    if (url.pathname === '/test/trigger-alarm' && request.method === 'POST') {
      const body = (await request.json()) as { session: string }
      const stub = stubFor(env, body.session)
      await stub.alarm()
      return Response.json({ ok: true })
    }

    return nanocode.fetch(request, env, ctx)
  },
}
