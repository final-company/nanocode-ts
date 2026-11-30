import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const root = join(import.meta.dirname, '..')
const { values } = parseArgs({
  options: {
    dist: { type: 'string', default: join(root, 'dist') },
    output: { type: 'string', default: join(root, 'output', 'reopen') },
  },
})
const config = JSON.parse(readFileSync(join(root, 'scripts', 'reopen.json'), 'utf8'))
const { budget, workload } = config

const clock = { now: Date.parse(workload.epoch) }
const RealDate = Date
globalThis.Date = class extends RealDate {
  constructor(...args) {
    super(...(args.length ? args : [clock.now]))
  }

  static now() {
    return clock.now
  }
}
performance.now = () => clock.now - Date.parse(workload.epoch)

let counter = 0
const random = (target) => {
  const view = new Uint8Array(target.buffer, target.byteOffset, target.byteLength)
  for (let offset = 0; offset < view.length; ) {
    const block = createHash('sha256')
      .update(workload.sessionId + ':' + counter++)
      .digest()
    const length = Math.min(block.length, view.length - offset)
    view.set(block.subarray(0, length), offset)
    offset += length
  }
  return target
}
Object.defineProperty(crypto, 'getRandomValues', { configurable: true, value: random })
Object.defineProperty(crypto, 'randomUUID', {
  configurable: true,
  value: () => {
    const hex = Buffer.from(random(new Uint8Array(16))).toString('hex')
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20),
    ].join('-')
  },
})
Math.random = () => random(new Uint32Array(1))[0] / 2 ** 32

const load = (path) => import(pathToFileURL(join(values.dist, path)).href)
const [AgentRuntime, Blobs, Checkpoints, Sql] = await Promise.all(
  [
    'AgentRuntime.js',
    'cloudflare/internal/Blobs.js',
    'cloudflare/internal/Checkpoints.js',
    'cloudflare/Sql.js',
  ].map(load),
)
const compiled = await WebAssembly.compile(readFileSync(join(values.dist, 'nanocode_wasm.wasm')))
const encoder = new TextEncoder()
const literal = 'L'.repeat(workload.literalChars)
const mebibytes = (bytes) => (bytes / 2 ** 20).toFixed(1) + ' MiB'

const program = (turn) =>
  "const big = '" +
  literal +
  "'; for (let j = 0; j < " +
  workload.lookups +
  "; j++) await tools.lookup({ key: 'k' + j }); store('s" +
  (turn % workload.keys) +
  "', 'x'.repeat(" +
  workload.storeChars +
  ') + ' +
  turn +
  "); text('r'.repeat(" +
  workload.textChars +
  ') + big.length)'

const stream = (events) =>
  new Response(
    encoder.encode(
      events
        .map(([event, data]) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')
        .join(''),
    ),
    { headers: { 'content-type': 'text/event-stream' } },
  )

function answer(step, code, inputTokens) {
  const block =
    code === null
      ? [
          { type: 'text', text: '' },
          { type: 'text_delta', text: 'done ' + step },
        ]
      : [
          { type: 'tool_use', id: 'toolu_' + step, name: 'exec', input: {} },
          { type: 'input_json_delta', partial_json: JSON.stringify({ code }) },
        ]

  return stream([
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_' + step,
          type: 'message',
          role: 'assistant',
          model: workload.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: inputTokens, output_tokens: 0 },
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
        delta: { stop_reason: code === null ? 'end_turn' : 'tool_use', stop_sequence: null },
        usage: { output_tokens: workload.outputTokens },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ])
}

function storage(file) {
  const database = new DatabaseSync(file)

  const sql = {
    exec(query, ...bindings) {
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
  }

  return {
    close: () => database.close(),
    sql,
    transactionSync(fn) {
      database.exec('SAVEPOINT reopen')
      try {
        const result = fn()
        database.exec('RELEASE reopen')
        return result
      } catch (error) {
        database.exec('ROLLBACK TO reopen')
        database.exec('RELEASE reopen')
        throw error
      }
    },
  }
}

function session() {
  let pending = null
  let step = 0
  let turn = 0

  const options = {
    dispatch: async (request) => {
      const code = pending
      pending = null
      return answer(
        turn + '_' + step++,
        code,
        Math.ceil(request.body.byteLength / workload.bytesPerToken),
      )
    },
    tools: { call: async (_, input) => ({ key: input.key, value: turn }) },
  }

  return {
    async open(store) {
      const runtime = await AgentRuntime.instantiate(
        compiled,
        Checkpoints.create(store, { valueLimit: Sql.valueLimitBytes }),
        {
          blobs: Blobs.create(store, { partBytes: Sql.valueLimitBytes }),
          live() {},
          log_restarts: workload.logRestarts,
          published() {},
          wake() {},
        },
      )
      await runtime.open(
        {
          auto_compact_window_tokens: workload.compactWindowTokens,
          endpoint: workload.endpoint,
          model: workload.model,
          provider: workload.provider,
          scope: workload.scope,
          session_id: workload.sessionId,
          subscription: false,
          tools: [
            {
              description: 'Look up a key.',
              name: 'lookup',
              parameters: {
                properties: { key: { type: 'string' } },
                required: ['key'],
                type: 'object',
              },
            },
          ],
        },
        options,
      )
      return runtime
    },
    async turn(runtime, index) {
      pending = program(index)
      step = 0
      turn = index

      const id = 't' + index
      await runtime.submit(workload.scope, { metadata: {}, prompt: 'go', request_id: id })
      for (;;) {
        const next = (await runtime.pending(workload.scope))[0]
        if (!next) break
        const driven = await runtime.drive(next.report.request_id)
        if (driven.waiting) await new Promise((resolve) => setTimeout(resolve))
      }

      const report = (await runtime.turn(workload.scope, id))?.report
      if (report?.status !== 'completed')
        throw new Error('turn ' + index + ' ended ' + JSON.stringify(report))
    },
  }
}

rmSync(values.output, { force: true, recursive: true })
mkdirSync(values.output, { recursive: true })

const agent = session()
const built = storage(join(values.output, 'built.sqlite'))
const builder = await agent.open(built)
const snapshot = (turns) => join(values.output, turns + '.sqlite')
let done = 0
for (const turns of workload.turns) {
  for (; done < turns; done++) await agent.turn(builder, done)
  built.sql.exec("VACUUM INTO '" + snapshot(turns) + "'")
}
await builder.dispose()
built.close()

const measured = []
for (const turns of workload.turns) {
  const file = join(values.output, turns + '-reopened.sqlite')
  copyFileSync(snapshot(turns), file)
  clock.now += workload.idleMs

  const store = storage(file)
  const runtime = await agent.open(store)
  const bytes = runtime.memoryBytes
  await agent.turn(runtime, turns)
  measured.push({ after: runtime.memoryBytes, bytes, turns })
  await runtime.dispose()
  store.close()
}

const limit = budget.isolateBytes * budget.reopenShare
const first = measured[0]
const last = measured.at(-1)
const failures = []
for (const entry of measured) {
  console.log(
    'reopen after ' +
      entry.turns +
      ' turns: ' +
      entry.bytes +
      ' bytes (' +
      mebibytes(entry.bytes) +
      '), ' +
      mebibytes(entry.after) +
      ' after the next turn',
  )
  if (entry.bytes > limit)
    failures.push(
      'reopen after ' +
        entry.turns +
        ' turns holds ' +
        mebibytes(entry.bytes) +
        ' of ' +
        mebibytes(limit),
    )
}

const growth = last.bytes / first.bytes
console.log(
  'reopen growth from ' +
    first.turns +
    ' to ' +
    last.turns +
    ' turns: ' +
    growth.toFixed(2) +
    'x of ' +
    budget.growth +
    'x',
)
if (growth > budget.growth)
  failures.push(
    'reopen memory grows ' +
      growth.toFixed(2) +
      'x from ' +
      first.turns +
      ' to ' +
      last.turns +
      ' turns, more than ' +
      budget.growth +
      'x',
  )

if (failures.length > 0) {
  console.error(failures.join('\n') + '\nfind what a reopened session holds before releasing')
  process.exit(1)
}
