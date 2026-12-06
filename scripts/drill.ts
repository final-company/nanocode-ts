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

const gateLogOpens = {
  claude: {
    endpoint: 'https://api.anthropic.com/v1/messages',
    model: 'claude-sonnet-4-6',
    provider: 'claude',
  },
  codex: { endpoint: 'https://api.openai.com/v1', model: 'gpt-5.2', provider: 'codex' },
  'codex-workers-ai': {
    cloudflare_account_id: '0123456789abcdef0123456789abcdef',
    endpoint: 'https://api.openai.com/v1',
    gateway: 'workers_ai',
    model: '@cf/openai/gpt-oss-120b',
    provider: 'codex',
  },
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

const workerd = typeof workerdModule === 'string' ? workerdModule : workerdModule.default

const toolText = (content) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => part.text ?? '').join('')
      : ''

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

if (isMainThread) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dist: { type: 'string', default: join(root, 'dist') },
      output: { type: 'string', default: join(root, 'output', 'drill') },
    },
  })
  const selected = positionals.length ? positionals : ['gatelog-open', ...Object.keys(scenarios)]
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
          worker.on('exit', () =>
            resolve(result ?? { type: 'open_failed', error: 'the worker exited' }),
          )
        })
        console.log(
          'gatelog-open ' +
            label +
            ': ' +
            (outcome.type === 'opened' ? 'opened' : 'failed: ' + outcome.error),
        )
        if (outcome.type !== 'opened') failures.push('gatelog-open ' + label + ': ' + outcome.error)
      }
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
          workerData: { dist: values.dist, file, name, recover },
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
  const { dist, file, name, recover } = workerData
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
        live() {},
        published() {},
        resume: true,
        wake() {},
      },
    )
    try {
      await runtime.open(
        {
          scope: 's',
          session_id: '019ae2c0-0000-7000-8000-0000000000a1',
          subscription: false,
          tools: [],
          ...workerData.open,
        },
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
        live() {},
        log_retained_turns: 10,
        memory_budget: budget,
        published() {},
        resume: true,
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
            effect: 'external',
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
