import * as Fs from 'node:fs'
import * as Path from 'node:path'
import { durableAgent, getWorld } from 'durable-harness'
import * as Harness from '../src/vercel/Harness.ts'
import * as Journal from '../src/vercel/Journal.ts'
import * as Reader from '../src/vercel/Reader.ts'

const [mode, dir, from, to, carry] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string,
]
process.env.WORKFLOW_LOCAL_DATA_DIR = Path.join(dir, 'world')

const text = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part: { text?: string }) => part.text ?? '').join('')
      : ''

const sse = (events: [string, unknown][]) =>
  new Response(
    events
      .map(([event, data]) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')
      .join(''),
    { headers: { 'content-type': 'text/event-stream', 'request-id': 'req_mock' } },
  )

let calls = 0
let prompts: string[] = []
const dispatch = async (request: { body: Uint8Array }) => {
  const body = JSON.parse(new TextDecoder().decode(request.body)) as {
    messages: { content: unknown; role: string }[]
    model: string
  }
  prompts = body.messages.filter((message) => message.role === 'user').map((m) => text(m.content))
  const n = calls++
  return sse([
    [
      'message_start',
      {
        message: {
          content: [],
          id: 'msg_' + process.pid + '_' + n,
          model: body.model,
          role: 'assistant',
          stop_reason: null,
          stop_sequence: null,
          type: 'message',
          usage: { input_tokens: 100, output_tokens: 0 },
        },
        type: 'message_start',
      },
    ],
    [
      'content_block_start',
      { content_block: { text: '', type: 'text' }, index: 0, type: 'content_block_start' },
    ],
    [
      'content_block_delta',
      { delta: { text: 'answer ' + n, type: 'text_delta' }, index: 0, type: 'content_block_delta' },
    ],
    ['content_block_stop', { index: 0, type: 'content_block_stop' }],
    [
      'message_delta',
      {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        type: 'message_delta',
        usage: { output_tokens: 8 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ])
}

type Sessions = ReturnType<Harness.Rotate['sessions']>

const compiled = WebAssembly.compile(
  Fs.readFileSync(new URL('../dist/nanocode_wasm_gates.wasm', import.meta.url)),
)
const module = () => compiled

const harness = Harness.create({
  codeMode: false,
  dispatch: dispatch as never,
  endpoint: 'https://ai-gateway.vercel.sh/v1/messages',
  gateLog: {
    retainedTurns: 8,
    rotate: { carry: carry === '1', events: 20, sessions: () => agent.sessions },
  },
  lingerMs: 0,
  model: 'claude-haiku-4-5',
  name: 'nanocode-carry',
  module,
  provider: 'claude',
  subagents: false,
  workspace: false,
})
const agent = durableAgent({ durability: 'strict', harness } as never) as { sessions: Sessions }
const world = await getWorld()

const sessionFile = Path.join(dir, 'session')
const sessionId = Fs.existsSync(sessionFile)
  ? Fs.readFileSync(sessionFile, 'utf8')
  : await (async () => {
      const { sessionId } = await agent.sessions.start()
      Fs.writeFileSync(sessionFile, sessionId)
      return sessionId
    })()

const settled = async () => {
  for (;;) {
    const state = await agent.sessions.inspect(await Harness.head(world, sessionId))
    if (state.status === 'failed') throw new Error('the session failed: ' + state.failure?.message)
    if (
      state.effectOrder.every((record) => record.status !== 'running') &&
      Harness.isIdle(state, { batches: Journal.count(state) })
    )
      return state
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

const runs = async () => {
  const found: { carried: string[]; run: string }[] = []
  for (let run: string | undefined = sessionId; run; ) {
    const state = await agent.sessions.inspect(run).catch(() => undefined)
    const seed = state?.effects.get(Journal.batchKey(0))?.input as
      | { c?: { run: string }[] }
      | undefined
    found.push({ carried: seed?.c?.map((entry) => entry.run) ?? [], run })
    const record = await world.runs.get(run, { resolveData: 'all' })
    run =
      record.status === 'completed'
        ? (record as { output?: { successor?: string } }).output?.successor
        : undefined
  }
  return found
}

if (mode === 'run') {
  await settled()
  for (let turn = Number(from); turn <= Number(to); turn++) {
    const text = 'Turn ' + turn + ': go on.'
    for (;;) {
      try {
        await agent.sessions.send(await Harness.head(world, sessionId), text)
        break
      } catch (error) {
        if (!['HookNotFoundError', 'RunExpiredError'].includes((error as Error).name)) throw error
      }
    }
    while (prompts.at(-1) !== text) {
      await settled()
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    await settled()
  }
  process.stdout.write(JSON.stringify({ prompts, runs: await runs() }) + '\n')
}

if (mode === 'read') {
  const state = await settled()
  const last = state.submissions.at(-1)!
  const unloaded = await (async () => {
    try {
      await (await Reader.open(state, { module })).close()
      return 'opened'
    } catch (error) {
      return (error as Error).name
    }
  })()
  const reader = await Reader.open(state, { module, world })
  const turn = await reader.turn(state.runId + '.' + last.id)
  await reader.close()
  process.stdout.write(
    JSON.stringify({ answered: turn !== null, runs: await runs(), unloaded }) + '\n',
  )
}

process.exit(0)
