import * as Fs from 'node:fs'
import * as Path from 'node:path'
import { durableAgent, getWorld } from 'durable-harness'
import * as Harness from '../src/vercel/Harness.ts'
import * as Journal from '../src/vercel/Journal.ts'
import * as Reader from '../src/vercel/Reader.ts'

const [mode, dir, from, to, carry, until] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string,
  string | undefined,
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
const replyText = (n: number) => 'answer ' + n + ' ' + 'settlement payload '.repeat(24)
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
      { delta: { text: replyText(n), type: 'text_delta' }, index: 0, type: 'content_block_delta' },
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

const rotateCarry = carry === '0' ? false : carry === '1' ? true : undefined

const harness = Harness.create({
  codeMode: false,
  dispatch: dispatch as never,
  endpoint: 'https://ai-gateway.vercel.sh/v1/messages',
  gateLog: {
    retainedTurns: 8,
    rotate: {
      ...(rotateCarry === undefined ? {} : { carry: rotateCarry }),
      events: 20,
      sessions: () => agent.sessions,
    },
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
    const record = await world.runs.get(run, { resolveData: 'none' })
    run =
      record.status === 'completed'
        ? (record.attributes?.[Harness.successorAttribute] ??
          (
            (await world.runs.get(run, { resolveData: 'all' })) as {
              output?: { successor?: string }
            }
          ).output?.successor)
        : undefined
  }
  return found
}

const answeredIn = async (text: string) => {
  for (const { run } of (await runs()).reverse()) {
    const state = await agent.sessions.inspect(run).catch(() => undefined)
    const submission = state?.submissions.find((entry) => entry.text === text)
    if (submission) return run === sessionId ? submission.id : run + '.' + submission.id
  }
  throw new Error('no run holds ' + text)
}

const send = async (text: string) => {
  for (let tries = 0; ; tries++) {
    try {
      return await agent.sessions.send(await Harness.head(world, sessionId), text)
    } catch (error) {
      if (
        tries === 100 ||
        !['HookNotFoundError', 'RunExpiredError'].includes((error as Error).name)
      )
        throw error
    }
  }
}

const answered = async (text: string) => {
  const deadline = Date.now() + 60_000
  while (prompts.at(-1) !== text) {
    if (Date.now() > deadline) throw new Error('the session never answered ' + text)
    await settled()
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  await settled()
}

if (mode === 'run') {
  await settled()
  let turn = Number(from)
  for (; ; turn++) {
    const text = 'Turn ' + turn + ': go on.'
    await send(text)
    await answered(text)
    if (turn < Number(to)) continue
    if (until !== 'rotated') break
    const head = await agent.sessions.inspect(await Harness.head(world, sessionId))
    if (head.runId !== sessionId && Journal.count(head) === 0) break
  }
  const last = 'Turn ' + turn + ': go on.'
  process.stdout.write(
    JSON.stringify({
      last: turn,
      lastRequest: await answeredIn(last),
      prompts,
      runs: await runs(),
    }) + '\n',
  )
}

if (mode === 'expire') {
  const found = await runs()
  const deleted = await world.runs.deleteDataMany!({
    runIds: found.slice(0, -1).map((entry) => entry.run),
  })
  process.stdout.write(
    JSON.stringify({
      deleted: deleted.summary.deleted + deleted.summary.alreadyDeleted,
      head: await Harness.head(world, sessionId),
      runs: found,
    }) + '\n',
  )
}

if (mode === 'resume') {
  const head = await Harness.head(world, sessionId)
  await (agent.sessions as Sessions & { drive(id: string): Promise<void> }).drive(head)
  const state = await settled()
  const reader = await Reader.open(state, { module, world })
  const turn = await reader.turn(from)
  await reader.close()
  process.stdout.write(
    JSON.stringify({
      answered: turn !== null,
      batches: Journal.count(state),
      head,
      runs: await runs(),
    }) + '\n',
  )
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
  const liveTypes: string[] = []
  const expandedTypes: string[] = []
  let sawTurnMessage = false
  const stopLive = AbortSignal.timeout(2000)
  for await (const entry of (
    agent.sessions as Sessions & {
      liveEntries(
        id: string,
        options?: { cursor?: string; quietMs?: number; signal?: AbortSignal },
      ): AsyncIterable<{ cursor: string; value: unknown }>
    }
  ).liveEntries(state.runId, { cursor: '0.0', quietMs: 50, signal: stopLive })) {
    const rawType = (entry.value as { type?: string } | undefined)?.type ?? ''
    liveTypes.push(rawType)
    const expanded = Harness.expandLive(entry.value)
    const items = expanded ?? [entry.value]
    for (const item of items) {
      const ev = item as { message?: unknown; status?: unknown; type?: string }
      if (ev.type) expandedTypes.push(ev.type)
      if (ev.type === 'turn' && ev.status === 'completed' && ev.message !== undefined)
        sawTurnMessage = true
    }
    if (rawType === 'idle') break
  }
  process.stdout.write(
    JSON.stringify({
      answered: turn !== null,
      expandedTypes,
      liveTypes,
      runs: await runs(),
      sawTurnMessage,
      unloaded,
    }) + '\n',
  )
}

if (mode === 'stranded') {
  await settled()
  await agent.sessions.send(sessionId, 'Turn 1: before rotate.')
  while (prompts.at(-1) !== 'Turn 1: before rotate.') {
    await settled()
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  await settled()
  const prevState = await agent.sessions.inspect(sessionId)
  const prevSession = Harness.recordedSession(prevState)!
  const { sessionId: successorId } = await agent.sessions.start({
    config: {
      rotated: {
        from: sessionId,
        prior: prevState.eventCount,
        session: prevSession,
      },
    },
  })
  const stepId = 'step_stranded_rotate'
  const devl = (body: unknown) => new TextEncoder().encode('devl' + JSON.stringify(body))
  await world.events.create(sessionId, {
    correlationId: stepId,
    eventData: {
      input: devl([
        { anchor: 1, drv: 5, epoch: 6, input: 7, key: 8, placed: 9, replay: 10 },
        { at: 2, msg: 3, owner: 4 },
        Date.now() + 60_000,
        'm1',
        'test',
        'd1',
        prevState.epoch,
        {},
        Harness.rotateKey,
        [],
        'safe',
      ]),
      stepName: 'step//harness-world//' + Harness.rotateKey,
    },
    eventType: 'step_started',
  })
  await world.events.create(sessionId, {
    correlationId: stepId,
    eventData: { result: devl([successorId]) },
    eventType: 'step_completed',
  })
  const hooks = await world.hooks.list({ runId: sessionId })
  const hookId = hooks.data[0]!.hookId
  await world.events.create(sessionId, {
    correlationId: hookId,
    eventData: {
      payload: devl([{ kind: 1, text: 2 }, 'prompt', 'Turn 2: stranded prompt.']),
    },
    eventType: 'hook_received',
  })
  await world.events.create(sessionId, {
    eventData: { output: { successor: successorId } },
    eventType: 'run_completed',
  })
  await (agent.sessions as Sessions & { drive(id: string): Promise<void> }).drive(successorId)
  while (prompts.at(-1) !== 'Turn 2: stranded prompt.') {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  await settled()
  process.stdout.write(JSON.stringify({ prompts, runs: await runs() }) + '\n')
}

process.exit(0)
