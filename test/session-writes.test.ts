import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import { AgentRuntime, type Contracts } from 'nanocode-ts'
import * as Sql from '../src/cloudflare/Sql.ts'

const root = mkdtempSync(join(tmpdir(), 'nc-session-writes-'))
after(() => rmSync(root, { recursive: true, force: true }))

const encoder = new TextEncoder()
const module = await WebAssembly.compile(
  readFileSync(new URL(import.meta.resolve('nanocode-ts/nanocode_wasm.wasm'))),
)

type Written = { statements: number; bytes: number; most: number }

function storage(path: string, written: Written): Sql.Storage {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL')
  let depth = 0
  return {
    sql: {
      exec(query, ...bindings) {
        const statement = db.prepare(query)
        statement.setReturnArrays(true)
        const values = bindings.map((value) =>
          value instanceof ArrayBuffer ? new Uint8Array(value) : value,
        )
        const reads = statement.columns().length > 0
        const rows = reads ? statement.all(...values) : (statement.run(...values), [])
        if (!/^\s*select\b/i.test(query)) {
          const bytes = Sql.bytes(bindings)
          written.statements++
          written.bytes += bytes
          written.most = Math.max(written.most, bytes)
        }
        const raw = rows.map((row) =>
          (row as unknown[]).map((value) =>
            value instanceof Uint8Array
              ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
              : value,
          ),
        ) as Contracts.SqlValue[][]
        return { raw: () => raw[Symbol.iterator](), rowsRead: rows.length, rowsWritten: 0 }
      },
    },
    transactionSync(closure) {
      if (depth > 0) return closure()
      depth++
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = closure()
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      } finally {
        depth--
      }
    },
  }
}

function words(seed: number, length: number): string {
  let state = seed
  let text = ''
  while (text.length < length) {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
    text += state.toString(36) + ' '
  }
  return text
}

function reply(step: number): Response {
  const events = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'm' + step,
          type: 'message',
          role: 'assistant',
          model: 'claude-haiku-5-5',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 8, output_tokens: 0 },
        },
      },
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: words(step + 1, 512) },
      },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ] as const
  const body = events
    .map(([name, data]) => 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n')
    .join('')
  return new Response(encoder.encode(body), { headers: { 'content-type': 'text/event-stream' } })
}

type Session = { runtime: AgentRuntime.AgentRuntime; scope: string; turns: number }

async function open(sql: Contracts.SqlHost, scope: string, turns = 0): Promise<Session> {
  const runtime = await AgentRuntime.instantiate(module, sql, { published() {} })
  let step = turns
  await runtime.open(
    {
      scope,
      session_id: '01a22500-0000-7000-8000-000000000002',
      provider: 'claude',
      model: 'claude-haiku-5-5',
      endpoint: 'https://api.anthropic.com/v1/messages',
      subscription: false,
      code_mode: false,
      hands: false,
      tools: [],
    },
    { dispatch: async () => reply(step++) },
  )
  return { runtime, scope, turns }
}

async function turn(session: Session, promptBytes = 1024): Promise<void> {
  const id = 't' + session.turns
  await session.runtime.submit(session.scope, {
    request_id: id,
    prompt: words(-session.turns - 1, promptBytes),
    metadata: {},
  })
  session.turns++
  for (;;) {
    const next = (await session.runtime.pending(session.scope))[0]
    if (!next) break
    await session.runtime.drive(next.report.request_id)
  }
  const report = (await session.runtime.turn(session.scope, id))?.report
  assert.equal(report?.status, 'completed', JSON.stringify(report))
}

const snapshotRatio = 1

test('bytes written per turn stay flat over a long session', async () => {
  const turns = 1200
  const written: Written = { statements: 0, bytes: 0, most: 0 }
  const session = await open(Sql.create(storage(join(root, 'flat.sqlite'), written)), 's')
  const counts: number[] = []
  try {
    for (let index = 0; index < turns; index++) {
      const before = written.bytes
      await turn(session)
      counts.push(written.bytes - before)
    }
  } finally {
    await session.runtime.dispose()
  }

  const half = turns / 2
  const mean = (values: readonly number[]) =>
    values.reduce((sum, value) => sum + value, 0) / values.length
  const first = mean(counts.slice(0, half))
  const last = mean(counts.slice(half))
  assert.ok(
    last <= first * (1 + 1 / snapshotRatio),
    'turns ' +
      (half + 1) +
      '..' +
      turns +
      ' wrote ' +
      Math.round(last) +
      ' bytes per turn, turns 1..' +
      half +
      ' ' +
      Math.round(first) +
      ': ' +
      counts.join(' '),
  )
})

async function limited(options: { reported: boolean; valueLimit: number }) {
  const written: Written = { statements: 0, bytes: 0, most: 0 }
  const path = join(root, 'limit-' + options.reported + '.sqlite')
  const host = Sql.create(storage(path, written), { valueLimit: options.valueLimit })
  const refused: Sql.TooLargeError[] = []
  const sql: Contracts.SqlHost = {
    sole_writer: host.sole_writer,
    ...(options.reported ? { value_limit: host.value_limit } : {}),
    transaction(kind, operation, statements, access) {
      try {
        return host.transaction(kind, operation, statements, access)
      } catch (error) {
        if (error instanceof Sql.TooLargeError) refused.push(error)
        throw error
      }
    },
  }
  return { path, refused, sql, written }
}

test('no statement binds more than the host row limit while a gate outgrows it, across a reopen', async () => {
  const valueLimit = 1 << 15
  const scope = 'session-' + 'x'.repeat(56)
  const host = await limited({ reported: true, valueLimit })
  let session = await open(host.sql, scope)
  try {
    for (let index = 0; index < 4; index++) await turn(session, 1 << 16)
    await session.runtime.dispose()
    session = await open(host.sql, scope, session.turns)
    for (let index = 0; index < 2; index++) await turn(session, 1 << 16)
  } finally {
    await session.runtime.dispose()
  }

  const db = new DatabaseSync(host.path)
  const parts = db
    .prepare('SELECT count(*) AS n FROM mws_spill')
    .get()
  db.close()
  assert.deepEqual(host.refused, [])
  assert.ok(Number(parts?.n) > 0, 'no gate spilled past the ' + valueLimit + '-byte limit')
  assert.ok(host.written.most <= valueLimit, 'a statement bound ' + host.written.most + ' bytes')
})

test('canary: a runtime not told the row limit is refused with Sql.TooLargeError before the host writes', async () => {
  const valueLimit = 1 << 15
  const scope = 'session-' + 'x'.repeat(56)
  const host = await limited({ reported: false, valueLimit })
  const session = await open(host.sql, scope)
  try {
    await assert.rejects(async () => {
      for (let index = 0; index < 4; index++) await turn(session, 1 << 16)
    })
  } finally {
    await session.runtime.dispose().catch(() => {})
  }

  assert.ok(host.refused.length > 0, 'no statement was refused')
  assert.ok(host.refused.every((error) => error.max === valueLimit && error.bytes > valueLimit))
  assert.ok(
    host.written.most <= valueLimit,
    'the host wrote a statement of ' + host.written.most + ' bytes',
  )
})
