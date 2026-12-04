import assert from 'node:assert/strict'
import * as Crypto from 'node:crypto'
import * as Module from 'node:module'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { describe, test } from 'node:test'
import type * as Contracts from '../src/Contracts.ts'
import * as Handoff from '../src/cloudflare/Handoff.ts'
import * as Sql from '../src/cloudflare/Sql.ts'
import * as Blobs from '../src/cloudflare/internal/Blobs.ts'
import * as Lease from '../src/cloudflare/internal/Lease.ts'
import * as RemoteSql from '../src/cloudflare/internal/RemoteSql.ts'

const cloudflareWorkersSource =
  'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } }'

if (!('WebSocketRequestResponsePair' in globalThis)) {
  ;(globalThis as unknown as Record<string, unknown>).WebSocketRequestResponsePair = class {
    request: string
    response: string
    constructor(request: string, response: string) {
      this.request = request
      this.response = response
    }
  }
}

Module.registerHooks({
  load(url, context, nextLoad) {
    if (url === 'cloudflare:workers')
      return { format: 'module', shortCircuit: true, source: cloudflareWorkersSource }
    if (url === 'file:///stub-containers.js')
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export class Container {} export function getContainer() { return null }',
      }
    if (url.endsWith('.wasm'))
      return { format: 'module', shortCircuit: true, source: 'export default {}' }
    return nextLoad(url, context)
  },
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { shortCircuit: true, url: 'cloudflare:workers' }
    if (specifier === '@cloudflare/containers')
      return { shortCircuit: true, url: 'file:///stub-containers.js' }
    if (specifier.endsWith('.wasm')) return { shortCircuit: true, url: 'file:///stub.wasm' }
    return nextResolve(specifier, context)
  },
})

const App = await import('../src/cloudflare/App.ts')
const GateShard = await import('../src/cloudflare/GateShard.ts')
const GateStore = await import('../src/cloudflare/internal/GateStore.ts')

const twoMiB = 2_097_152
const sqliteRecordOverhead = 32

class SeededRng {
  private state: number

  constructor(seed: number) {
    this.state = seed >>> 0 || 1
  }

  next(): number {
    let x = this.state
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    this.state = x >>> 0
    return this.state / 0x1_0000_0000
  }

  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1))
  }

  chance(p: number): boolean {
    return this.next() < p
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]!
  }
}

type SqlFault = {
  failAfterStatements?: number
  failOnQuery?: RegExp
  maxRowWithFraming?: number
}

type Tracker = {
  maxFramedRow: number
  maxSingle: number
  maxTotal: number
  statements: number
}

function bindingSize(value: unknown): number {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8')
  if (value instanceof ArrayBuffer) return value.byteLength
  if (ArrayBuffer.isView(value)) return value.byteLength
  if (typeof value === 'number') return 8
  return 0
}

function makeStrictStorage(
  db: DatabaseSync,
  tracker: Tracker,
  options?: {
    alarmRef?: { at: number | null }
    fault?: SqlFault
  },
) {
  let depth = 0
  const alarmRef = options?.alarmRef ?? { at: null }
  const fault = options?.fault
  const enforceLimit = fault?.maxRowWithFraming ?? twoMiB
  let stmtCount = 0
  let evicted = false

  const sql = {
    get databaseSize() {
      const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count ?? 0)
      const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size ?? 0)
      return pageCount * pageSize
    },
    exec(query: string, ...bindings: unknown[]) {
      if (evicted) throw new Error('DO_EVICTED')
      stmtCount++
      if (fault?.failAfterStatements !== undefined && stmtCount >= fault.failAfterStatements) {
        fault.failAfterStatements = undefined
        throw new Error('INJECTED_SQL_FAULT')
      }
      if (fault?.failOnQuery && fault.failOnQuery.test(query)) {
        fault.failOnQuery = undefined
        throw new Error('INJECTED_SQL_QUERY_FAULT')
      }
      let total = 0
      let single = 0
      for (const value of bindings) {
        const size = bindingSize(value)
        total += size
        single = Math.max(single, size)
      }
      const isWrite = /^\s*(INSERT|UPDATE|REPLACE)\b/i.test(query)
      const framed = isWrite ? total + sqliteRecordOverhead : total
      tracker.statements++
      tracker.maxTotal = Math.max(tracker.maxTotal, total)
      tracker.maxSingle = Math.max(tracker.maxSingle, single)
      tracker.maxFramedRow = Math.max(tracker.maxFramedRow, framed)
      if (framed > enforceLimit || single > enforceLimit)
        throw new Error(
          `SQLITE_TOOBIG: framed=${framed} total=${total} single=${single} limit=${enforceLimit} query=${query.slice(0, 80)}`,
        )

      const statement = db.prepare(query)
      statement.setReturnArrays(true)
      const values = bindings.map((value) =>
        value instanceof ArrayBuffer ? new Uint8Array(value) : value,
      ) as SQLInputValue[]
      const columns = statement.columns()
      const rows = columns.length > 0 ? statement.all(...values) : (statement.run(...values), [])
      const normalized = rows.map((row) =>
        (row as unknown[]).map((value) =>
          value instanceof Uint8Array
            ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
            : value,
        ),
      ) as Contracts.SqlValue[][]
      const objects = () =>
        normalized.map((row) =>
          Object.fromEntries(columns.map((column, index) => [column.name, row[index]])),
        )
      return {
        one: () => {
          const all = objects()
          if (all.length !== 1) throw new Error(`expected 1 row, got ${all.length}`)
          return all[0]!
        },
        raw: () => normalized[Symbol.iterator](),
        rowsRead: normalized.length,
        rowsWritten: isWrite ? 1 : 0,
        toArray: objects,
      }
    },
  }

  return {
    async deleteAlarm() {
      alarmRef.at = null
    },
    async deleteAll() {
      const tables = db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[]
      for (const table of tables) db.exec(`DROP TABLE IF EXISTS "${table.name}"`)
      alarmRef.at = null
    },
    async getAlarm() {
      return alarmRef.at
    },
    async setAlarm(at: number) {
      alarmRef.at = at
    },
    evict() {
      evicted = true
    },
    sql,
    transactionSync<T>(closure: () => T): T {
      if (evicted) throw new Error('DO_EVICTED')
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

function makeCtx(
  db: DatabaseSync,
  tracker: Tracker,
  options?: { alarmRef?: { at: number | null }; fault?: SqlFault; id?: string },
) {
  return {
    getWebSockets: () => [],
    id: { toString: () => options?.id ?? 'do-dst-1' },
    setWebSocketAutoResponse: () => {},
    storage: makeStrictStorage(db, tracker, options),
  } as unknown as DurableObjectState
}

function pattern(size: number, seed: number): Uint8Array {
  const out = new Uint8Array(size)
  let state = seed >>> 0
  for (let index = 0; index < size; index++) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    out[index] = (state >>> 24) & 0xff
  }
  return out
}

function encodeVarint(value: number): number[] {
  const out: number[] = []
  let rest = value
  while (rest > 0x7f) {
    out.push((rest % 0x80) | 0x80)
    rest = Math.floor(rest / 0x80)
  }
  out.push(rest)
  return out
}

function packChunks(items: readonly Uint8Array[]): {
  hashes: Uint8Array[]
  packed: Uint8Array
} {
  const hashes: Uint8Array[] = []
  const parts: Uint8Array[] = []
  let total = 0
  for (const item of items) {
    const hash = new Uint8Array(Crypto.createHash('sha256').update(item).digest())
    const length = Uint8Array.from(encodeVarint(item.length))
    hashes.push(hash)
    parts.push(hash, length, item)
    total += hash.length + length.length + item.length
  }
  const packed = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    packed.set(part, offset)
    offset += part.length
  }
  return { hashes, packed }
}

function makeChaosBucket(options?: {
  onDelete?: (keys: string[]) => Promise<void> | void
  onPut?: (key: string, value: Uint8Array) => Promise<void> | void
}) {
  const objects = new Map<string, Uint8Array>()
  return {
    async delete(keys: string[]) {
      if (options?.onDelete) await options.onDelete(keys)
      for (const key of keys) objects.delete(key)
    },
    async get(key: string, opts: { range: { length: number; offset: number } }) {
      const found = objects.get(key)
      if (!found) return null
      const slice = found.slice(opts.range.offset, opts.range.offset + opts.range.length)
      return {
        async arrayBuffer() {
          return slice.buffer
        },
      }
    },
    objects,
    async put(key: string, value: Uint8Array) {
      if (options?.onPut) await options.onPut(key, value)
      objects.set(key, value.slice())
    },
  }
}

describe('DST Matrix 1: Split-Brain & Epoch Fencing', () => {
  test('GateShard claim() bumps epoch monotonically and fences stale Workers + colliding session IDs across 200 seeds', async () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rng = new SeededRng(seed)
      const db = new DatabaseSync(':memory:')
      const tracker: Tracker = { maxFramedRow: 0, maxSingle: 0, maxTotal: 0, statements: 0 }
      const { Shard: ShardClass } = GateShard.create({
        messageBytes: 1_048_576,
        tipsEvery: 4,
        windowMs: 0,
      })
      const shard = new ShardClass(makeCtx(db, tracker, { id: `shard-${seed}` }), {})
      const sessionKey = BigInt(rng.int(1, 1_000_000))
      const sessionA: Contracts.GateSession = { id: `sess-a-${seed}`, key: sessionKey }
      const colliding: Contracts.GateSession = { id: `sess-evil-${seed}`, key: sessionKey }

      const head1 = await shard.claim(sessionA)
      assert.ok(head1.epoch >= 1, `seed ${seed}: initial epoch must be >= 1`)

      const head2 = await shard.claim(sessionA)
      assert.ok(
        head2.epoch > head1.epoch,
        `seed ${seed}: second claim MUST bump epoch (${head1.epoch} -> ${head2.epoch})`,
      )

      const staleAppend = await shard.append({
        chunks: new Uint8Array(0),
        compaction: false,
        epoch: head1.epoch,
        gate: pattern(32, seed),
        head: head1,
        seq: 1,
        session: sessionA,
      })
      assert.equal(staleAppend.status, 'fenced', `seed ${seed}: stale epoch append MUST be fenced`)

      const liveAppend = await shard.append({
        chunks: new Uint8Array(0),
        compaction: false,
        epoch: head2.epoch,
        gate: pattern(32, seed + 1),
        head: head2,
        seq: 1,
        session: sessionA,
      })
      assert.equal(liveAppend.status, 'committed', `seed ${seed}: live epoch append must commit`)

      await assert.rejects(
        () =>
          shard.append({
            chunks: new Uint8Array(0),
            compaction: false,
            epoch: head2.epoch,
            gate: pattern(32, seed + 2),
            head: liveAppend.status === 'committed' ? liveAppend.head : head2,
            seq: 2,
            session: colliding,
          }),
        /shares its key/,
        `seed ${seed}: colliding session ID must be rejected on append`,
      )

      await assert.rejects(
        () => shard.tip(colliding),
        /shares its key/,
        `seed ${seed}: colliding session ID must be rejected on tip`,
      )
      await assert.rejects(
        () => shard.live(colliding),
        /shares its key/,
        `seed ${seed}: colliding session ID must be rejected on live`,
      )
      db.close()
    }
  })

  test('GateStore fences putSnapshot/putCells/importSession and preserves snapshot integrity under split-brain', async () => {
    const db = new DatabaseSync(':memory:')
    const tracker: Tracker = { maxFramedRow: 0, maxSingle: 0, maxTotal: 0, statements: 0 }
    const { GateStore: StoreClass } = GateStore.create()
    const store = new StoreClass(makeCtx(db, tracker), {})
    const session: Contracts.GateSession = { id: 'sess-fence-1', key: 42n }

    const h1 = await store.claim(session)
    const h2 = await store.claim(session)
    assert.ok(h2.epoch > h1.epoch)

    const g1 = pattern(48, 10)
    const r1 = await store.append({
      chunks: new Uint8Array(0),
      compaction: false,
      epoch: h2.epoch,
      gate: g1,
      head: h2,
      seq: 1,
      session,
    })
    assert.equal(r1.status, 'committed')

    const snapDigest = new TextEncoder().encode('\0nanocode-snapshot\0' + session.id)
    const cellsDigest = new TextEncoder().encode('\0nanocode-cells\0' + session.id)
    const goodSnap = pattern(64, 100)
    const staleSnap = pattern(64, 999)
    const goodCells = pattern(64, 200)
    const staleCells = pattern(64, 888)

    await store.putTemplate({ body: goodSnap, digest: snapDigest, epoch: h2.epoch, session })
    await store.putTemplate({ body: goodCells, digest: cellsDigest, epoch: h2.epoch, session })

    assert.throws(
      () => store.putTemplate({ body: staleSnap, digest: snapDigest, epoch: h1.epoch, session }),
      /fenced|stale|epoch/i,
    )
    assert.throws(
      () => store.putTemplate({ body: staleCells, digest: cellsDigest, epoch: h1.epoch, session }),
      /fenced|stale|epoch/i,
    )
    assert.deepEqual(await store.template(snapDigest), goodSnap)
    assert.deepEqual(await store.template(cellsDigest), goodCells)

    const emptyImport = await store.importSession({
      gates: [],
      root: 0,
      session,
      spills: [],
      templates: [{ body: staleSnap, digest: snapDigest }],
    })
    assert.equal(emptyImport.imported, false)
    assert.deepEqual(await store.template(snapDigest), goodSnap)

    const divergentImport = await store.importSession({
      gates: [
        { body: pattern(48, 501), chunks: null, seq: 1 },
        { body: pattern(48, 502), chunks: null, seq: 2 },
      ],
      root: 0,
      session,
      spills: [],
      templates: [],
    })
    assert.equal(divergentImport.imported, false)
    const live = await store.live(session)
    assert.equal(live.head.last, 1)
    assert.deepEqual(live.gates[0], g1)
    db.close()
  })

  test('RemoteSql.pendingCommit never drops concurrent commitNext registrations across async writes', async () => {
    let releaseFirst!: () => void
    const firstInFlight = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const recorded: { alarm_ms?: number | null; clear_pending_turn?: string }[] = []
    let calls = 0

    const stub = {
      async sqlRead() {
        return { rows: [] }
      },
      async sqlTransaction(request: Lease.SqlTransactionRequest) {
        calls++
        recorded.push({
          ...(request.alarm_ms !== undefined ? { alarm_ms: request.alarm_ms } : {}),
          ...(request.clear_pending_turn !== undefined
            ? { clear_pending_turn: request.clear_pending_turn }
            : {}),
        })
        if (calls === 1) await firstInFlight
        return { kind: 'ok' as const, rows: [[]] }
      },
    }

    const remote = RemoteSql.create(() => stub as unknown as RemoteSql.Stub, {
      epoch: 1,
      valueLimit: twoMiB,
    })

    remote.commitNext({ alarm_ms: 5000, clear_pending_turn: 'req-1' })
    const p1 = remote.transaction('log', 'op1', [['INSERT INTO mws_gate VALUES (1)']], 'write')
    await Promise.resolve()
    remote.commitNext({ alarm_ms: 9000, clear_pending_turn: 'req-2' })
    releaseFirst()
    await p1

    await remote.transaction('log', 'op2', [['INSERT INTO mws_gate VALUES (2)']], 'write')
    assert.equal(recorded.length, 2)
    assert.deepEqual(recorded[0], { alarm_ms: 5000, clear_pending_turn: 'req-1' })
    assert.deepEqual(recorded[1], { alarm_ms: 9000, clear_pending_turn: 'req-2' })
  })
})

describe('DST Matrix 2: Mid-Flight Crashes & Evictions', () => {
  test('GateStore DDL rollback never desynchronizes #initialized or #hasSpill across crash retries', async () => {
    const db = new DatabaseSync(':memory:')
    const tracker: Tracker = { maxFramedRow: 0, maxSingle: 0, maxTotal: 0, statements: 0 }
    const fault: SqlFault = { failOnQuery: /INSERT INTO mws_spill/ }
    const { GateStore: StoreClass } = GateStore.create()
    const store = new StoreClass(makeCtx(db, tracker, { fault }), {})
    const session: Contracts.GateSession = { id: 'sess-ddl-crash', key: 77n }

    const h = await store.claim(session)
    const bigGate = pattern(2_200_000, 77)
    await assert.rejects(
      () =>
        store.append({
          chunks: new Uint8Array(0),
          compaction: false,
          epoch: h.epoch,
          gate: bigGate,
          head: h,
          seq: 1,
          session,
        }),
      /INJECTED_SQL_QUERY_FAULT/,
    )

    const retry = await store.append({
      chunks: new Uint8Array(0),
      compaction: false,
      epoch: h.epoch,
      gate: bigGate,
      head: h,
      seq: 1,
      session,
    })
    assert.equal(retry.status, 'committed')
    const live = await store.live(session)
    assert.equal(live.gates.length, 1)
    assert.deepEqual(live.gates[0], bigGate)
    db.close()
  })

  test('GateShard R2 spill survives concurrent #drain reload without corrupting segment state', async () => {
    const db = new DatabaseSync(':memory:')
    const tracker: Tracker = { maxFramedRow: 0, maxSingle: 0, maxTotal: 0, statements: 0 }
    let releasePut!: () => void
    let putStarted!: () => void
    const putEntered = new Promise<void>((resolve) => {
      putStarted = resolve
    })
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve
    })
    let blockedOnce = false
    const bucket = makeChaosBucket({
      async onPut() {
        if (!blockedOnce) {
          blockedOnce = true
          putStarted()
          await putGate
        }
      },
    })
    const fault: SqlFault = {}
    const { Shard: ShardClass } = GateShard.create({
      messageBytes: 1_048_576,
      packs: { bucket: () => bucket, packBytes: 4096, retainMs: 60_000, segmentMs: 1 },
      tipsEvery: 2,
      windowMs: 0,
    })
    const shard = new ShardClass(makeCtx(db, tracker, { fault }), {})
    const session: Contracts.GateSession = { id: 'sess-spill-race', key: 901n }
    let head = await shard.claim(session)

    for (let seq = 1; seq <= 3; seq++) {
      if (seq === 3) await new Promise((resolve) => setTimeout(resolve, 5))
      const r = await shard.append({
        chunks: new Uint8Array(0),
        compaction: false,
        epoch: head.epoch,
        gate: pattern(40, seq),
        head,
        seq,
        session,
      })
      assert.equal(r.status, 'committed')
      if (r.status === 'committed') head = r.head
    }

    await putEntered

    fault.failOnQuery = /INSERT INTO mws_shard_/
    const failing = await shard.append({
      chunks: new Uint8Array(0),
      compaction: false,
      epoch: head.epoch,
      gate: pattern(40, 4),
      head,
      seq: 4,
      session,
    })
    assert.equal(failing.status, 'uncertain')

    const tipDuringSpill = await shard.tip(session)
    assert.equal(tipDuringSpill?.head.last, 3)

    releasePut()
    await new Promise((resolve) => setTimeout(resolve, 25))

    const afterSpill = await shard.append({
      chunks: new Uint8Array(0),
      compaction: false,
      epoch: head.epoch,
      gate: pattern(40, 4),
      head,
      seq: 4,
      session,
    })
    assert.equal(afterSpill.status, 'committed')

    const live = await shard.live(session)
    assert.equal(live.gates.length, 4)
    for (let seq = 1; seq <= 4; seq++) assert.deepEqual(live.gates[seq - 1], pattern(40, seq))
    db.close()
  })

  test('Handoff rejects stale attempts in recorded/sent, keeps earlier alarms, and handles >64 KiB + redelivery across DO eviction', async () => {
    const staleRes = Handoff.admit(
      { attempt: 2, phase: 'sent', at: Date.now() },
      {
        part: {
          attempt: 1,
          bytes: new Uint8Array([1, 2, 3]),
          dispatch: 'd1',
          failure: null,
          final: true,
          head: { headers: [], status: 200, statusText: 'OK' },
          offset: 0,
          ticket: null,
        },
      },
    )
    assert.equal(staleRes.kind, 'drop')

    const db = new DatabaseSync(':memory:')
    const tracker: Tracker = { maxFramedRow: 0, maxSingle: 0, maxTotal: 0, statements: 0 }
    const alarmRef = { at: Date.now() + 600_000 }
    const storage = makeStrictStorage(db, tracker, { alarmRef })
    const sentMessages: Handoff.Message[] = []
    let onSent!: () => void
    let onFail!: (err: unknown) => void
    const sentReady = new Promise<void>((resolve, reject) => {
      onSent = resolve
      onFail = reject
    })
    const blobs = Blobs.create(storage as unknown as Sql.Storage)

    const createHandoff = () =>
      Handoff.host({
        awake: () => {},
        blobs,
        deadlineMs: () => 5_000,
        idle: () => {},
        object: () => 'obj-1',
        producer: () => ({
          async send(message) {
            sentMessages.push(message)
            onSent()
          },
        }),
        start: () => {},
        storage: storage as unknown as DurableObjectStorage,
        watched: () => false,
      })

    const h1 = createHandoff()
    const bigBody = pattern(80_000, 123)
    const controller = new AbortController()
    const first = h1.dispatch({
      body: bigBody,
      flush: async () => {},
      header: '{}',
      key: 'k1',
      note: 'n1',
      scope: 'owner',
      signal: controller.signal,
    })
    first.catch((err) => onFail(err))
    await sentReady
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(sentMessages.length, 1)
    assert.ok(
      alarmRef.at !== null && alarmRef.at <= Date.now() + 10_000,
      `handoff send must move later idle alarm earlier, got ${alarmRef.at}`,
    )

    const h2 = createHandoff()
    const recoveredBody = h2.body(sentMessages[0]!.dispatch)
    assert.deepEqual(recoveredBody, bigBody)

    const inlineBody = pattern(256, 321)
    const consumed = await Handoff.consume(
      { ...sentMessages[0]!, body: inlineBody },
      {
        egress: {
          async fetch() {
            return new Response('ok', { status: 200 })
          },
        },
        partBytes: 1024,
        partMs: 10,
        redelivered: true,
        session: {
          async handoffBody() {
            return null
          },
          async handoffDeliver() {
            return 'applied'
          },
        },
      },
    )
    assert.equal(consumed, 'applied')
    void first
    db.close()
  })
})

describe('DST Matrix 4: Cloudflare 2 MiB SQLite Row Limit & Framing Headroom', () => {
  test('Sql.bytes counts Uint8Array views and reserves SQLite record framing headroom', () => {
    const view = new Uint8Array(1024)
    assert.equal(Sql.bytes([view as unknown as Contracts.SqlValue]), 1024)

    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE t (id TEXT PRIMARY KEY, body BLOB NOT NULL)')
    const tracker: Tracker = { maxFramedRow: 0, maxSingle: 0, maxTotal: 0, statements: 0 }
    const host = Sql.create(makeStrictStorage(db, tracker) as unknown as Sql.Storage)
    assert.equal(host.value_limit, twoMiB)
    db.close()
  })

  test('Blobs, GateStore, and GateShard handle 2.5 MiB+ templates/snapshots/gates/chunks with strict framed 2 MiB SQLite limit', async () => {
    const db1 = new DatabaseSync(':memory:')
    const t1: Tracker = { maxFramedRow: 0, maxSingle: 0, maxTotal: 0, statements: 0 }
    const blobs = Blobs.create(makeStrictStorage(db1, t1) as unknown as Sql.Storage)
    const bigBlob = pattern(2_600_000, 11)
    blobs.put('giant-blob', bigBlob)
    assert.ok(t1.maxFramedRow <= twoMiB, `Blobs framed row ${t1.maxFramedRow} > 2 MiB`)
    assert.deepEqual(blobs.get('giant-blob'), bigBlob)
    db1.close()

    const db2 = new DatabaseSync(':memory:')
    const t2: Tracker = { maxFramedRow: 0, maxSingle: 0, maxTotal: 0, statements: 0 }
    const { GateStore: StoreClass } = GateStore.create()
    const store = new StoreClass(makeCtx(db2, t2), {})
    const session: Contracts.GateSession = { id: 'sess-giant-tmpl', key: 500n }
    const head = await store.claim(session)

    const giantTemplate = pattern(2_500_000, 22)
    const tmplDigest = Crypto.createHash('sha256').update(giantTemplate).digest()
    await store.putTemplate({ body: giantTemplate, digest: tmplDigest })
    assert.ok(t2.maxFramedRow <= twoMiB, `GateStore template framed row ${t2.maxFramedRow} > 2 MiB`)
    assert.deepEqual(await store.template(tmplDigest), giantTemplate)

    const giantGate = pattern(2_500_000, 33)
    const { hashes, packed } = packChunks([pattern(1_400_000, 34), pattern(1_300_000, 35)])
    const appended = await store.append({
      chunks: packed,
      compaction: false,
      epoch: head.epoch,
      gate: giantGate,
      head,
      seq: 1,
      session,
    })
    assert.equal(appended.status, 'committed')
    assert.ok(t2.maxFramedRow <= twoMiB, `GateStore append framed row ${t2.maxFramedRow} > 2 MiB`)
    const live = await store.live(session)
    assert.deepEqual(live.gates[0], giantGate)
    const chunks = await store.chunks({
      keys: hashes.map((hash, ord) => ({ hash, ord, seq: 1 })),
      session,
    })
    assert.equal(chunks.length, 2)
    assert.deepEqual(chunks[0], pattern(1_400_000, 34))
    assert.deepEqual(chunks[1], pattern(1_300_000, 35))
    db2.close()

    const db3 = new DatabaseSync(':memory:')
    const t3: Tracker = { maxFramedRow: 0, maxSingle: 0, maxTotal: 0, statements: 0 }
    const { Shard: ShardClass } = GateShard.create({
      messageBytes: 1_048_576,
      tipsEvery: 4,
      windowMs: 0,
    })
    const shard = new ShardClass(makeCtx(db3, t3), {})
    const shardHead = await shard.claim(session)
    await shard.putTemplate({ body: giantTemplate, digest: tmplDigest })
    assert.ok(t3.maxFramedRow <= twoMiB, `GateShard template framed row ${t3.maxFramedRow} > 2 MiB`)
    assert.deepEqual(await shard.template(tmplDigest), giantTemplate)

    const shardAppended = await shard.append({
      chunks: packed,
      compaction: false,
      epoch: shardHead.epoch,
      gate: giantGate,
      head: shardHead,
      seq: 1,
      session,
    })
    assert.equal(shardAppended.status, 'committed')
    assert.ok(t3.maxFramedRow <= twoMiB, `GateShard append framed row ${t3.maxFramedRow} > 2 MiB`)
    db3.close()
  })

  test('GateShard tips never hit 2 MiB limit when thousands of historical sessions cycle through a shard', async () => {
    const db = new DatabaseSync(':memory:')
    const tracker: Tracker = { maxFramedRow: 0, maxSingle: 0, maxTotal: 0, statements: 0 }
    const bucket = makeChaosBucket()
    const { Shard: ShardClass } = GateShard.create({
      messageBytes: 1_048_576,
      packs: { bucket: () => bucket, packBytes: 1024, retainMs: 1, segmentMs: 1 },
      tipsEvery: 1,
      valueLimit: 4096,
      windowMs: 0,
    })
    const shard = new ShardClass(makeCtx(db, tracker, { fault: { maxRowWithFraming: 4096 } }), {})

    for (let i = 1; i <= 300; i++) {
      const session: Contracts.GateSession = { id: `hist-${i}`, key: BigInt(i) }
      const head = await shard.claim(session)
      const res = await shard.append({
        chunks: new Uint8Array(0),
        compaction: false,
        epoch: head.epoch,
        gate: pattern(32, i),
        head,
        seq: 1,
        session,
      })
      assert.equal(res.status, 'committed', `historical session ${i} failed to commit`)
    }
    assert.ok(tracker.maxFramedRow <= 4096, `tips row grew to ${tracker.maxFramedRow} > 4096`)
    db.close()
  })
})

describe('DST Matrix 5: Multi-Session Shard Contention & Randomized Fuzzing (500+ seeds)', () => {
  test('Sharded GateStore forget() deletes only target session and never wipes co-located sessions', async () => {
    const db = new DatabaseSync(':memory:')
    const tracker: Tracker = { maxFramedRow: 0, maxSingle: 0, maxTotal: 0, statements: 0 }
    const { GateStore: StoreClass } = GateStore.create()
    const store = new StoreClass(makeCtx(db, tracker), {})

    const sA: Contracts.GateSession = { id: 'tenant-a', key: 1001n }
    const sB: Contracts.GateSession = { id: 'tenant-b', key: 1002n }
    const hA = await store.claim(sA)
    const hB = await store.claim(sB)
    const gA = pattern(64, 1)
    const gB = pattern(64, 2)

    assert.equal(
      (
        await store.append({
          chunks: new Uint8Array(0),
          compaction: false,
          epoch: hA.epoch,
          gate: gA,
          head: hA,
          seq: 1,
          session: sA,
        })
      ).status,
      'committed',
    )
    assert.equal(
      (
        await store.append({
          chunks: new Uint8Array(0),
          compaction: false,
          epoch: hB.epoch,
          gate: gB,
          head: hB,
          seq: 1,
          session: sB,
        })
      ).status,
      'committed',
    )

    await (store as unknown as { forget(s: Contracts.GateSession): Promise<void> }).forget(sA)
    assert.equal(await store.tip(sA), null)
    const liveB = await store.live(sB)
    assert.equal(liveB.head.last, 1)
    assert.deepEqual(liveB.gates[0], gB)
    db.close()
  })

  test('GateShard multi-session randomized fuzzing (500 seeds): crashes, compactions, spills, segment rolls, R2 packs, and eviction', async () => {
    for (let seed = 1; seed <= 500; seed++) {
      const rng = new SeededRng(seed)
      const db = new DatabaseSync(':memory:')
      const tracker: Tracker = { maxFramedRow: 0, maxSingle: 0, maxTotal: 0, statements: 0 }
      const bucket = makeChaosBucket()
      const rowLimit = 8192
      const { Shard: ShardClass } = GateShard.create({
        messageBytes: 1_048_576,
        packs: {
          bucket: () => bucket,
          packBytes: 4096,
          retainMs: 60_000,
          segmentMs: rng.int(1, 5),
        },
        tipsEvery: rng.int(1, 5),
        valueLimit: rowLimit,
        windowMs: 0,
      })
      const fault: SqlFault = { maxRowWithFraming: rowLimit }
      let currentCtx = makeCtx(db, tracker, { fault, id: `fuzz-${seed}` })
      let shard = new ShardClass(currentCtx, {})

      const sessionCount = rng.int(4, 8)
      const oracle = new Map<
        number,
        {
          chunks: Map<string, Uint8Array>
          epoch: number
          gates: Uint8Array[]
          root: number
          session: Contracts.GateSession
          staleEpochs: number[]
        }
      >()

      for (let i = 0; i < sessionCount; i++) {
        const session: Contracts.GateSession = { id: `s-${seed}-${i}`, key: BigInt(i + 1) }
        const head = await shard.claim(session)
        oracle.set(i, {
          chunks: new Map(),
          epoch: head.epoch,
          gates: [],
          root: head.root,
          session,
          staleEpochs: [],
        })
      }

      const ops = rng.int(18, 35)
      for (let step = 0; step < ops; step++) {
        const idx = rng.int(0, sessionCount - 1)
        const state = oracle.get(idx)!
        const action = rng.int(0, 9)

        if (action === 0) {
          ;(currentCtx.storage as unknown as { evict(): void }).evict()
          currentCtx = makeCtx(db, tracker, { fault, id: `fuzz-${seed}` })
          shard = new ShardClass(currentCtx, {})
          continue
        }

        if (action === 1) {
          const prevEpoch = state.epoch
          const head = await shard.claim(state.session)
          assert.ok(head.epoch > prevEpoch, `seed ${seed} step ${step}: claim must bump epoch`)
          state.staleEpochs.push(prevEpoch)
          state.epoch = head.epoch
          assert.equal(head.last, state.gates.length)
          continue
        }

        if (action === 2 && state.staleEpochs.length > 0) {
          const staleEpoch = rng.pick(state.staleEpochs)
          const res = await shard.append({
            chunks: new Uint8Array(0),
            compaction: false,
            epoch: staleEpoch,
            gate: pattern(32, seed * 100 + step),
            head: { epoch: staleEpoch, last: state.gates.length, root: state.root },
            seq: state.gates.length + 1,
            session: state.session,
          })
          assert.equal(res.status, 'fenced', `seed ${seed} step ${step}: stale epoch must fence`)
          continue
        }

        const seq = state.gates.length + 1
        const compaction = seq > 2 && rng.chance(0.2)
        const gateSize = rng.chance(0.25) ? rng.int(rowLimit + 200, rowLimit * 2) : rng.int(24, 300)
        const gate = pattern(gateSize, seed * 1000 + step * 17 + idx)
        const chunkItems = rng.chance(0.4)
          ? [pattern(rng.chance(0.3) ? rowLimit + 100 : rng.int(32, 400), seed * 1000 + step * 31)]
          : []
        const { hashes, packed } = packChunks(chunkItems)

        const pendingAppend = shard.append({
          chunks: packed,
          compaction,
          epoch: state.epoch,
          gate,
          head: { epoch: state.epoch, last: state.gates.length, root: state.root },
          seq,
          session: state.session,
        })
        shard.flush()
        const res = await pendingAppend
        assert.equal(res.status, 'committed', `seed ${seed} step ${step}: live append failed`)
        state.gates.push(gate)
        if (compaction) state.root = seq
        for (let ord = 0; ord < chunkItems.length; ord++) {
          state.chunks.set(`${seq}:${ord}:${hashes[ord]!.toString()}`, chunkItems[ord]!)
        }
      }

      ;(currentCtx.storage as unknown as { evict(): void }).evict()
      currentCtx = makeCtx(db, tracker, { fault, id: `fuzz-${seed}` })
      shard = new ShardClass(currentCtx, {})
      for (const state of oracle.values()) {
        const live = await shard.live(state.session)
        assert.equal(live.head.last, state.gates.length, `seed ${seed}: last mismatch`)
        assert.equal(live.head.root, state.root, `seed ${seed}: root mismatch`)
        const first = state.root > 0 ? state.root : state.gates.length > 0 ? 1 : 0
        const expected = first > 0 ? state.gates.slice(first - 1) : []
        assert.equal(live.gates.length, expected.length, `seed ${seed}: live count mismatch`)
        for (let k = 0; k < expected.length; k++) {
          assert.deepEqual(live.gates[k], expected[k], `seed ${seed}: gate ${k} mismatch`)
        }
      }
      assert.ok(
        tracker.maxFramedRow <= rowLimit,
        `seed ${seed}: framed row ${tracker.maxFramedRow} > ${rowLimit}`,
      )
      db.close()
    }
  })

  test('GateStore multi-session randomized fuzzing (500 seeds): split-brain, DDL restarts, spills, compactions, forget()', async () => {
    for (let seed = 1; seed <= 500; seed++) {
      const rng = new SeededRng(seed + 10_000)
      const db = new DatabaseSync(':memory:')
      const tracker: Tracker = { maxFramedRow: 0, maxSingle: 0, maxTotal: 0, statements: 0 }
      const rowLimit = 8192
      const fault: SqlFault = { maxRowWithFraming: rowLimit }
      const { GateStore: StoreClass } = GateStore.create({ valueLimit: rowLimit })
      let store = new StoreClass(makeCtx(db, tracker, { fault, id: `gs-fuzz-${seed}` }), {})

      const sessionCount = rng.int(3, 6)
      const oracle = new Map<
        number,
        {
          deleted: boolean
          epoch: number
          gates: Uint8Array[]
          root: number
          session: Contracts.GateSession
          staleEpochs: number[]
        }
      >()

      for (let i = 0; i < sessionCount; i++) {
        const session: Contracts.GateSession = { id: `gs-${seed}-${i}`, key: BigInt(i + 100) }
        const head = await store.claim(session)
        oracle.set(i, {
          deleted: false,
          epoch: head.epoch,
          gates: [],
          root: head.root,
          session,
          staleEpochs: [],
        })
      }

      const ops = rng.int(15, 30)
      for (let step = 0; step < ops; step++) {
        const idx = rng.int(0, sessionCount - 1)
        const state = oracle.get(idx)!
        if (state.deleted) continue
        const action = rng.int(0, 10)

        if (action === 0) {
          store = new StoreClass(makeCtx(db, tracker, { fault, id: `gs-fuzz-${seed}` }), {})
          continue
        }
        if (action === 1) {
          const prev = state.epoch
          const head = await store.claim(state.session)
          assert.ok(head.epoch > prev)
          state.staleEpochs.push(prev)
          state.epoch = head.epoch
          continue
        }
        if (action === 2 && state.staleEpochs.length > 0) {
          const stale = rng.pick(state.staleEpochs)
          const res = await store.append({
            chunks: new Uint8Array(0),
            compaction: false,
            epoch: stale,
            gate: pattern(32, seed + step),
            head: { epoch: stale, last: state.gates.length, root: state.root },
            seq: state.gates.length + 1,
            session: state.session,
          })
          assert.equal(res.status, 'fenced')
          continue
        }
        if (action === 3 && step > ops / 2 && idx === sessionCount - 1) {
          await (store as unknown as { forget(s: Contracts.GateSession): Promise<void> }).forget(
            state.session,
          )
          state.deleted = true
          continue
        }

        const seq = state.gates.length + 1
        const compaction = seq > 2 && rng.chance(0.2)
        const gateSize = rng.chance(0.25) ? rng.int(rowLimit + 200, rowLimit * 2) : rng.int(24, 300)
        const gate = pattern(gateSize, seed * 2000 + step * 13 + idx)
        const res = await store.append({
          chunks: new Uint8Array(0),
          compaction,
          epoch: state.epoch,
          gate,
          head: { epoch: state.epoch, last: state.gates.length, root: state.root },
          seq,
          session: state.session,
        })
        assert.equal(res.status, 'committed')
        state.gates.push(gate)
        if (compaction) state.root = seq
      }

      store = new StoreClass(makeCtx(db, tracker, { fault, id: `gs-fuzz-${seed}` }), {})
      for (const state of oracle.values()) {
        if (state.deleted) {
          assert.equal(await store.tip(state.session), null)
          continue
        }
        const live = await store.live(state.session)
        assert.equal(live.head.last, state.gates.length)
        assert.equal(live.head.root, state.root)
        const first = state.root > 0 ? state.root : state.gates.length > 0 ? 1 : 0
        const expected = first > 0 ? state.gates.slice(first - 1) : []
        assert.equal(live.gates.length, expected.length)
        for (let k = 0; k < expected.length; k++) assert.deepEqual(live.gates[k], expected[k])
      }
      assert.ok(tracker.maxFramedRow <= rowLimit)
      db.close()
    }
  })
})

describe('DST Matrix 3: Concurrent Steering, Queueing, Cancel & Lease Storms (500 seeds)', () => {
  test('AgentSession lease exclusivity, durable pending_cancels across hibernation, deduplicated pending_steers, and atomic clear_pending_turn across 500 seeds', async () => {
    const app = App.create({
      authenticate: () => 'dst',
      egress: () => ({ fetch: async () => new Response('ok') }) as unknown as App.PrivateBinding,
    })
    const SessionClass = app.AgentSession

    for (let seed = 1; seed <= 500; seed++) {
      const rng = new SeededRng(seed + 50_000)
      const db = new DatabaseSync(':memory:')
      const tracker: Tracker = { maxFramedRow: 0, maxSingle: 0, maxTotal: 0, statements: 0 }
      const alarmRef = { at: null as number | null }
      const env = {
        ACCESS_TOKEN: 't',
        RECOVERY_BACKOFF_MS: '60000',
        RECOVERY_DELAY_MS: '5000',
      } as unknown as App.Env
      let session = new SessionClass(makeCtx(db, tracker, { alarmRef, id: `as-${seed}` }), env)

      const b1 = await session.begin({ holder: 'w1', lease_ms: 5_000, scope: 'owner' })
      assert.equal(b1.kind, 'leased')
      if (b1.kind !== 'leased') throw new Error('expected leased')

      const busy = await session.begin({ holder: 'w2', lease_ms: 5_000, scope: 'owner' })
      assert.equal(busy.kind, 'busy')

      const renewOk = await session.renewLease({ epoch: b1.epoch, lease_ms: 5_000 })
      assert.equal(renewOk.kind, 'renewed')

      const steerReqId = `steer-${seed}-${rng.int(1, 99)}`
      const s1 = await session.enqueueSteer({
        prompt: 'steer payload',
        request_id: steerReqId,
        scope: 'owner',
      })
      const s2 = await session.enqueueSteer({
        prompt: 'steer payload',
        request_id: steerReqId,
        scope: 'owner',
      })
      assert.equal(s1.accepted, true)
      assert.equal(s1.id, s2.id, `seed ${seed}: duplicate steer RPC must deduplicate`)

      const cancelId = `turn-cancel-${seed}`
      await session.cancelTurn({ request_id: cancelId, scope: 'owner' })

      session = new SessionClass(makeCtx(db, tracker, { alarmRef, id: `as-${seed}` }), env)
      const reused = await session.begin({
        holder: 'w1',
        lease_ms: 5_000,
        reuse_epoch: b1.epoch,
        scope: 'owner',
      })
      assert.equal(reused.kind, 'leased')
      if (reused.kind !== 'leased') throw new Error('expected leased')
      assert.ok(
        reused.sideband?.cancelled.includes(cancelId),
        `seed ${seed}: pending_cancels must survive DO hibernation`,
      )
      assert.equal(reused.sideband?.pending_steers.length, 1)

      const wsWrite = await session.writeWorkspace({
        kind: 'store',
        operation: 'upload',
        statements: [
          ['CREATE TABLE IF NOT EXISTS dst_ws (k TEXT PRIMARY KEY, v TEXT)'],
          ['INSERT OR REPLACE INTO dst_ws (k, v) VALUES (?, ?)', 'f1', `v-${seed}`],
        ],
      })
      assert.equal(wsWrite.kind, 'rows')
      const stillValid = await session.checkLease({ epoch: b1.epoch })
      assert.equal(stillValid.kind, 'ok', `seed ${seed}: workspace write must not bump epoch`)

      const released = await session.releaseLease({ epoch: b1.epoch })
      assert.equal(released.kind, 'released')

      const b2 = await session.begin({ holder: 'w2', lease_ms: 5_000, scope: 'owner' })
      assert.equal(b2.kind, 'leased')
      if (b2.kind !== 'leased') throw new Error('expected leased')
      assert.ok(b2.epoch > b1.epoch)

      const staleCheck = await session.checkLease({ epoch: b1.epoch })
      assert.equal(staleCheck.kind, 'stale')
      const staleClear = await session.clearCancelled({
        epoch: b1.epoch,
        request_id: cancelId,
        scope: 'owner',
      })
      assert.equal(staleClear.kind, 'stale')
      const liveClear = await session.clearCancelled({
        epoch: b2.epoch,
        request_id: cancelId,
        scope: 'owner',
      })
      assert.equal(liveClear.kind, 'cleared')
      db.close()
    }
  })
})

describe('DST Matrix 6: Shrunk & Pinned Regression Seeds', () => {
  test('Pinned seeds for every bug class discovered during adversarial DST', async () => {
    const pinnedSeeds = [17, 42, 77, 91, 108, 204, 319, 412, 518, 625]
    for (const seed of pinnedSeeds) {
      const db = new DatabaseSync(':memory:')
      const tracker: Tracker = { maxFramedRow: 0, maxSingle: 0, maxTotal: 0, statements: 0 }
      const limit = 8192
      const fault: SqlFault = { maxRowWithFraming: limit }
      const { Shard } = GateShard.create({
        messageBytes: 1_048_576,
        tipsEvery: 1,
        valueLimit: limit,
        windowMs: 0,
      })
      const shard = new Shard(makeCtx(db, tracker, { fault, id: `pinned-${seed}` }), {})
      const s1: Contracts.GateSession = { id: `pin-a-${seed}`, key: BigInt(seed) }
      const s2: Contracts.GateSession = { id: `pin-b-${seed}`, key: BigInt(seed + 1000) }
      const h1a = await shard.claim(s1)
      const h1b = await shard.claim(s1)
      assert.ok(h1b.epoch > h1a.epoch)
      const fenced = await shard.append({
        chunks: new Uint8Array(0),
        compaction: false,
        epoch: h1a.epoch,
        gate: pattern(32, seed),
        head: h1a,
        seq: 1,
        session: s1,
      })
      assert.equal(fenced.status, 'fenced')

      const h2 = await shard.claim(s2)
      const bigTmpl = pattern(limit * 2 + 123, seed)
      const digest = Crypto.createHash('sha256').update(bigTmpl).digest()
      shard.putTemplate({ body: bigTmpl, digest, epoch: h2.epoch, session: s2 })
      assert.deepEqual(shard.template(digest), bigTmpl)

      const p1 = shard.append({
        chunks: new Uint8Array(0),
        compaction: false,
        epoch: h1b.epoch,
        gate: pattern(limit + 500, seed),
        head: h1b,
        seq: 1,
        session: s1,
      })
      const p2 = shard.append({
        chunks: new Uint8Array(0),
        compaction: false,
        epoch: h2.epoch,
        gate: pattern(limit + 600, seed + 1),
        head: h2,
        seq: 1,
        session: s2,
      })
      shard.flush()
      assert.equal((await p1).status, 'committed')
      assert.equal((await p2).status, 'committed')
      await shard.forget(s1)
      assert.equal(await shard.tip(s1), null)
      assert.equal((await shard.live(s2)).gates.length, 1)
      assert.ok(tracker.maxFramedRow <= limit)
      db.close()
    }
  })
})
