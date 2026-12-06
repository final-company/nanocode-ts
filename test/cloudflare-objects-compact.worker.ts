import { DurableObject } from 'cloudflare:workers'
import wasm from 'nanocode-ts/nanocode_wasm_gates.wasm'
import * as AgentRuntime from '../src/AgentRuntime.ts'
import * as Sql from '../src/cloudflare/Sql.ts'

// A Durable Object that drives a Claude session on its own SQLite storage: turns, a manual
// compact, and later turns, answering with the model request bodies each phase sent.

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function events(id: number, text: string): [string, unknown][] {
  const start = (input_tokens: number): [string, unknown] => [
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
        usage: { input_tokens, output_tokens: 0 },
      },
    },
  ]
  const end = (stop_reason: string, output_tokens: number): [string, unknown][] => [
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason }, usage: { output_tokens } }],
    ['message_stop', { type: 'message_stop' }],
  ]
  if (text.includes('"compaction":{"type":"summarize"}'))
    return [
      start(150),
      [
        'content_block_start',
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'compaction', content: 'compact-summary', signature: 'sig' },
        },
      ],
      ...end('compaction', 1),
    ]
  if (text.lastIndexOf('"type":"tool_result"') < text.lastIndexOf('"text":"prompt-'))
    return [
      start(100),
      [
        'content_block_start',
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_c_' + id, name: 'read', input: {} },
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
      ...end('tool_use', 5),
    ]
  return [
    start(120),
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done ' + id } },
    ],
    ...end('end_turn', 4),
  ]
}

type Step =
  | { compact: true }
  | { request_id: string; prompt: string; quiet?: true }
  | { read: string[] }
  | { repost: { request_id: string; prompt: string } }

export class CompactSession extends DurableObject {
  async run(steps: Step[]): Promise<{
    compacted: unknown[]
    bodies: string[][]
    reads: string[][]
    reposts: string[]
    gates: number
  }> {
    const bodies: string[][] = []
    const compacted: unknown[] = []
    const reads: string[][] = []
    const reposts: string[] = []
    let quiet = false
    let call = 0
    const runtime = await AgentRuntime.instantiate(wasm, Sql.create(this.ctx.storage), {
      live() {},
      log_restarts: 4,
      log_retained_turns: 8,
      memory_budget: Sql.valueLimitBytes,
      published() {},
      resume: true,
      wake() {},
    })
    await runtime.open(
      {
        auto_compact_window_tokens: 200000,
        claude_orchestration: 'direct',
        code_mode: false,
        endpoint: 'https://api.anthropic.com/v1/messages',
        model: 'claude-sonnet-4-6',
        provider: 'claude',
        scope: 's',
        session_id: '5e55104e-0800-4320-8000-00000000c0de',
        subscription: false,
        tools: [
          {
            description: 'Read a file',
            effect: 'none',
            name: 'read',
            parameters: { properties: { path: { type: 'string' } }, type: 'object' },
          },
        ],
      },
      {
        async dispatch(request: { body: Uint8Array | ReadableStream<Uint8Array> }) {
          const bytes =
            request.body instanceof Uint8Array
              ? request.body
              : new Uint8Array(await new Response(request.body).arrayBuffer())
          const text = decoder.decode(bytes)
          bodies.at(-1)?.push(quiet ? '' : text)
          const sse = events(call++, text)
            .map(([name, data]) => 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n')
            .join('')
          return new Response(encoder.encode(sse), {
            headers: { 'content-type': 'text/event-stream' },
          })
        },
        tools: { call: async () => 'file-content' },
      },
    )
    try {
      for (const step of steps) {
        bodies.push([])
        if ('compact' in step) {
          compacted.push(await runtime.compact())
          continue
        }
        if ('read' in step) {
          const statuses: string[] = []
          for (const id of step.read)
            statuses.push((await runtime.turn('s', id))?.report.status ?? 'missing')
          reads.push(statuses)
          continue
        }
        if ('repost' in step) {
          const again = await runtime.submit('s', { metadata: {}, ...step.repost })
          reposts.push(again.submitted)
          for (;;) {
            const next = (await runtime.pending('s'))[0]
            if (!next) break
            await runtime.drive(next.report.request_id)
          }
          continue
        }
        quiet = step.quiet === true
        const submitted = await runtime.submit('s', {
          metadata: {},
          prompt: step.prompt,
          request_id: step.request_id,
        })
        if (submitted.submitted !== 'accepted') throw new Error(JSON.stringify(submitted))
        for (;;) {
          const next = (await runtime.pending('s'))[0]
          if (!next) break
          await runtime.drive(next.report.request_id)
        }
        const view = await runtime.turn('s', step.request_id)
        if (view?.report.status !== 'completed') throw new Error(JSON.stringify(view))
      }
    } finally {
      await runtime.dispose()
    }
    const gates = Number(this.ctx.storage.sql.exec('SELECT count(*) AS n FROM mws_gate').one().n)
    return { bodies, compacted, gates, reads, reposts }
  }
}

export default {
  async fetch(request: Request, env: { COMPACT: DurableObjectNamespace<CompactSession> }) {
    const stub = env.COMPACT.get(env.COMPACT.idFromName('compact'))
    return Response.json(await stub.run((await request.json()) as Step[]))
  },
}
