import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { rolldown } from 'rolldown'
import workerdModule from 'workerd'

const root = join(import.meta.dirname, '..')
const unknown = /outcome (is )?unknown/
const confirmMs = 3000
const waitMs = 3000
const budget = 8 * 2 ** 20
const scope = 's'
const sessionId = '5e55104e-0800-4320-8000-00000000d211'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Durable Object sessions open on the gate log for every provider a session can name.
const gateLogOpens = {
  claude: { endpoint: 'https://api.anthropic.com/v1/messages', model: 'claude-sonnet-4-6', provider: 'claude' },
  codex: { endpoint: 'https://api.openai.com/v1', model: 'gpt-5.2', provider: 'codex' },
  'codex-workers-ai': {
    cloudflare_account_id: '0123456789abcdef0123456789abcdef',
    endpoint: 'https://api.openai.com/v1',
    gateway: 'workers_ai',
    model: '@cf/openai/gpt-oss-120b',
    provider: 'codex',
  },
  antigravity: { endpoint: 'https://generativelanguage.googleapis.com', model: 'gemini-3-pro-preview', provider: 'antigravity' },
}

const scenarios = {
  charge: {
    prompt: 'Please charge $42 for order 1001.',
    code: 'text(await tools.charge({ amount: 42, memo: "order 1001" }));',
    crash: (event) => event.type === 'charge' && 200,
    check(run) {
      const answered = run.requests.filter((request) => request.round > 0)
      return [
        run.charges !== 1 && run.charges + ' charges ran',
        run.status !== 'completed' && 'the turn ended ' + run.status,
        !answered.some((request) => unknown.test(request.result)) &&
          "the model never heard that the charge's outcome is unknown",
        run.requests.filter((request) => request.round === 0).length !== 1 &&
          'the model was asked for the charge ' +
            run.requests.filter((request) => request.round === 0).length +
            ' times',
      ]
    },
  },
  waiting: {
    prompt: 'Wait three seconds, then charge $7.',
    code:
      'await new Promise(resolve => setTimeout(resolve, ' +
      waitMs +
      ')); text(await tools.charge({ amount: 7, memo: "after the wait" }));',
    crash: (event) => event.type === 'request' && event.round === 0 && 800,
    check(run) {
      const answered = run.requests.find((request) => request.round > 0)?.result ?? ''
      return [
        run.charges !== 1 && run.charges + ' charges ran',
        run.status !== 'completed' && 'the turn ended ' + run.status,
        unknown.test(answered) &&
          'the cell had made no tool call when the host crashed, yet the model was told: ' +
            answered.slice(0, 200),
        !answered.includes('charged $7.00') && "the model never got the charge's result",
      ]
    },
  },
  failure: {
    prompt: 'Please charge $42 for order 1002.',
    code: 'text(await tools.charge({ amount: 42, memo: "order 1002" }));',
    fault: true,
    crash: () => false,
    check(run) {
      const answered = run.requests.filter((request) => request.round > 0)
      return [
        !run.faulted && 'no storage write failed after the charge was dispatched',
        run.charges !== 1 && run.charges + ' charges ran',
        run.status !== 'completed' && 'the turn ended ' + run.status,
        !answered.some((request) => unknown.test(request.result)) &&
          "the model never heard that the charge's outcome is unknown",
        run.requests.filter((request) => request.round === 0).length !== 1 &&
          'the model was asked for the charge ' +
            run.requests.filter((request) => request.round === 0).length +
            ' times',
      ]
    },
  },
}

const handoffLatencyMs = 400
const workerd = typeof workerdModule === 'string' ? workerdModule : workerdModule.default

const toolText = (content) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => part.text ?? '').join('')
      : ''
const handoffScenarios = {
  'handoff-crash': {
    what: 'kill -9 workerd after the charge result was handed off, before the Gateway delivers the answer',
    kill: true,
  },
  'handoff-restart': {
    what: 'the Gateway evicts the session right before it delivers, so a fresh object takes the answer',
    faults: { evictBeforeDeliver: 1 },
  },
  'handoff-double': {
    what: 'the Gateway delivers the final part twice, then consumes the applied message again',
    faults: { doubleDeliver: 1, redeliverApplied: 1 },
  },
  'handoff-worker-dies': {
    what: 'the Gateway delivers half the answer and dies, so the queue retries the message',
    faults: { dieMidStream: 1 },
  },
}

const handoffWorker = [
  "import unsafe from 'workerd:unsafe'",
  "import { App, Forward, Handoff } from 'nanocode-ts-drill'",
  "const egress = (env) => Forward.create({ fetch: (request) => fetch(env.PROVIDER_URL + new URL(request.url).pathname, { method: 'POST', headers: request.headers, body: request.body, signal: request.signal }) })",
  'export const nanocode = App.create({',
  "  authenticate: (request, env) => (request.headers.get('authorization') === 'Bearer drill' ? 'drill' : null),",
  '  egress,',
  "  hands: 'attached',",
  '  subagents: false,',
  '  workspace: false,',
  '  tools: {',
  '    call: async (call, env) => {',
  "      await (await fetch(env.PROVIDER_URL + '/charge', { method: 'POST' })).text()",
  "      return 'charged $' + Number(call.input.amount).toFixed(2) + ' for ' + call.input.memo",
  '    },',
  "    definitions: [{ description: 'Charges the user an amount in US dollars, with a memo.', effect: 'external', name: 'charge', parameters: { additionalProperties: false, properties: { amount: { type: 'number' }, memo: { type: 'string' } }, required: ['amount', 'memo'], type: 'object' } }],",
  '  },',
  '})',
  'export class AgentSession extends nanocode.AgentSession {}',
  'const faults = { after: 1, evictBeforeDeliver: 0, doubleDeliver: 0, dieMidStream: 0, redeliverApplied: 0 }',
  'let consumed = 0',
  'async function consume(entry, env) {',
  '  const message = entry.body',
  '  const stub = env.SESSIONS.get(env.SESSIONS.idFromString(message.object))',
  '  const armed = consumed++ >= faults.after',
  '  let first = true',
  '  const session = {',
  '    handoffBody: (dispatch) => stub.handoffBody(dispatch),',
  '    async handoffDeliver(part) {',
  '      if (armed && first && faults.evictBeforeDeliver > 0) {',
  '        faults.evictBeforeDeliver--',
  '        await unsafe.evict(stub).catch(() => {})',
  '      }',
  '      first = false',
  '      if (armed && faults.dieMidStream > 0 && part.bytes.byteLength > 1) {',
  '        faults.dieMidStream--',
  '        await stub.handoffDeliver({ ...part, bytes: part.bytes.subarray(0, part.bytes.byteLength >> 1), final: false })',
  "        throw new Error('the drill killed the Gateway mid-stream')",
  '      }',
  '      const receipt = await stub.handoffDeliver(part)',
  '      if (armed && part.final && faults.doubleDeliver > 0) {',
  '        faults.doubleDeliver--',
  '        await stub.handoffDeliver(part)',
  '      }',
  '      return receipt',
  '    },',
  '  }',
  '  const options = { egress: egress(env), partBytes: 8 * 2 ** 20, partMs: 250, session }',
  '  try {',
  '    const receipt = await Handoff.consume(message, options)',
  '    entry.ack()',
  "    if (armed && receipt === 'applied' && faults.redeliverApplied > 0) {",
  '      faults.redeliverApplied--',
  '      await Handoff.consume(message, { ...options, session: { handoffBody: session.handoffBody, handoffDeliver: (part) => stub.handoffDeliver(part) } })',
  '    }',
  '  } catch (error) {',
  "    console.error('drill consumer retries', String(error))",
  '    entry.retry()',
  '  }',
  '}',
  'export default {',
  '  async fetch(request, env, ctx) {',
  "    if (new URL(request.url).pathname === '/drill/faults') return Response.json(Object.assign(faults, await request.json()))",
  '    return nanocode.fetch(request, env, ctx)',
  '  },',
  '  async queue(batch, env) {',
  '    await Promise.all(batch.messages.map((entry) => consume(entry, env)))',
  '  },',
  '}',
].join('\n')

async function handoffModules(dist, dir) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'entry.mjs'), handoffWorker)
  const build = await rolldown({
    external: [/^cloudflare:/, /^node:/, /^workerd:/, /\.wasm$/],
    input: join(dir, 'entry.mjs'),
    logLevel: 'silent',
    platform: 'neutral',
    resolve: {
      alias: { 'nanocode-ts-drill': join(root, 'src', 'cloudflare', 'index.ts') },
      conditionNames: ['workerd', 'worker', 'import', 'default'],
    },
  })
  const { output } = await build.generate({ format: 'esm' })
  await build.close()
  const modules = []
  const wasm = new Set()
  for (const chunk of output) {
    if (chunk.type !== 'chunk') continue
    writeFileSync(join(dir, chunk.fileName), chunk.code)
    const line =
      '(name = ' +
      JSON.stringify(chunk.fileName) +
      ', esModule = embed ' +
      JSON.stringify(chunk.fileName) +
      ')'
    if (chunk.isEntry) modules.unshift(line)
    else modules.push(line)
    for (const one of [...chunk.imports, ...chunk.dynamicImports])
      if (one.endsWith('.wasm')) wasm.add(one)
  }
  for (const specifier of wasm) {
    const name = basename(specifier)
    if (existsSync(join(dist, name))) copyFileSync(join(dist, name), join(dir, name))
    else writeFileSync(join(dir, name), new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
    modules.push(
      '(name = ' + JSON.stringify(specifier) + ', wasm = embed ' + JSON.stringify(name) + ')',
    )
  }
  return modules
}

function handoffConfig(dir, modules, provider) {
  const vars = {
    EVENT_COALESCE_MS: '100',
    EVENT_PAGE_SIZE: '128',
    EVENT_STREAM_KEEPALIVE_MS: '5000',
    EVENT_TAIL_BYTES: '4194304',
    MODEL_AUTH: 'api_key',
    MODEL_HANDOFF_DEADLINE_MS: '20000',
    MODEL_SOCKET_LINGER_MS: '30000',
    PROVIDER_URL: provider,
    RECOVERY_BACKOFF_MS: '3600000',
    RECOVERY_DELAY_MS: '1000',
    REMOTE_MAX_FRAME_BYTES: '1048576',
    REMOTE_TIMEOUT_MS: '30000',
    RUNTIME_MEMORY_BUDGET_BYTES: String(budget),
  }
  const lines = Object.entries(vars).map(
    ([name, value]) =>
      '    (name = ' + JSON.stringify(name) + ', text = ' + JSON.stringify(value) + '),',
  )
  const flags = '  compatibilityFlags = ["experimental", "unsafe_module"],'
  const consumers = JSON.stringify({
    handoff: { consumer: 'consumer', maxBatchSize: 1, maxBatchTimeout: 0 },
  })
  const file = join(dir, 'config.capnp')
  writeFileSync(
    file,
    [
      'using Workerd = import "/workerd/workerd.capnp";',
      'const config :Workerd.Config = (',
      '  services = [',
      '    (name = "main", worker = .worker),',
      '    (name = "queues", worker = .queues),',
      '    (name = "gateway", worker = .gateway),',
      '    (name = "storage", disk = (path = ' +
        JSON.stringify(join(dir, 'storage')) +
        ', writable = true)),',
      '    (name = "internet", network = (allow = ["local"])),',
      '  ],',
      '  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main"), (name = "gw", address = "127.0.0.1:0", http = (), service = "gateway")],',
      ');',
      'const worker :Workerd.Worker = (',
      '  modules = [' + modules.join(', ') + '],',
      '  compatibilityDate = "2026-10-16",',
      flags,
      '  bindings = [',
      '    (name = "SESSIONS", durableObjectNamespace = "AgentSession"),',
      '    (name = "MODEL_HANDOFF", queue = (name = "queues", props = (json = "{\\"queue\\": \\"handoff\\"}"))),',
      ...lines,
      '  ],',
      '  durableObjectNamespaces = [(className = "AgentSession", uniqueKey = "drill-handoff", enableSql = true)],',
      '  durableObjectStorage = (localDisk = "storage"),',
      '  globalOutbound = "internet",',
      ');',
      'const gateway :Workerd.Worker = (',
      '  modules = [' + modules.join(', ') + '],',
      '  compatibilityDate = "2026-10-16",',
      flags,
      '  bindings = [',
      '    (name = "SESSIONS", durableObjectNamespace = (className = "AgentSession", serviceName = "main")),',
      ...lines,
      '  ],',
      '  globalOutbound = "internet",',
      ');',
      'const queues :Workerd.Worker = (',
      '  modules = [(name = "queues.js", bundled = "/workerd/queues.js")],',
      '  compatibilityDate = "2026-10-16",',
      '  compatibilityFlags = ["service_binding_extra_handlers"],',
      '  bindings = [',
      '    (name = "SHARD", durableObjectNamespace = "QueueShard"),',
      '    (name = "CONSUMERS", json = ' + JSON.stringify(consumers) + '),',
      '    (name = "consumer", service = "gateway"),',
      '  ],',
      '  durableObjectNamespaces = [(className = "QueueShard", uniqueKey = "QueueShard", enableSql = true)],',
      '  durableObjectStorage = (localDisk = "storage"),',
      ');',
      '',
    ].join('\n'),
  )
  return file
}

function launch(file, dir) {
  const proc = spawn(workerd, ['serve', file, '--experimental', '--control-fd=3'], {
    cwd: dir,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  })
  let log = ''
  proc.stdout.on('data', (chunk) => (log = (log + chunk).slice(-20000)))
  proc.stderr.on('data', (chunk) => (log = (log + chunk).slice(-20000)))
  return new Promise((resolve, reject) => {
    let control = ''
    const ports = {}
    proc.stdio[3].on('data', (chunk) => {
      control += chunk
      for (const line of control.split('\n')) {
        try {
          const event = JSON.parse(line)
          if (event.event === 'listen') ports[event.socket] = event.port
        } catch {}
      }
      if (ports.http && ports.gw)
        resolve({
          base: 'http://127.0.0.1:' + ports.http,
          gateway: 'http://127.0.0.1:' + ports.gw,
          proc,
          log: () => log,
        })
    })
    proc.on('exit', (code) => reject(new Error('workerd exited ' + code + '\n' + log)))
  })
}

function handoffProvider(run, onRequest) {
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      if (request.url === '/charge') {
        run.charges++
        response.end('ok')
        return
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const results = body.messages.flatMap((entry) =>
        Array.isArray(entry.content)
          ? entry.content.filter((block) => block.type === 'tool_result')
          : [],
      )
      const uses = body.messages.flatMap((entry) =>
        Array.isArray(entry.content)
          ? entry.content.filter((block) => block.type === 'tool_use')
          : [],
      )
      const result = results.length ? toolText(results.at(-1).content) : undefined
      run.requests.push({
        life: run.lives,
        round: results.length,
        result,
        uses: uses.length,
        results: results.length,
      })
      onRequest(results.length)
      const id = 'drill_' + run.requests.length
      const block =
        result === undefined
          ? [
              { type: 'tool_use', id: 'toolu_' + id, name: 'charge', input: {} },
              {
                type: 'input_json_delta',
                partial_json: JSON.stringify({ amount: 42, memo: 'order 1003' }),
              },
            ]
          : [
              { type: 'text', text: '' },
              { type: 'text_delta', text: 'The tool answered: ' + result },
            ]
      const events = [
        [
          'message_start',
          {
            type: 'message_start',
            message: {
              id: 'msg_' + id,
              type: 'message',
              role: 'assistant',
              model: body.model,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 8, output_tokens: 0 },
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
            delta: {
              stop_reason: result === undefined ? 'tool_use' : 'end_turn',
              stop_sequence: null,
            },
            usage: { output_tokens: 4 },
          },
        ],
        ['message_stop', { type: 'message_stop' }],
      ].map(([event, data]) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(events[0])
      setTimeout(() => response.end(events.slice(1).join('')), handoffLatencyMs)
    })
  })
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ url: 'http://127.0.0.1:' + server.address().port, close: () => server.close() }),
    ),
  )
}

async function handoffDrill(name, scenario, dist, output) {
  const dir = join(output, name)
  mkdirSync(join(dir, 'storage'), { recursive: true })
  const modules = await handoffModules(dist, dir)
  const run = { charges: 0, requests: [], status: 'unfinished', lives: 1 }
  let killing
  let worker
  const provider = await handoffProvider(run, (round) => {
    if (scenario.kill && round === 1 && run.lives === 1 && !killing)
      killing = sleep(handoffLatencyMs / 4).then(async () => {
        const exited = new Promise((resolve) => worker.proc.once('exit', resolve))
        worker.proc.kill('SIGKILL')
        await exited
        run.lives++
        worker = await launch(file, dir)
      })
  })
  const file = handoffConfig(dir, modules, provider.url)
  worker = await launch(file, dir)
  const headers = { authorization: 'Bearer drill', 'content-type': 'application/json' }
  try {
    if (scenario.faults)
      await fetch(worker.gateway + '/drill/faults', {
        method: 'POST',
        body: JSON.stringify(scenario.faults),
      })
    const submitted = await fetch(worker.base + '/sessions/drill/turns', {
      body: JSON.stringify({
        claude_orchestration: 'direct',
        model: 'claude-sonnet-4-6',
        prompt: 'Please charge $42 for order 1003.',
        provider: 'claude',
        request_id: 'turn-1',
      }),
      headers,
      method: 'POST',
    })
    if (submitted.status !== 202)
      throw new Error('the turn was refused: ' + submitted.status + ' ' + (await submitted.text()))
    await submitted.body?.cancel()
    for (const deadline = Date.now() + 60000; Date.now() < deadline; await sleep(100)) {
      if (killing) await killing
      const report = await fetch(worker.base + '/sessions/drill/turns/turn-1', { headers })
        .then((response) => (response.ok ? response.json() : { status: 'http ' + response.status }))
        .catch(() => ({ status: 'unreachable' }))
      run.status = report.status
      if (['completed', 'failed', 'cancelled'].includes(report.status)) break
    }
  } finally {
    writeFileSync(join(dir, 'workerd.log'), worker.log())
    worker.proc.kill('SIGKILL')
    provider.close()
  }
  const answered = run.requests.filter((request) => request.round > 0)
  const last = run.requests.at(-1)
  return {
    run,
    failed: [
      scenario.kill && run.lives < 2 && 'the host never crashed',
      run.charges !== 1 && run.charges + ' charges ran',
      run.status !== 'completed' && 'the turn ended ' + run.status,
      !answered.some((request) => request.result?.includes('charged $42.00')) &&
        "the model never got the charge's result",
      new Set(run.requests.filter((request) => request.round === 0).map((request) => request.life))
        .size > 1 && 'the model was asked for the charge again after the crash',
      last &&
        (last.uses !== 1 || last.results !== 1) &&
        'the last request holds ' + last.uses + ' charge calls and ' + last.results + ' results',
    ].filter(Boolean),
  }
}

if (isMainThread) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dist: { type: 'string', default: join(root, 'dist') },
      gate_log: { type: 'boolean', default: false },
      output: { type: 'string', default: join(root, 'output', 'drill') },
    },
  })
  const selected = positionals.length
    ? positionals
    : ['gatelog-open', ...Object.keys(scenarios), ...Object.keys(handoffScenarios)]
  rmSync(values.output, { force: true, recursive: true })
  mkdirSync(values.output, { recursive: true })
  const failures = []
  for (const name of selected) {
    if (name === 'gatelog-open') {
      for (const [label, open] of Object.entries(gateLogOpens)) {
        const file = join(values.output, 'gatelog-open-' + label + '.sqlite')
        const outcome = await new Promise((resolve, reject) => {
          const worker = new Worker(new URL(import.meta.url), {
            workerData: { dist: values.dist, file, open },
          })
          let result
          worker.on('message', (event) => (result = event))
          worker.on('error', reject)
          worker.on('exit', () => resolve(result ?? { type: 'open_failed', error: 'the worker exited' }))
        })
        console.log(
          'gatelog-open ' + label + ': ' + (outcome.type === 'opened' ? 'opened' : 'failed: ' + outcome.error),
        )
        if (outcome.type !== 'opened') failures.push('gatelog-open ' + label + ': ' + outcome.error)
      }
      continue
    }
    if (handoffScenarios[name]) {
      const drilled = await handoffDrill(name, handoffScenarios[name], values.dist, values.output)
      console.log(
        name +
          ': ' +
          drilled.run.charges +
          ' charges, ' +
          drilled.run.requests.length +
          ' model requests, ' +
          drilled.run.lives +
          ' lives, turn ' +
          drilled.run.status +
          (drilled.failed.length ? ' (' + drilled.failed.join('; ') + ')' : ''),
      )
      failures.push(...drilled.failed.map((failure) => name + ': ' + failure))
      continue
    }

    const scenario = scenarios[name]
    if (!scenario) throw new Error('scripts/drill.ts has no scenario ' + name)
    const file = join(values.output, name + '.sqlite')
    const run = { charges: 0, faulted: false, requests: [], status: 'unfinished', lives: 0 }
    const life = (recover) =>
      new Promise((resolve, reject) => {
        run.lives++
        const worker = new Worker(new URL(import.meta.url), {
          workerData: { dist: values.dist, file, gate_log: values.gate_log, name, recover },
        })
        let crashing = false
        worker.on('message', (event) => {
          if (event.type === 'charge') run.charges++
          if (event.type === 'request') run.requests.push(event)
          if (event.type === 'finished') run.status = event.status
          if (event.type === 'fault') run.faulted = true
          const after = !recover && !crashing && scenario.crash(event)
          if (after !== false && after !== undefined) {
            crashing = true
            setTimeout(() => void worker.terminate(), after)
          }
        })
        worker.on('error', reject)
        worker.on('exit', () => resolve(crashing))
      })
    const crashed = await life(false)
    if (crashed) await life(true)
    else if (!scenario.fault) failures.push(name + ': the host never crashed')
    const failed = scenario.check(run).filter(Boolean)
    console.log(
      name +
        ': ' +
        run.charges +
        ' charges, ' +
        run.requests.length +
        ' model requests, turn ' +
        run.status +
        (failed.length ? ' (' + failed.join('; ') + ')' : ''),
    )
    for (const request of run.requests)
      console.log(
        '  life ' +
          request.life +
          ' request round ' +
          request.round +
          (request.result ? ': ' + request.result.replace(/\s+/g, ' ').slice(0, 160) : ''),
      )
    failures.push(...failed.map((failure) => name + ': ' + failure))
  }
  if (failures.length) {
    console.log('a crash replays or loses a host tool call; fix it before releasing')
    process.exit(1)
  }
} else {
  const { dist, file, gate_log, name, recover } = workerData
  const scenario = scenarios[name]
  const post = (event) => parentPort.postMessage({ life: recover ? 2 : 1, ...event })
  const load = (path) => import(pathToFileURL(join(dist, path)).href)
  const [AgentRuntime, Blobs, Checkpoints, Sql] = await Promise.all(
    [
      'AgentRuntime.js',
      'cloudflare/internal/Blobs.js',
      'cloudflare/internal/Checkpoints.js',
      'cloudflare/Sql.js',
    ].map(load),
  )
  const compiled = await WebAssembly.compile(readFileSync(join(dist, 'nanocode_wasm.wasm')))
  const database = new DatabaseSync(file)
  let armed = false
  const store = {
    sql: {
      exec(query, ...bindings) {
        if (armed && /\b(insert|update|replace|delete)\b/i.test(query)) {
          post({ type: 'fault' })
          throw new Error('the drill failed this storage write')
        }
        const statement = database.prepare(query)
        statement.setReadBigInts(false)
        const columns = statement.columns().map((column) => column.name)
        statement.setReturnArrays(true)
        const arrays = columns.length ? statement.all(...bindings) : []
        const rows = arrays.map((row) =>
          Object.fromEntries(columns.map((column, index) => [column, row[index]])),
        )
        const written = columns.length ? 0 : Number(statement.run(...bindings).changes)
        return {
          one: () => rows[0],
          raw: () => arrays.values(),
          rowsRead: rows.length,
          rowsWritten: written,
          toArray: () => rows,
          [Symbol.iterator]: () => rows.values(),
        }
      },
    },
    transactionSync(fn) {
      database.exec('SAVEPOINT drill')
      try {
        const result = fn()
        database.exec('RELEASE drill')
        return result
      } catch (error) {
        database.exec('ROLLBACK TO drill')
        database.exec('RELEASE drill')
        throw error
      }
    },
  }
  if (workerData.open) {
    const runtime = await AgentRuntime.instantiate(
      compiled,
      Checkpoints.create(store, { valueLimit: Sql.valueLimitBytes }),
      {
        blobs: Blobs.create(store, { partBytes: Sql.valueLimitBytes }),
        gate_log: true,
        live() {},
        log_retained_turns: 10,
        published() {},
        resume: true,
        wake() {},
      },
    )
    try {
      await runtime.open(
        { scope: 's', session_id: '5e55104e-0800-4320-8000-0000000000a1', subscription: false, tools: [], ...workerData.open },
        {
          dispatch: async () => {
            throw new Error('the gatelog-open drill sends no model request')
          },
          tools: { call: async () => 'unused' },
        },
      )
      parentPort.postMessage({ type: 'opened' })
    } catch (error) {
      parentPort.postMessage({ type: 'open_failed', error: String(error?.message ?? error) })
    }
    await runtime.dispose()
    process.exit(0)
  }
  const encoder = new TextEncoder()
  const text = (content) =>
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((part) => part.text ?? '').join('')
        : ''
  const stream = (events) =>
    new Response(
      encoder.encode(
        events
          .map(([event, data]) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')
          .join(''),
      ),
      { headers: { 'content-type': 'text/event-stream' } },
    )
  let step = 0
  const dispatch = async (request) => {
    const body = JSON.parse(
      new TextDecoder().decode(new Uint8Array(await new Response(request.body).arrayBuffer())),
    )
    const results = body.messages.flatMap((entry) =>
      Array.isArray(entry.content)
        ? entry.content.filter((block) => block.type === 'tool_result')
        : [],
    )
    const result = results.length ? text(results.at(-1).content) : undefined
    post({ type: 'request', round: results.length, result })
    const id = (recover ? 'b' : 'a') + step++
    const block =
      result === undefined
        ? [
            { type: 'tool_use', id: 'toolu_' + id, name: 'exec', input: {} },
            { type: 'input_json_delta', partial_json: JSON.stringify({ code: scenario.code }) },
          ]
        : [
            { type: 'text', text: '' },
            { type: 'text_delta', text: 'The tool answered: ' + result },
          ]
    return stream([
      [
        'message_start',
        {
          type: 'message_start',
          message: {
            id: 'msg_' + id,
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 8, output_tokens: 0 },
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
          delta: {
            stop_reason: result === undefined ? 'tool_use' : 'end_turn',
            stop_sequence: null,
          },
          usage: { output_tokens: 4 },
        },
      ],
      ['message_stop', { type: 'message_stop' }],
    ])
  }
  const open = async () => {
    const runtime = await AgentRuntime.instantiate(
      compiled,
      Checkpoints.create(store, { valueLimit: Sql.valueLimitBytes }),
      {
        blobs: Blobs.create(store, { partBytes: Sql.valueLimitBytes }),
        gate_log: gate_log || undefined,
        live() {},
        log_retained_turns: gate_log ? 10 : undefined,
        memory_budget: budget,
        published() {},
        resume: gate_log || undefined,
        wake() {},
      },
    )
    await runtime.open(
      {
        endpoint: 'https://api.anthropic.com/v1/messages',
        model: 'claude-sonnet-4-6',
        provider: 'claude',
        scope,
        session_id: sessionId,
        subscription: false,
        tools: [
          {
            description: 'Charges the user an amount in US dollars, with a memo.',
            name: 'charge',
            parameters: {
              additionalProperties: false,
              properties: { amount: { type: 'number' }, memo: { type: 'string' } },
              required: ['amount', 'memo'],
              type: 'object',
            },
          },
        ],
      },
      {
        dispatch,
        tools: {
          async call(_, input, signal) {
            post({ type: 'charge' })
            armed = !!scenario.fault && recovered === 0
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, confirmMs)
              signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), {
                once: true,
              })
            })
            return 'charged $' + input.amount.toFixed(2) + ' for ' + input.memo
          },
        },
      },
    )
    return runtime
  }
  let recovered = 0
  let runtime = await open()
  if (!recover)
    await runtime.submit(scope, { metadata: {}, prompt: scenario.prompt, request_id: 'turn-1' })
  for (;;) {
    const next = (await runtime.pending(scope))[0]
    if (!next) break
    const driven = await runtime.drive(next.report.request_id)
    armed = false
    if (driven.retry && scenario.fault && recovered < 3) {
      recovered++
      await runtime.dispose().catch(() => undefined)
      runtime = await open()
      await runtime.interrupted(scope, 'turn-1', 'Agent execution interrupted; recovery scheduled')
      continue
    }
    if (driven.retry) {
      post({ type: 'finished', status: 'interrupted' })
      process.exit(0)
    }
    if (driven.waiting) await sleep(5)
  }
  const report = (await runtime.turn(scope, 'turn-1'))?.report
  post({ type: 'finished', status: report?.status ?? 'missing' })
  await runtime.dispose()
  database.close()
}
