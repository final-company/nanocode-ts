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
})
