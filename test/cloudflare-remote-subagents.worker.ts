import * as Remote from '../src/Remote.ts'
import * as App from '../src/cloudflare/internal/AppEntry.ts'
import * as Forward from '../src/cloudflare/Forward.ts'

type Env = App.Env & { ACCESS_TOKEN: string }

type Message = { content: unknown; role: string }
type Block = { content?: unknown; id?: string; text?: unknown; tool_use_id?: string; type?: string }

function text(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return (content as Block[])
    .map((block) =>
      typeof block.text === 'string'
        ? block.text
        : typeof block.content === 'string'
          ? block.content
          : text(block.content),
    )
    .join('')
}

let calls = 0

function respond(model: string, blocks: Record<string, unknown>[], stop: string): Response {
  calls++
  const events: [string, unknown][] = [
    [
      'message_start',
      {
        message: {
          content: [],
          id: 'msg_' + calls,
          model,
          role: 'assistant',
          stop_reason: null,
          stop_sequence: null,
          type: 'message',
          usage: { input_tokens: 1, output_tokens: 0 },
        },
        type: 'message_start',
      },
    ],
  ]
  blocks.forEach((block, index) => {
    if (block.type === 'tool_use') {
      events.push([
        'content_block_start',
        { content_block: { ...block, input: {} }, index, type: 'content_block_start' },
      ])
      events.push([
        'content_block_delta',
        {
          delta: { partial_json: JSON.stringify(block.input), type: 'input_json_delta' },
          index,
          type: 'content_block_delta',
        },
      ])
    } else {
      events.push([
        'content_block_start',
        { content_block: { text: '', type: 'text' }, index, type: 'content_block_start' },
      ])
      events.push([
        'content_block_delta',
        { delta: { text: block.text, type: 'text_delta' }, index, type: 'content_block_delta' },
      ])
    }
    events.push(['content_block_stop', { index, type: 'content_block_stop' }])
  })
  events.push([
    'message_delta',
    {
      delta: { stop_reason: stop, stop_sequence: null },
      type: 'message_delta',
      usage: { output_tokens: 1 },
    },
  ])
  events.push(['message_stop', { type: 'message_stop' }])
  const body = events
    .map((entry) => 'event: ' + entry[0] + '\ndata: ' + JSON.stringify(entry[1]) + '\n\n')
    .join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

function use(tools: string[], name: string, input: unknown, id: string): Record<string, unknown> {
  if (tools.includes(name)) return { id, input, name, type: 'tool_use' }
  const call = 'text(JSON.stringify(await tools.' + name + '(' + JSON.stringify(input) + ')));'
  return { id, input: { code: call }, name: 'exec', type: 'tool_use' }
}

async function fakeModel(request: Request): Promise<Response> {
  const url = new URL(request.url)
  if (url.pathname === '/warm' || url.pathname === '/prime')
    return new Response(null, { status: 204 })
  if (url.pathname === '/metrics') return Response.json({ ok: true })
  const body = JSON.parse(await request.text()) as {
    messages?: Message[]
    model?: string
    tools?: { name: string }[]
  }
  const model = body.model ?? 'claude-haiku-5-5'
  const messages = body.messages ?? []
  const tools = (body.tools ?? []).map((tool) => tool.name)
  const first = text(messages[0]?.content)
  const boundary = messages.findLastIndex((message) => message.role === 'assistant')
  const answered = messages
    .slice(boundary + 1)
    .flatMap((message) =>
      Array.isArray(message.content)
        ? (message.content as Block[]).filter((block) => block.type === 'tool_result')
        : [],
    )
  const running = /Script running with cell ID (\S+?)[.\s"\\]/.exec(
    answered.map((block) => text(block.content)).join(' ') + ' ',
  )
  if (running)
    return respond(
      model,
      [use(tools, 'wait', { cell_id: running[1], yield_time_ms: 30000 }, 'toolu_w' + calls)],
      'tool_use',
    )
  const child = /Return the string (ok-\d+)\./.exec(first)
  if (child) {
    if (answered.length) return respond(model, [{ text: 'done', type: 'text' }], 'end_turn')
    const name =
      tools.find((tool) => tool === 'submit_result') ??
      tools.find((tool) => tool.endsWith('__submit_result') && tool !== 'parent__submit_result') ??
      'submit_result'
    return respond(model, [use(tools, name, { output: child[1] }, 'toolu_s' + calls)], 'tool_use')
  }
  const swarm = /SWARM (\d+)/.exec(
    text(messages.findLast((message) => message.role !== 'system')?.content),
  )
  if (swarm && !answered.length) {
    const spawns = Array.from({ length: Number(swarm[1]) }, (_, index) =>
      use(
        tools,
        'spawn_agent',
        {
          harness: null,
          model: null,
          output_contract: { kind: 'string' },
          reasoning_mode: null,
          role: 'worker',
          task: 'Return the string ok-' + index + '.',
          thinking: null,
        },
        'toolu_' + calls + '_' + index,
      ),
    )
    return respond(model, spawns, 'tool_use')
  }
  return respond(model, [{ text: answered.length ? 'spawned' : 'ack', type: 'text' }], 'end_turn')
}

export const nanocode = App.create<Env>({
  authenticate: (request, env) =>
    Remote.bearerToken(request) === env.ACCESS_TOKEN ? 'acct' : null,
  egress: () => Forward.create({ fetch: (request) => fakeModel(request) }),
  remoteSubagents: true,
})

export const { AgentSession } = nanocode

export default {
  fetch: (request, env, ctx) => nanocode.fetch(request, env, ctx),
} satisfies ExportedHandler<Env>
