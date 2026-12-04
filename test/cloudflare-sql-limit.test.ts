import assert from 'node:assert/strict'
import * as Crypto from 'node:crypto'
import * as Module from 'node:module'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { describe, test } from 'node:test'
import type * as Contracts from '../src/Contracts.ts'
import * as Sql from '../src/cloudflare/Sql.ts'
import * as Blobs from '../src/cloudflare/internal/Blobs.ts'

const cloudflareWorkersSource =
  'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } }'

Module.registerHooks({
  load(url, context, nextLoad) {
    if (url === 'cloudflare:workers')
      return { format: 'module', shortCircuit: true, source: cloudflareWorkersSource }
    return nextLoad(url, context)
  },
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { shortCircuit: true, url: 'cloudflare:workers' }
    return nextResolve(specifier, context)
  },
})

const GateShard = await import('../src/cloudflare/GateShard.ts')
const GateStore = await import('../src/cloudflare/internal/GateStore.ts')

const twoMiB = 2_097_152

type Tracker = {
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

function makeStorage(db: DatabaseSync, tracker: Tracker, enforceLimit = twoMiB) {
  let depth = 0
  const sql = {
    get databaseSize() {
      const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count ?? 0)
      const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size ?? 0)
      return pageCount * pageSize
    },
    exec(query: string, ...bindings: unknown[]) {
      const total = Sql.bytes(bindings as Contracts.SqlValue[])
      let single = 0
      for (const value of bindings) single = Math.max(single, bindingSize(value))
      tracker.statements++
      tracker.maxTotal = Math.max(tracker.maxTotal, total)
      tracker.maxSingle = Math.max(tracker.maxSingle, single)
      if (total > enforceLimit || single > enforceLimit)
        throw new Error(
          `SQLITE_TOOBIG: bound ${total} total / ${single} single bytes > ${enforceLimit} in ${query.slice(0, 80)}`,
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
      return {
        raw: () => normalized[Symbol.iterator](),
        rowsRead: normalized.length,
        rowsWritten: 0,
        toArray: () =>
          normalized.map((row) =>
            Object.fromEntries(columns.map((column, index) => [column.name, row[index]])),
          ),
      }
    },
  }
  return {
    async deleteAll() {
      const tables = db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[]
      for (const table of tables) db.exec(`DROP TABLE IF EXISTS "${table.name}"`)
    },
    sql,
    transactionSync<T>(closure: () => T): T {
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

function makeCtx(db: DatabaseSync, tracker: Tracker, id = 'do-1', enforceLimit = twoMiB) {
  return {
    id: { toString: () => id },
    storage: makeStorage(db, tracker, enforceLimit),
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

function makeGate(size: number, seed: number): Uint8Array {
  assert.ok(size >= 8)
  return pattern(size, seed)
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

function makeBucket() {
  const objects = new Map<string, Uint8Array>()
  return {
    async delete(keys: string[]) {
      for (const key of keys) objects.delete(key)
    },
    async get(key: string, options: { range: { length: number; offset: number } }) {
      const found = objects.get(key)
      if (!found) return null
      const slice = found.slice(options.range.offset, options.range.offset + options.range.length)
      return {
        async arrayBuffer() {
          return slice.buffer
        },
      }
    },
    objects,
    async put(key: string, value: Uint8Array) {
      objects.set(key, value.slice())
    },
  }
}

describe('Cloudflare DO SQLite 2 MiB row limit', () => {
  test('Sql.valueLimitBytes defaults to 2 MiB (2_097_152) and enforces it in Sql.create', () => {
    assert.equal(Sql.valueLimitBytes, 2_097_152)

    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE t (id TEXT PRIMARY KEY, body BLOB NOT NULL)')
    const tracker: Tracker = { maxSingle: 0, maxTotal: 0, statements: 0 }
    const host = Sql.create(makeStorage(db, tracker) as unknown as Sql.Storage)
    assert.equal(host.value_limit, 2_097_152)

    const okKey = 'k1'
    const okBody = new Uint8Array(twoMiB - Buffer.byteLength(okKey, 'utf8')).buffer
    host.transaction('state', 'ok', [['INSERT INTO t (id, body) VALUES (?, ?)', okKey, okBody]])
    assert.equal(tracker.maxTotal, twoMiB)
    assert.ok(tracker.maxSingle <= twoMiB)

    const overBody = new Uint8Array(twoMiB - Buffer.byteLength('k2', 'utf8') + 1).buffer
    assert.throws(
      () =>
        host.transaction('state', 'over', [
          ['INSERT INTO t (id, body) VALUES (?, ?)', 'k2', overBody],
        ]),
      (error: unknown) =>
        error instanceof Sql.TooLargeError && error.max === twoMiB && error.bytes === twoMiB + 1,
    )
    db.close()
  })

  test('Blobs put/get splits >2 MiB payloads so every SQLite binding stays <= 2_097_152 bytes', () => {
    const db = new DatabaseSync(':memory:')
    const tracker: Tracker = { maxSingle: 0, maxTotal: 0, statements: 0 }
    const storage = makeStorage(db, tracker) as unknown as Sql.Storage
    const blobs = Blobs.create(storage)

    const payloadA = pattern(2_621_440, 11)
    const payloadB = pattern(4_718_592, 22)
    blobs.put('blob-a-2.5mib', payloadA)
    blobs.put('blob-b-4.5mib', payloadB)

    assert.ok(tracker.maxTotal <= twoMiB, `bound ${tracker.maxTotal} > ${twoMiB}`)
    assert.ok(tracker.maxSingle <= twoMiB, `single binding ${tracker.maxSingle} > ${twoMiB}`)

    const partsA = Number(
      db.prepare('SELECT count(*) AS n FROM blob_parts WHERE key = ?').get('blob-a-2.5mib')?.n,
    )
    const partsB = Number(
      db.prepare('SELECT count(*) AS n FROM blob_parts WHERE key = ?').get('blob-b-4.5mib')?.n,
    )
    assert.equal(partsA, 2)
    assert.equal(partsB, 3)

    assert.deepEqual(blobs.get('blob-a-2.5mib'), payloadA)
    assert.deepEqual(blobs.get('blob-b-4.5mib'), payloadB)

    const reopened = Blobs.create(storage)
    assert.deepEqual(reopened.get('blob-a-2.5mib'), payloadA)
    assert.deepEqual(reopened.get('blob-b-4.5mib'), payloadB)
    db.close()
  })

  test('GateStore spills >2 MiB gate bodies and >2 MiB chunks losslessly across reopen and compaction', async () => {
    const db = new DatabaseSync(':memory:')
    const tracker: Tracker = { maxSingle: 0, maxTotal: 0, statements: 0 }
    const { GateStore: StoreClass } = GateStore.create()
    const session: Contracts.GateSession = { id: 'sess-gate-store', key: 0x0123_4567_89ab_cdefn }

    const store1 = new StoreClass(makeCtx(db, tracker), {})
    let head = store1.claim(session)
    assert.deepEqual(head, { epoch: 1, last: 0, root: 0 })

    const gate1 = makeGate(1_024, 1)
    const chunk1a = pattern(512, 101)
    const packed1 = packChunks([chunk1a])

    const gate2 = makeGate(2_621_440, 2)
    const chunk2a = pattern(1_400_000, 201)
    const chunk2b = pattern(1_300_000, 202)
    const packed2 = packChunks([chunk2a, chunk2b])

    const gate3 = makeGate(2_621_440, 3)
    const chunk3a = pattern(2_048, 301)
    const packed3 = packChunks([chunk3a])

    const gate4 = makeGate(2_048, 4)
    const chunk4a = pattern(2_621_440, 401)
    const packed4 = packChunks([chunk4a])

    const gate5 = makeGate(4_718_592, 5)

    const cases = [
      { chunks: packed1.packed, gate: gate1, seq: 1 },
      { chunks: packed2.packed, gate: gate2, seq: 2 },
      { chunks: packed3.packed, gate: gate3, seq: 3 },
      { chunks: packed4.packed, gate: gate4, seq: 4 },
      { chunks: new Uint8Array(), gate: gate5, seq: 5 },
    ]
    for (const item of cases) {
      const appended = await store1.append({
        chunks: item.chunks,
        compaction: false,
        epoch: head.epoch,
        gate: item.gate,
        head,
        seq: item.seq,
        session,
      })
      assert.equal(appended.status, 'committed')
      head = appended.head
    }

    assert.ok(tracker.maxTotal <= twoMiB, `bound ${tracker.maxTotal} > ${twoMiB}`)
    assert.ok(tracker.maxSingle <= twoMiB, `single binding ${tracker.maxSingle} > ${twoMiB}`)

    const live1 = store1.live(session)
    assert.equal(live1.gates.length, 5)
    assert.deepEqual(live1.gates[0], gate1)
    assert.deepEqual(live1.gates[1], gate2)
    assert.deepEqual(live1.gates[2], gate3)
    assert.deepEqual(live1.gates[3], gate4)
    assert.deepEqual(live1.gates[4], gate5)

    const after2 = store1.liveAfter({ after: 2, session })
    assert.equal(after2.gates.length, 3)
    assert.deepEqual(after2.gates[0], gate3)
    assert.deepEqual(after2.gates[1], gate4)
    assert.deepEqual(after2.gates[2], gate5)

    const readChunks1 = store1.chunks({
      keys: [
        { hash: packed1.hashes[0]!, ord: 0, seq: 1 },
        { hash: packed2.hashes[0]!, ord: 0, seq: 2 },
        { hash: packed2.hashes[1]!, ord: 1, seq: 2 },
        { hash: packed3.hashes[0]!, ord: 0, seq: 3 },
        { hash: packed4.hashes[0]!, ord: 0, seq: 4 },
      ],
      session,
    })
    assert.deepEqual(readChunks1, [chunk1a, chunk2a, chunk2b, chunk3a, chunk4a])

    const store2 = new StoreClass(makeCtx(db, tracker), {})
    const opened = store2.open(session)
    assert.ok(opened.live !== null)
    assert.equal(opened.live.gates.length, 5)
    assert.deepEqual(opened.live.gates[0], gate1)
    assert.deepEqual(opened.live.gates[1], gate2)
    assert.deepEqual(opened.live.gates[2], gate3)
    assert.deepEqual(opened.live.gates[3], gate4)
    assert.deepEqual(opened.live.gates[4], gate5)
    assert.equal(opened.claimed.epoch, 2)

    const readChunks2 = store2.chunks({
      keys: [
        { hash: packed2.hashes[1]!, ord: 1, seq: 2 },
        { hash: packed3.hashes[0]!, ord: 0, seq: 3 },
        { hash: packed4.hashes[0]!, ord: 0, seq: 4 },
      ],
      session,
    })
    assert.deepEqual(readChunks2, [chunk2b, chunk3a, chunk4a])

    const gate6 = makeGate(2_621_440, 6)
    const compacted = await store2.append({
      chunks: new Uint8Array(),
      compaction: true,
      epoch: opened.claimed.epoch,
      gate: gate6,
      head: opened.claimed,
      seq: 6,
      session,
    })
    assert.equal(compacted.status, 'committed')
    assert.equal(compacted.head.root, 6)

    const store3 = new StoreClass(makeCtx(db, tracker), {})
    const liveAfterCompact = store3.live(session)
    assert.equal(liveAfterCompact.gates.length, 1)
    assert.deepEqual(liveAfterCompact.gates[0], gate6)
    assert.ok(tracker.maxTotal <= twoMiB, `bound ${tracker.maxTotal} > ${twoMiB}`)
    assert.ok(tracker.maxSingle <= twoMiB, `single binding ${tracker.maxSingle} > ${twoMiB}`)
    db.close()
  })

  test('GateShard spills >2 MiB gate bodies and >2 MiB chunks across flush, reopen, segment rolling, R2 packing, and compaction', async () => {
    const db = new DatabaseSync(':memory:')
    const tracker: Tracker = { maxSingle: 0, maxTotal: 0, statements: 0 }
    const bucket = makeBucket()
    const { Shard } = GateShard.create({
      messageBytes: 1_048_576,
      packs: {
        bucket: () => bucket,
        packBytes: 1_000_000,
        retainMs: 60_000,
        segmentMs: 20,
      },
      tipsEvery: 4,
      windowMs: 60_000,
    })

    const sessionA: Contracts.GateSession = { id: 'sess-a', key: 0x8000_0000_0000_0001n }
    const sessionB: Contracts.GateSession = { id: 'sess-b', key: 0x0000_0000_0000_0042n }

    const shard1 = new Shard(makeCtx(db, tracker, 'shard-1'), {})
    let headA = await shard1.claim(sessionA)
    let headB = await shard1.claim(sessionB)

    const gateA1 = makeGate(1_024, 11)
    const chunkA1 = pattern(512, 111)
    const packedA1 = packChunks([chunkA1])

    const gateA2 = makeGate(2_621_440, 12)
    const chunkA2a = pattern(1_400_000, 121)
    const chunkA2b = pattern(1_300_000, 122)
    const packedA2 = packChunks([chunkA2a, chunkA2b])

    const gateA3 = makeGate(2_621_440, 13)
    const chunkA3 = pattern(2_048, 131)
    const packedA3 = packChunks([chunkA3])

    const gateA4 = makeGate(2_048, 14)
    const chunkA4 = pattern(2_621_440, 141)
    const packedA4 = packChunks([chunkA4])

    const gateA5 = makeGate(4_718_592, 15)

    const gateB1 = makeGate(2_621_440, 21)
    const chunkB1 = pattern(2_621_440, 211)
    const packedB1 = packChunks([chunkB1])

    const appendA = async (gate: Uint8Array, chunks: Uint8Array, compaction = false) => {
      const pending = shard1.append({
        chunks,
        compaction,
        epoch: headA.epoch,
        gate,
        head: headA,
        seq: headA.last + 1,
        session: sessionA,
      })
      shard1.flush()
      const appended = await pending
      assert.equal(appended.status, 'committed')
      headA = appended.head
    }

    const pA1 = shard1.append({
      chunks: packedA1.packed,
      compaction: false,
      epoch: headA.epoch,
      gate: gateA1,
      head: headA,
      seq: 1,
      session: sessionA,
    })
    const pB1 = shard1.append({
      chunks: packedB1.packed,
      compaction: false,
      epoch: headB.epoch,
      gate: gateB1,
      head: headB,
      seq: 1,
      session: sessionB,
    })
    shard1.flush()
    const [resA1, resB1] = await Promise.all([pA1, pB1])
    assert.equal(resA1.status, 'committed')
    assert.equal(resB1.status, 'committed')
    headA = resA1.head
    headB = resB1.head

    await appendA(gateA2, packedA2.packed)
    await appendA(gateA3, packedA3.packed)
    await appendA(gateA4, packedA4.packed)

    assert.ok(tracker.maxTotal <= twoMiB, `bound ${tracker.maxTotal} > ${twoMiB}`)
    assert.ok(tracker.maxSingle <= twoMiB, `single binding ${tracker.maxSingle} > ${twoMiB}`)

    const liveA1 = await shard1.live(sessionA)
    assert.deepEqual(liveA1.gates, [gateA1, gateA2, gateA3, gateA4])
    const liveB1 = await shard1.live(sessionB)
    assert.deepEqual(liveB1.gates, [gateB1])

    const chunksA1 = await shard1.chunks({
      keys: [
        { hash: packedA1.hashes[0]!, ord: 0, seq: 1 },
        { hash: packedA2.hashes[0]!, ord: 0, seq: 2 },
        { hash: packedA2.hashes[1]!, ord: 1, seq: 2 },
        { hash: packedA3.hashes[0]!, ord: 0, seq: 3 },
        { hash: packedA4.hashes[0]!, ord: 0, seq: 4 },
      ],
      session: sessionA,
    })
    assert.deepEqual(chunksA1, [chunkA1, chunkA2a, chunkA2b, chunkA3, chunkA4])
    assert.deepEqual(
      await shard1.chunks({
        keys: [{ hash: packedB1.hashes[0]!, ord: 0, seq: 1 }],
        session: sessionB,
      }),
      [chunkB1],
    )

    await new Promise((resolve) => setTimeout(resolve, 30))
    await appendA(gateA5, new Uint8Array())
    await shard1.maintained()
    assert.ok(bucket.objects.size > 0, 'segment 1 should have been packed to the bucket')

    const shard2 = new Shard(makeCtx(db, tracker, 'shard-1'), {})
    const liveA2 = await shard2.live(sessionA)
    assert.equal(liveA2.gates.length, 5)
    assert.deepEqual(liveA2.gates[0], gateA1)
    assert.deepEqual(liveA2.gates[1], gateA2)
    assert.deepEqual(liveA2.gates[2], gateA3)
    assert.deepEqual(liveA2.gates[3], gateA4)
    assert.deepEqual(liveA2.gates[4], gateA5)

    const liveB2 = await shard2.live(sessionB)
    assert.deepEqual(liveB2.gates, [gateB1])

    const chunksA2 = await shard2.chunks({
      keys: [
        { hash: packedA2.hashes[0]!, ord: 0, seq: 2 },
        { hash: packedA2.hashes[1]!, ord: 1, seq: 2 },
        { hash: packedA3.hashes[0]!, ord: 0, seq: 3 },
        { hash: packedA4.hashes[0]!, ord: 0, seq: 4 },
      ],
      session: sessionA,
    })
    assert.deepEqual(chunksA2, [chunkA2a, chunkA2b, chunkA3, chunkA4])
    assert.deepEqual(
      await shard2.chunks({
        keys: [{ hash: packedB1.hashes[0]!, ord: 0, seq: 1 }],
        session: sessionB,
      }),
      [chunkB1],
    )

    const gateA6 = makeGate(2_621_440, 16)
    const compactPending = shard2.append({
      chunks: new Uint8Array(),
      compaction: true,
      epoch: headA.epoch,
      gate: gateA6,
      head: headA,
      seq: 6,
      session: sessionA,
    })
    shard2.flush()
    const compactRes = await compactPending
    assert.equal(compactRes.status, 'committed')
    assert.equal(compactRes.head.root, 6)

    const shard3 = new Shard(makeCtx(db, tracker, 'shard-1'), {})
    const liveA3 = await shard3.live(sessionA)
    assert.deepEqual(liveA3.gates, [gateA6])
    assert.ok(tracker.maxTotal <= twoMiB, `bound ${tracker.maxTotal} > ${twoMiB}`)
    assert.ok(tracker.maxSingle <= twoMiB, `single binding ${tracker.maxSingle} > ${twoMiB}`)
    db.close()
  })

  test('GateShard with tipsEvery: 1 handles near-limit gates without exceeding valueLimit', async () => {
    const db = new DatabaseSync(':memory:')
    const tracker: Tracker = { maxSingle: 0, maxTotal: 0, statements: 0 }
    const { Shard } = GateShard.create({
      messageBytes: 1_048_576,
      tipsEvery: 1,
      windowMs: 60_000,
    })
    const session: Contracts.GateSession = { id: 'sess-tips', key: 7n }
    const shard = new Shard(makeCtx(db, tracker, 'shard-tips'), {})
    let head = await shard.claim(session)

    const gate1 = makeGate(128, 1)
    const p1 = shard.append({
      chunks: new Uint8Array(),
      compaction: false,
      epoch: head.epoch,
      gate: gate1,
      head,
      seq: 1,
      session,
    })
    shard.flush()
    const r1 = await p1
    assert.equal(r1.status, 'committed')
    head = r1.head

    const nearLimitGate = makeGate(twoMiB - 215, 2)
    const p2 = shard.append({
      chunks: new Uint8Array(),
      compaction: false,
      epoch: head.epoch,
      gate: nearLimitGate,
      head,
      seq: 2,
      session,
    })
    shard.flush()
    const r2 = await p2
    assert.equal(r2.status, 'committed')

    const live = await shard.live(session)
    assert.deepEqual(live.gates, [gate1, nearLimitGate])
    assert.ok(tracker.maxTotal <= twoMiB, `bound ${tracker.maxTotal} > ${twoMiB}`)
    assert.ok(tracker.maxSingle <= twoMiB, `single binding ${tracker.maxSingle} > ${twoMiB}`)
    db.close()
  })
})
