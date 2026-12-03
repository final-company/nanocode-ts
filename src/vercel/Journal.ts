import * as crypto from 'node:crypto'
import * as zlib from 'node:zlib'
import { type DriveContext, Fatal, Restart, type SessionState } from 'durable-harness'
import type * as Contracts from '../Contracts.ts'
import * as LocalSql from './internal/LocalSql.ts'

export const sqlStep = 'nanocode.sql'

export const heldStep = 'nanocode.sql.held'

export const holdStep = 'nanocode.hold'

export type Transaction = {
  kind: Contracts.SqlKind
  access?: Contracts.SqlAccess | undefined
  operation: string
  statements: Contracts.Statement[]
}

type Batch = (
  | { base91: string }
  | { c: Carried[] }
  | { g: string }
  | { packed: Uint8Array }
  | { transactions: Transaction[] }
) & {
  base?: Base
}

export type Base = { gates: { retained_turns: number } }

type Carried = { bytes: number; digest: string; run: string }

type Packed = { transactions: Transaction[]; sizes: number[] }

const brotliQuality = 3

const compressThreshold = 96

const soleGateSql =
  "INSERT INTO mws_gate (id, body, chunks) VALUES (CAST(?1 AS INTEGER), ?2, nullif(?3, x''))"

const soleSpillSql =
  'INSERT INTO mws_spill (gate, piece, body) VALUES (CAST(?1 AS INTEGER), CAST(?2 AS INTEGER), ?3)'

const putTemplateSql =
  'INSERT INTO mws_template (digest, body) VALUES (?1, ?2) ON CONFLICT (digest) DO NOTHING'

const putRecordSql =
  'INSERT INTO mws_template (digest, body) VALUES (?1, ?2) ON CONFLICT (digest) DO UPDATE SET body = excluded.body'

const moveRootSoleSql =
  'UPDATE mws_root SET root = CAST(?2 AS INTEGER) WHERE session = CAST(?1 AS INTEGER)'

const baseGateRowSql =
  'INSERT INTO "mws_gate" ("rowid", "id", "body", "chunks") VALUES (?, ?, ?, ?)'

const baseSpillRowSql = 'INSERT INTO "mws_spill" ("gate", "piece", "body") VALUES (?, ?, ?)'

const baseTemplateRowSql = 'INSERT INTO "mws_template" ("digest", "body") VALUES (?, ?)'

const unsignedInt = /^\d+$/

const maxU64 = 0xffffffffffffffffn

const base91 = Array.from({ length: 94 }, (_, n) => String.fromCharCode(33 + n))
  .filter((char) => char !== '"' && char !== '<' && char !== '\\')
  .join('')

const base91Values = new Int16Array(128).fill(-1)
for (let n = 0; n < base91.length; n++) base91Values[base91.charCodeAt(n)] = n

type Committed = { writer: string } | string

const carriedBodies = new WeakMap<object, Uint8Array[]>()

type Entry = {
  transaction?: Transaction
  settle?: true
  coalesced?: true
  bytes: number
  resolve(): void
  reject(error: unknown): void
}

const batchBytes = 24 * 1024 * 1024

export type Opened = {
  replayed: { batches: number; transactions: number }
  replica: Replica
}

export type Replica = {
  batches: number
  digests: string[]
  retained?: Retained | undefined
  runId: string
  sql: LocalSql.LocalSql
}

export type Retained = {
  readonly bytes: number
  dispose(): void
}

export type Replicas = {
  keep(replica: Replica): void
  take(runId: string): Replica | undefined
}

export type Stats = {
  replayed_batches: number
  replayed_transactions: number
  batches: number
  transactions: number
  reads: number
  batch_wait_ms: number
}

export type Hold = {
  arm(): Promise<void>
  begin(): Promise<void>
  end(): Promise<void>
}

export type Journal = Contracts.SqlHost & {
  readonly batches: number
  close(options?: { retain?: Retained | undefined }): void
  cover(): Promise<void>
  durable(): Promise<void>
  hold(): Hold
  readonly idle: boolean
  place(ids: readonly string[]): void
  rebase(options: { base: Base; drop: readonly string[] }): Promise<void>
  resetStats(): void
  readonly retained: Retained | undefined
  seed(
    transactions: Transaction[],
    options?: {
      base?: Base | undefined
      carry?: { from: SessionState; pruned: Contracts.Statement[] } | undefined
    },
  ): Promise<void>
  settle(): Promise<void>
  readonly stats: Stats
  takeReplica(): Replica | undefined
}

export class BaseMismatchError extends Error {
  override name = 'Journal.BaseMismatchError'
}

export class NotLoadedError extends Error {
  override name = 'Journal.NotLoadedError'
}

export function batchKey(n: number): string {
  return `sql:${n}`
}

const attemptKey = (key: string, n: number) => (n === 0 ? key : `${key}:${n}`)

export function attempt(state: SessionState, options: attempt.Options): string {
  let n = 0
  while (state.effects.has(attemptKey(options.key, n + 1))) n++
  return attemptKey(options.key, n)
}

export declare namespace attempt {
  type Options = { key: string }
}

export function writable(state: SessionState, options: writable.Options): string {
  const at = attempt(state, options)
  const record = state.effects.get(at)
  if (record?.status !== 'running' || (record.startedEpoch ?? 0) >= state.epoch) return at

  let n = 0
  while (state.effects.has(attemptKey(options.key, n))) n++
  return attemptKey(options.key, n)
}

export declare namespace writable {
  type Options = { key: string }
}

function weight(transaction: Transaction | undefined): number {
  let bytes = 0
  for (const statement of transaction?.statements ?? [])
    for (const value of statement)
      bytes +=
        value instanceof ArrayBuffer
          ? value.byteLength
          : ArrayBuffer.isView(value)
            ? value.byteLength
            : typeof value === 'string'
              ? value.length
              : 8
  return bytes
}

function pack(transactions: Transaction[]): Uint8Array {
  const blobs: Uint8Array[] = []
  const encoded = transactions.map((transaction) => ({
    ...transaction,
    statements: transaction.statements.map((statement) =>
      statement.map((value) => {
        if (value instanceof ArrayBuffer) return { $b: blobs.push(new Uint8Array(value)) - 1 }
        if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0)))
          return { $n: String(value) }
        return value
      }),
    ),
  }))
  const header = Buffer.from(
    JSON.stringify({ transactions: encoded, sizes: blobs.map((blob) => blob.length) }),
  )
  const length = Buffer.alloc(4)
  length.writeUInt32LE(header.length)
  const raw = Buffer.concat([length, header, ...blobs])
  return new Uint8Array(
    zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: brotliQuality,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    }),
  )
}

function unpack(packed: Uint8Array): Transaction[] {
  const raw = zlib.brotliDecompressSync(packed)
  const length = raw.readUInt32LE(0)
  const header = JSON.parse(raw.subarray(4, 4 + length).toString('utf8')) as Packed
  const blobs: ArrayBuffer[] = []
  let offset = 4 + length
  for (const size of header.sizes) {
    blobs.push(
      raw.buffer.slice(raw.byteOffset + offset, raw.byteOffset + offset + size) as ArrayBuffer,
    )
    offset += size
  }
  return header.transactions.map((transaction) => ({
    ...transaction,
    statements: transaction.statements.map(
      (statement) =>
        statement.map((value) => {
          if (value && typeof value === 'object' && '$b' in value)
            return blobs[(value as { $b: number }).$b]!
          if (value && typeof value === 'object' && '$n' in value)
            return Number((value as { $n: string }).$n)
          return value
        }) as Contracts.Statement,
    ),
  }))
}

function isU64Text(value: unknown): value is string {
  return typeof value === 'string' && unsignedInt.test(value) && BigInt(value) <= maxU64
}

function isSafeNonNeg(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function putVarU64(out: number[], value: bigint): void {
  let rest = value
  while (rest > 0x7fn) {
    out.push(Number(rest & 0x7fn) | 0x80)
    rest >>= 7n
  }
  out.push(Number(rest))
}

function putVarInt(out: number[], value: number): void {
  let rest = value
  while (rest > 0x7f) {
    out.push((rest & 0x7f) | 0x80)
    rest = Math.floor(rest / 128)
  }
  out.push(rest)
}

function takeVarU64(data: Uint8Array, cursor: { at: number }): bigint {
  let value = 0n
  let shift = 0n
  for (;;) {
    const byte = data[cursor.at++]
    if (byte === undefined) throw new Fatal('nanocode: truncated varint in compact SQL batch')
    value |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return value
    shift += 7n
    if (shift > 63n) throw new Fatal('nanocode: varint overflow in compact SQL batch')
  }
}

function takeVarInt(data: Uint8Array, cursor: { at: number }): number {
  const value = takeVarU64(data, cursor)
  if (value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Fatal('nanocode: integer overflow in compact SQL batch')
  return Number(value)
}

function takeBytes(data: Uint8Array, cursor: { at: number }): ArrayBuffer {
  const length = takeVarInt(data, cursor)
  if (cursor.at + length > data.length)
    throw new Fatal('nanocode: truncated blob in compact SQL batch')
  const out = data.buffer.slice(
    data.byteOffset + cursor.at,
    data.byteOffset + cursor.at + length,
  ) as ArrayBuffer
  cursor.at += length
  return out
}

function takeUtf8(data: Uint8Array, cursor: { at: number }): string {
  const length = takeVarInt(data, cursor)
  if (cursor.at + length > data.length)
    throw new Fatal('nanocode: truncated string in compact SQL batch')
  const text = Buffer.from(data.buffer, data.byteOffset + cursor.at, length).toString('utf8')
  cursor.at += length
  return text
}

function encodeGenericValue(value: Contracts.SqlValue, blobs: Uint8Array[]): unknown {
  if (value instanceof ArrayBuffer) return { $b: blobs.push(new Uint8Array(value)) - 1 }
  if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0)))
    return { $n: String(value) }
  return value
}

function decodeGenericValue(value: unknown, blobs: ArrayBuffer[]): Contracts.SqlValue {
  if (value && typeof value === 'object' && '$b' in value)
    return blobs[(value as { $b: number }).$b]!
  if (value && typeof value === 'object' && '$n' in value)
    return Number((value as { $n: string }).$n)
  return value as Contracts.SqlValue
}

function writeGenericFrame(parts: Uint8Array[], payload: unknown, blobs: Uint8Array[]): number {
  const json = Buffer.from(JSON.stringify(payload))
  const meta: number[] = []
  putVarInt(meta, json.length)
  putVarInt(meta, blobs.length)
  for (const blob of blobs) putVarInt(meta, blob.length)
  parts.push(Uint8Array.from(meta), json, ...blobs)
  return json.length
}

function readGenericFrame<T>(
  data: Uint8Array,
  cursor: { at: number },
): { blobs: ArrayBuffer[]; value: T } {
  const jsonLength = takeVarInt(data, cursor)
  const blobCount = takeVarInt(data, cursor)
  const sizes: number[] = []
  for (let n = 0; n < blobCount; n++) sizes.push(takeVarInt(data, cursor))
  if (cursor.at + jsonLength > data.length)
    throw new Fatal('nanocode: truncated JSON in compact SQL batch')
  const value = JSON.parse(
    Buffer.from(data.buffer, data.byteOffset + cursor.at, jsonLength).toString('utf8'),
  ) as T
  cursor.at += jsonLength
  const blobs: ArrayBuffer[] = []
  for (const size of sizes) {
    if (cursor.at + size > data.length)
      throw new Fatal('nanocode: truncated blob in compact SQL batch')
    blobs.push(
      data.buffer.slice(
        data.byteOffset + cursor.at,
        data.byteOffset + cursor.at + size,
      ) as ArrayBuffer,
    )
    cursor.at += size
  }
  return { blobs, value }
}

function pushBuf(parts: Uint8Array[], buf: ArrayBuffer): void {
  const header: number[] = []
  putVarInt(header, buf.byteLength)
  parts.push(Uint8Array.from(header), new Uint8Array(buf))
}

function pushUtf8(parts: Uint8Array[], text: string): void {
  const bytes = Buffer.from(text, 'utf8')
  const header: number[] = []
  putVarInt(header, bytes.length)
  parts.push(Uint8Array.from(header), bytes)
}

function matchGateSubOp(statement: Contracts.Statement): number {
  const [sql, a, b, c] = statement
  if (
    sql === soleGateSql &&
    statement.length === 4 &&
    isU64Text(a) &&
    b instanceof ArrayBuffer &&
    c instanceof ArrayBuffer
  )
    return 1
  if (
    sql === soleSpillSql &&
    statement.length === 4 &&
    isU64Text(a) &&
    isU64Text(b) &&
    c instanceof ArrayBuffer
  )
    return 2
  if (sql === moveRootSoleSql && statement.length === 3 && typeof a === 'string' && isU64Text(b))
    return 3
  return 0
}

function encodeGateSubOp(parts: Uint8Array[], kind: number, statement: Contracts.Statement): void {
  const header: number[] = [kind]
  if (kind === 1) {
    putVarU64(header, BigInt(statement[1] as string))
    parts.push(Uint8Array.from(header))
    pushBuf(parts, statement[2] as ArrayBuffer)
    pushBuf(parts, statement[3] as ArrayBuffer)
    return
  }
  if (kind === 2) {
    putVarU64(header, BigInt(statement[1] as string))
    putVarU64(header, BigInt(statement[2] as string))
    parts.push(Uint8Array.from(header))
    pushBuf(parts, statement[3] as ArrayBuffer)
    return
  }
  parts.push(Uint8Array.from(header))
  pushUtf8(parts, statement[1] as string)
  const root: number[] = []
  putVarU64(root, BigInt(statement[2] as string))
  parts.push(Uint8Array.from(root))
}

function decodeGateSubOp(data: Uint8Array, cursor: { at: number }): Contracts.Statement {
  const kind = data[cursor.at++]
  if (kind === 1) {
    const id = takeVarU64(data, cursor).toString()
    const body = takeBytes(data, cursor)
    const chunks = takeBytes(data, cursor)
    return [soleGateSql, id, body, chunks]
  }
  if (kind === 2) {
    const gate = takeVarU64(data, cursor).toString()
    const piece = takeVarU64(data, cursor).toString()
    const body = takeBytes(data, cursor)
    return [soleSpillSql, gate, piece, body]
  }
  if (kind === 3) {
    const session = takeUtf8(data, cursor)
    const root = takeVarU64(data, cursor).toString()
    return [moveRootSoleSql, session, root]
  }
  throw new Fatal(`nanocode: unknown gate op ${String(kind)} in compact SQL batch`)
}

function packCompact(transactions: Transaction[]): Uint8Array {
  const parts: Uint8Array[] = []
  const countHeader: number[] = []
  putVarInt(countHeader, transactions.length)
  parts.push(Uint8Array.from(countHeader))
  let compressible = 0

  for (const transaction of transactions) {
    const access = transaction.access ?? 'write'
    const first = transaction.statements[0]
    if (
      access === 'write' &&
      transaction.kind === 'log' &&
      transaction.operation === 'mws_gate' &&
      transaction.statements.length === 1 &&
      first &&
      matchGateSubOp(first) === 1
    ) {
      const header: number[] = [1]
      putVarU64(header, BigInt(first[1] as string))
      parts.push(Uint8Array.from(header))
      pushBuf(parts, first[2] as ArrayBuffer)
      pushBuf(parts, first[3] as ArrayBuffer)
      continue
    }
    if (
      access === 'write' &&
      transaction.kind === 'log' &&
      (transaction.operation === 'mws_put_template' ||
        transaction.operation === 'mws_put_record') &&
      transaction.statements.length === 1 &&
      first &&
      first.length === 3 &&
      first[0] === (transaction.operation === 'mws_put_template' ? putTemplateSql : putRecordSql) &&
      first[1] instanceof ArrayBuffer &&
      first[2] instanceof ArrayBuffer
    ) {
      parts.push(Uint8Array.from([transaction.operation === 'mws_put_template' ? 2 : 3]))
      pushBuf(parts, first[1])
      pushBuf(parts, first[2])
      continue
    }
    if (
      access === 'write' &&
      transaction.kind === 'log' &&
      transaction.operation === 'mws_gate' &&
      transaction.statements.length > 0 &&
      transaction.statements.every((statement) => matchGateSubOp(statement) !== 0)
    ) {
      const header: number[] = [4]
      putVarInt(header, transaction.statements.length)
      parts.push(Uint8Array.from(header))
      for (const statement of transaction.statements)
        encodeGateSubOp(parts, matchGateSubOp(statement), statement)
      continue
    }
    if (access === 'write' && transaction.kind === 'log' && transaction.operation === 'base.rows') {
      const header: number[] = [5]
      putVarInt(header, transaction.statements.length)
      parts.push(Uint8Array.from(header))
      for (const statement of transaction.statements) {
        const [sql, a, b, c, d] = statement
        if (
          sql === baseGateRowSql &&
          statement.length === 5 &&
          isSafeNonNeg(a) &&
          isSafeNonNeg(b) &&
          c instanceof ArrayBuffer &&
          (d === null || d instanceof ArrayBuffer)
        ) {
          const rowHeader: number[] = [1]
          putVarU64(rowHeader, BigInt(a))
          putVarU64(rowHeader, BigInt(b))
          parts.push(Uint8Array.from(rowHeader))
          pushBuf(parts, c)
          if (d === null) parts.push(Uint8Array.from([0]))
          else {
            parts.push(Uint8Array.from([1]))
            pushBuf(parts, d)
          }
          continue
        }
        if (
          sql === baseSpillRowSql &&
          statement.length === 4 &&
          isSafeNonNeg(a) &&
          isSafeNonNeg(b) &&
          c instanceof ArrayBuffer
        ) {
          const rowHeader: number[] = [2]
          putVarU64(rowHeader, BigInt(a))
          putVarU64(rowHeader, BigInt(b))
          parts.push(Uint8Array.from(rowHeader))
          pushBuf(parts, c)
          continue
        }
        if (
          sql === baseTemplateRowSql &&
          statement.length === 3 &&
          a instanceof ArrayBuffer &&
          b instanceof ArrayBuffer
        ) {
          parts.push(Uint8Array.from([3]))
          pushBuf(parts, a)
          pushBuf(parts, b)
          continue
        }
        parts.push(Uint8Array.from([0]))
        const blobs: Uint8Array[] = []
        const encoded = statement.map((value) => encodeGenericValue(value, blobs))
        compressible += writeGenericFrame(parts, encoded, blobs)
      }
      continue
    }
    parts.push(Uint8Array.from([0]))
    const blobs: Uint8Array[] = []
    const encoded = {
      ...transaction,
      statements: transaction.statements.map((statement) =>
        statement.map((value) => encodeGenericValue(value, blobs)),
      ),
    }
    compressible += writeGenericFrame(parts, encoded, blobs)
  }

  const raw = Buffer.concat(parts)
  if (
    compressible >= compressThreshold &&
    (raw.length <= 65_536 || compressible * 4 >= raw.length)
  ) {
    const compressed = zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: brotliQuality,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    })
    if (compressed.length + 4 < raw.length) {
      const framed = new Uint8Array(1 + compressed.length)
      framed[0] = 1
      framed.set(compressed, 1)
      return framed
    }
  }
  const framed = new Uint8Array(1 + raw.length)
  framed[0] = 0
  framed.set(raw, 1)
  return framed
}

function unpackCompact(framed: Uint8Array): Transaction[] {
  const flags = framed[0]
  if (flags !== 0 && flags !== 1)
    throw new Fatal(`nanocode: unsupported compact SQL batch flags ${String(flags)}`)
  const body = framed.subarray(1)
  const data = flags === 1 ? new Uint8Array(zlib.brotliDecompressSync(body)) : body
  const cursor = { at: 0 }
  const count = takeVarInt(data, cursor)
  const transactions: Transaction[] = []

  for (let n = 0; n < count; n++) {
    const tag = data[cursor.at++]
    if (tag === 1) {
      const id = takeVarU64(data, cursor).toString()
      const gateBody = takeBytes(data, cursor)
      const chunks = takeBytes(data, cursor)
      transactions.push({
        kind: 'log',
        operation: 'mws_gate',
        statements: [[soleGateSql, id, gateBody, chunks]],
      })
      continue
    }
    if (tag === 2 || tag === 3) {
      const digestBytes = takeBytes(data, cursor)
      const templateBody = takeBytes(data, cursor)
      transactions.push({
        kind: 'log',
        operation: tag === 2 ? 'mws_put_template' : 'mws_put_record',
        statements: [[tag === 2 ? putTemplateSql : putRecordSql, digestBytes, templateBody]],
      })
      continue
    }
    if (tag === 4) {
      const stmtCount = takeVarInt(data, cursor)
      const statements: Contracts.Statement[] = []
      for (let i = 0; i < stmtCount; i++) statements.push(decodeGateSubOp(data, cursor))
      transactions.push({ kind: 'log', operation: 'mws_gate', statements })
      continue
    }
    if (tag === 5) {
      const stmtCount = takeVarInt(data, cursor)
      const statements: Contracts.Statement[] = []
      for (let i = 0; i < stmtCount; i++) {
        const sub = data[cursor.at++]
        if (sub === 1) {
          const rowid = takeVarInt(data, cursor)
          const id = takeVarInt(data, cursor)
          const gateBody = takeBytes(data, cursor)
          const hasChunks = data[cursor.at++]
          const chunks = hasChunks === 1 ? takeBytes(data, cursor) : null
          statements.push([baseGateRowSql, rowid, id, gateBody, chunks])
          continue
        }
        if (sub === 2) {
          const gate = takeVarInt(data, cursor)
          const piece = takeVarInt(data, cursor)
          const spillBody = takeBytes(data, cursor)
          statements.push([baseSpillRowSql, gate, piece, spillBody])
          continue
        }
        if (sub === 3) {
          const digestBytes = takeBytes(data, cursor)
          const templateBody = takeBytes(data, cursor)
          statements.push([baseTemplateRowSql, digestBytes, templateBody])
          continue
        }
        if (sub === 0) {
          const frame = readGenericFrame<unknown[]>(data, cursor)
          statements.push(
            frame.value.map((value) =>
              decodeGenericValue(value, frame.blobs),
            ) as Contracts.Statement,
          )
          continue
        }
        throw new Fatal(`nanocode: unknown base row op ${String(sub)} in compact SQL batch`)
      }
      transactions.push({ kind: 'log', operation: 'base.rows', statements })
      continue
    }
    if (tag === 0) {
      const frame = readGenericFrame<Transaction>(data, cursor)
      transactions.push({
        ...frame.value,
        statements: frame.value.statements.map(
          (statement) =>
            statement.map((value) => decodeGenericValue(value, frame.blobs)) as Contracts.Statement,
        ),
      })
      continue
    }
    throw new Fatal(`nanocode: unknown transaction tag ${String(tag)} in compact SQL batch`)
  }
  return transactions
}

function encode91(data: Uint8Array): string {
  const out = Buffer.allocUnsafe(Math.ceil((data.length * 16) / 13) + 2)
  let bits = 0
  let count = 0
  let length = 0
  for (const byte of data) {
    bits |= byte << count
    count += 8
    if (count <= 13) continue
    let value = bits & 8191
    if (value > 88) {
      bits >>= 13
      count -= 13
    } else {
      value = bits & 16383
      bits >>= 14
      count -= 14
    }
    out[length++] = base91.charCodeAt(value % 91)
    out[length++] = base91.charCodeAt((value / 91) | 0)
  }
  if (count) {
    out[length++] = base91.charCodeAt(bits % 91)
    if (count > 7 || bits > 90) out[length++] = base91.charCodeAt((bits / 91) | 0)
  }
  return out.toString('latin1', 0, length)
}

function decode91(text: string): Uint8Array {
  const out = new Uint8Array(Math.ceil((text.length * 14) / 16))
  let bits = 0
  let count = 0
  let length = 0
  let value = -1
  for (let n = 0; n < text.length; n++) {
    const code = text.charCodeAt(n)
    const digit = code < 128 ? base91Values[code]! : -1
    if (digit < 0) throw new Fatal(`nanocode: a SQL batch holds a character outside base91 at ${n}`)
    if (value < 0) {
      value = digit
      continue
    }
    value += digit * 91
    bits |= value << count
    count += (value & 8191) > 88 ? 13 : 14
    do {
      out[length++] = bits & 255
      bits >>= 8
      count -= 8
    } while (count > 7)
    value = -1
  }
  if (value >= 0) out[length++] = (bits | (value << count)) & 255
  return out.subarray(0, length)
}

function decodeBatch(input: Batch): Transaction[] {
  if ('c' in input) {
    const bodies = carriedBodies.get(input)
    if (!bodies)
      throw new NotLoadedError(
        'nanocode: this run carries SQL batches of earlier runs: call Journal.load(world, state) before reading it',
      )
    return bodies.flatMap(unpackCompact)
  }
  if ('g' in input) return unpackCompact(decode91(input.g))
  if ('base91' in input) return unpack(decode91(input.base91))
  if ('packed' in input) return unpack(input.packed)
  return input.transactions
}

function batchDigest(input: Batch): string {
  if ('c' in input)
    return crypto.createHash('sha256').update('c:').update(JSON.stringify(input.c)).digest('hex')
  if ('g' in input) return crypto.createHash('sha256').update('g:').update(input.g).digest('hex')
  if ('base91' in input)
    return crypto.createHash('sha256').update('b:').update(input.base91).digest('hex')
  if ('packed' in input)
    return crypto.createHash('sha256').update('p:').update(input.packed).digest('hex')
  return crypto.createHash('sha256').update('t:').update(pack(input.transactions)).digest('hex')
}

function release(replica: Replica): void {
  replica.sql.close()
  replica.retained?.dispose()
  replica.retained = undefined
}

function batchAt(state: SessionState, n: number): Batch | undefined {
  const record = state.effects.get(attempt(state, { key: batchKey(n) }))
  return record?.status === 'completed' || record?.name === heldStep
    ? (record.input as Batch)
    : undefined
}

function inputs(state: SessionState): Batch[] {
  const batches: Batch[] = []
  for (let input = batchAt(state, 0); input; input = batchAt(state, batches.length))
    batches.push(input)
  return batches
}

export function count(state: SessionState): number {
  let total = 0
  while (batchAt(state, total)) total++
  return total
}

export function base(state: SessionState): Base | undefined {
  for (let n = count(state) - 1; n >= 0; n--) {
    const found = batchAt(state, n)?.base
    if (found) return found
  }
  return undefined
}

function newest(batches: Batch[]): { at: number; base?: Base | undefined } {
  for (let n = batches.length - 1; n >= 0; n--) {
    const found = batches[n]!.base
    if (found) return { at: n, base: found }
  }
  return { at: 0 }
}

export function committed(state: SessionState): Transaction[][] {
  return inputs(state).map(decodeBatch)
}

function carryStream(runId: string): string {
  return `${runId}_sqlcarry`
}

function carryDigest(body: Uint8Array): string {
  return crypto.createHash('sha256').update(body).digest('base64url')
}

function carry(
  state: SessionState,
  pruned: Contracts.Statement[],
): { carried: Carried[]; transactions: Transaction[] } {
  const batches = inputs(state)
  const at = newest(batches).at
  const head = batches[at]
  const chained = head !== undefined && 'c' in head
  const carried = chained ? head.c : []
  const delta = batches.slice(chained ? at + 1 : at).flatMap(decodeBatch)
  if (pruned.length === 0) return { carried, transactions: delta }
  return {
    carried,
    transactions: [...delta, { kind: 'log', operation: 'base.prune', statements: pruned }],
  }
}

async function fetchCarried(world: DriveContext['world'], entry: Carried): Promise<Uint8Array> {
  const name = carryStream(entry.run)
  for (let cursor: string | undefined; ; ) {
    const page = await world.streams.getChunks(entry.run, name, cursor ? { cursor } : {})
    for (const chunk of page.data)
      if (chunk.data.byteLength === entry.bytes && carryDigest(chunk.data) === entry.digest)
        return chunk.data
    if (!page.hasMore || !page.cursor) break
    cursor = page.cursor
  }
  throw new Fatal(`nanocode: the SQL batches ${entry.run} carried are missing from its stream`)
}

export async function load(world: DriveContext['world'], state: SessionState): Promise<void> {
  await Promise.all(
    inputs(state).map(async (input) => {
      if (!('c' in input) || carriedBodies.has(input)) return
      const bodies = await Promise.all(input.c.map((entry) => fetchCarried(world, entry)))
      carriedBodies.set(input, bodies)
    }),
  )
}

export function open(state: SessionState, replicas?: Replicas): Opened {
  const batches = inputs(state)
  const start = newest(batches).at
  const kept = replicas?.take(state.runId)
  const reused = (() => {
    if (!kept) return undefined
    if (start > 0 && kept.batches <= start) {
      release(kept)
      return undefined
    }
    if (kept.batches > batches.length) {
      replicas?.keep(kept)
      return undefined
    }
    const last = kept.batches - 1
    if (last < 0 || batchDigest(batches[last]!) === kept.digests[last]) return kept
    release(kept)
    return undefined
  })()
  if (reused?.retained && reused.batches < batches.length) {
    reused.retained.dispose()
    reused.retained = undefined
  }
  const replica = reused ?? {
    batches: start,
    digests: Array.from({ length: start }, () => ''),
    runId: state.runId,
    sql: LocalSql.create([]),
  }
  const from = replica.batches
  let transactions = 0

  try {
    const pending: { n: number; transactions: Transaction[] }[] = []
    for (let n = from; n < batches.length; n++) {
      const input = batches[n]!
      const replayed = decodeBatch(input)
      pending.push({ n, transactions: replayed })
      transactions += replayed.length
      if (replica.digests.length === n) replica.digests.push(batchDigest(input))
    }
    if (pending.length > 0) {
      replica.sql.replayBatches(pending)
      replica.batches = batches.length
    }
  } catch (error) {
    release(replica)
    throw error
  }

  return { replayed: { batches: batches.length - from, transactions }, replica }
}

export function read(state: SessionState, replicas?: Replicas): read.ReturnType {
  const { replica } = open(state, replicas)
  const version = replica.sql.version()

  return {
    close() {
      if (replicas && replica.sql.version() === version) replicas.keep(replica)
      else release(replica)
    },
    retained: replica.retained,
    sql: replica.sql,
  }
}

export declare namespace read {
  type ReturnType = {
    close(): void
    retained: Replica['retained']
    sql: LocalSql.LocalSql
  }
}

export function replicas(options: replicas.Options): Replicas {
  const kept = new Map<string, { bytes: number; replica: Replica }>()
  let total = 0

  const take = (runId: string) => {
    const found = kept.get(runId)
    if (!found) return undefined
    kept.delete(runId)
    total -= found.bytes
    return found.replica
  }

  const drop = (runId: string) => {
    const found = take(runId)
    if (found) release(found)
  }

  return {
    keep(replica) {
      const bytes = replica.sql.bytes() + (replica.retained?.bytes ?? 0)
      const longer = kept.get(replica.runId)
      if (
        replica.digests.length !== replica.batches ||
        bytes > options.bytes ||
        (longer && longer.replica.batches >= replica.batches)
      ) {
        release(replica)
        return
      }

      drop(replica.runId)
      kept.set(replica.runId, { bytes, replica })
      total += bytes
      for (const runId of kept.keys()) {
        if (total <= options.bytes) break
        drop(runId)
      }
    },
    take,
  }
}

export declare namespace replicas {
  type Options = {
    bytes: number
  }
}

export function create(ctx: DriveContext, options: create.Options = {}): Journal {
  let deferred = options.deferred === true
  const { replayed, replica } = open(ctx.state(), options.replicas)
  const sql = replica.sql
  const retained = replica.retained
  replica.retained = undefined
  const writer = crypto.randomBytes(16).toString('base64url')
  const stats: Stats = {
    replayed_batches: replayed.batches,
    replayed_transactions: replayed.transactions,
    batches: 0,
    transactions: 0,
    reads: 0,
    batch_wait_ms: 0,
  }

  let closed = false
  let failure: { error: unknown } | undefined
  let flushing = false
  const placements: { after: number; ids: readonly string[] }[] = []
  const queue: Entry[] = []
  let queued = 0
  let uncoalesced = 0
  let committedTransactions = 0
  let enqueuedTransactions = 0
  let armed: Holding | undefined
  let current: Holding | undefined
  let detached = false

  type Holding = {
    effect?: Promise<unknown>
    opened?: Promise<void>
    released: Promise<void>
  }

  const holding = (holder: Holding, run: (opened: () => void) => Promise<unknown>) => {
    holder.opened = new Promise<void>((resolve, reject) => {
      holder.effect = run(resolve)
      holder.effect.then(() => resolve(), reject)
    })
    return holder.opened
  }

  const plain = (holder: Holding) =>
    holder.opened ??
    holding(holder, (opened) =>
      ctx.effect(
        `${holdStep}:${crypto.randomUUID()}`,
        { name: holdStep, replay: 'safe', input: {} },
        (io) => {
          opened()
          return new Promise<void>((done) => {
            void holder.released.then(done)
            io.signal.addEventListener('abort', () => done(), { once: true })
          })
        },
      ),
    )

  const enqueue = (
    transaction: Transaction | undefined,
    settle = false,
    coalesced = false,
  ): Promise<void> => {
    if (failure) return Promise.reject(failure.error)
    if (!transaction && !settle && !flushing && queue.length === 0) return Promise.resolve()

    return new Promise((resolve, reject) => {
      const bytes = weight(transaction)
      queued += bytes
      if (transaction) enqueuedTransactions++
      if (!coalesced) uncoalesced++
      queue.push({
        transaction,
        ...(settle ? { settle } : {}),
        ...(coalesced ? { coalesced } : {}),
        bytes,
        resolve,
        reject,
      })
      if (!coalesced || queued >= batchBytes) void flush()
    })
  }

  const commit = async (
    transactions: Transaction[],
    placed: string[],
    batch: { base?: Base | undefined; carried?: Carried[] | undefined } = {},
  ): Promise<void> => {
    const n = replica.batches
    const started = performance.now()
    const input: Batch = {
      ...(batch.carried ? { c: batch.carried } : { g: encode91(packCompact(transactions)) }),
      ...(batch.base ? { base: batch.base } : {}),
    }
    const holder = armed && !armed.opened ? armed : undefined
    const output = holder
      ? await new Promise<unknown>((resolve, reject) => {
          void holding(holder, (opened) =>
            ctx.effect(
              writable(ctx.state(), { key: batchKey(n) }),
              { name: heldStep, replay: 'safe', ...(placed.length ? { placed } : {}), input },
              (io): Promise<Committed> => {
                opened()
                resolve(writer)
                return new Promise((done) => {
                  void holder.released.then(() => done(writer))
                  io.signal.addEventListener('abort', () => done(writer), { once: true })
                })
              },
            ),
          ).catch(reject)
          void holder.effect!.then(resolve, reject)
        })
      : await ctx.effect(
          writable(ctx.state(), { key: batchKey(n) }),
          { name: sqlStep, replay: 'safe', ...(placed.length ? { placed } : {}), input },
          async (): Promise<Committed> => writer,
        )
    stats.batch_wait_ms += performance.now() - started

    if (output !== writer) throw new Restart(`SQL batch ${n} was committed by another drive`)

    if (replica.digests.length === n) replica.digests.push(batchDigest(input))
    replica.batches = n + 1
    committedTransactions += transactions.length
    stats.batches++
  }

  const flush = async (): Promise<void> => {
    if (flushing) return
    flushing = true
    try {
      while (queue.length) {
        await new Promise((resolve) => setImmediate(resolve))
        if (closed) {
          const error = new Error('the SQL journal closed with writes that were not committed')
          queued = 0
          uncoalesced = 0
          for (const entry of queue.splice(0)) entry.reject(error)
          return
        }

        let taken = 0
        let bytes = 0
        while (taken < queue.length && (taken === 0 || bytes + queue[taken]!.bytes <= batchBytes))
          bytes += queue[taken++]!.bytes
        const taking = queue.splice(0, taken)
        queued -= bytes
        for (const entry of taking) if (!entry.coalesced) uncoalesced--
        const transactions = taking.flatMap((entry) =>
          entry.transaction ? [entry.transaction] : [],
        )
        const settles = taking.some((entry) => entry.settle)
        const reach = options.places
          ? transactions.reduce(
              (at, transaction, n) =>
                options.places!(transaction) ? committedTransactions + n : at,
              -1,
            )
          : committedTransactions + transactions.length
        const waiting =
          settles && queue.length === 0
            ? -1
            : placements.findIndex((placement) => placement.after > reach)
        const ready = waiting === -1 ? placements.length : waiting
        const settled = settles && queue.length === 0 && ready === placements.length
        const placed =
          transactions.length || settled
            ? placements.splice(0, ready).flatMap((placement) => placement.ids)
            : []
        const entries = settles && !settled ? taking.filter((entry) => !entry.settle) : taking
        if (settles && !settled) {
          const deferredSettles = taking.filter((entry) => entry.settle)
          uncoalesced += deferredSettles.length
          queue.unshift(...deferredSettles)
        }

        try {
          if (transactions.length || placed.length) await commit(transactions, placed)
        } catch (error) {
          failure = { error }
          queued = 0
          uncoalesced = 0
          for (const entry of [...entries, ...queue.splice(0)]) entry.reject(error)
          ctx.halt?.(error)
          return
        }

        for (const entry of entries) entry.resolve()
        if (queue.length > 0 && uncoalesced === 0 && queued < batchBytes) return
      }
    } finally {
      flushing = false
    }
  }

  return {
    get batches() {
      return replica.batches
    },
    close(closing = {}) {
      if (closed) return
      closed = true
      if (detached) {
        closing.retain?.dispose()
        return
      }
      if (options.replicas && !deferred && !failure && !flushing && queue.length === 0) {
        replica.retained = closing.retain
        options.replicas.keep(replica)
        return
      }
      closing.retain?.dispose()
      sql.close()
    },
    cover() {
      const holder = current
      if (!holder) return Promise.resolve()
      if (holder.opened || armed !== holder) return plain(holder)
      setImmediate(() => {
        if (armed !== holder || holder.opened || flushing) return
        if (queue.length > 0) void flush()
        else void plain(holder).catch(() => undefined)
      })
      return Promise.resolve()
    },
    durable: () => enqueue(undefined),
    hold() {
      let release = () => {}
      const holder: Holding = {
        released: new Promise<void>((resolve) => {
          release = resolve
        }),
      }

      return {
        arm() {
          current = holder
          if (!options.fold) return plain(holder)
          armed = holder
          return Promise.resolve()
        },
        begin() {
          current = holder
          return plain(holder)
        },
        async end() {
          if (armed === holder) armed = undefined
          if (current === holder) current = undefined
          release()
          await holder.effect?.catch((error: unknown) => ctx.halt?.(error))
        },
      }
    },
    get idle() {
      return !flushing && queue.length === 0 && placements.length === 0
    },
    place(ids) {
      placements.push({ after: enqueuedTransactions, ids })
    },
    async rebase(rebasing) {
      if (!deferred) throw new Error('the SQL journal rebases only a deferred replica')
      if (failure) throw failure.error
      sql.run(
        rebasing.drop.map((name) => [`DROP TABLE IF EXISTS "${name.replaceAll('"', '""')}"`]),
        'schema',
      )
      const transactions = sql.snapshot()
      const version = sql.version()
      const check = LocalSql.create([transactions])
      try {
        if (check.digest() !== sql.digest())
          throw new BaseMismatchError(
            'the SQL journal base batch does not read back as the replica',
          )
      } finally {
        check.close()
      }
      try {
        await commit(transactions, [], { base: rebasing.base })
        if (sql.version() !== version)
          throw new Fatal('nanocode: the replica changed while its base batch was committed')
      } catch (error) {
        failure = { error }
        ctx.halt?.(error)
        throw error
      }
      deferred = false
    },
    resetStats() {
      stats.replayed_batches = 0
      stats.replayed_transactions = 0
      stats.batches = 0
      stats.transactions = 0
      stats.reads = 0
      stats.batch_wait_ms = 0
    },
    retained,
    async seed(transactions, seeding = {}) {
      if (failure) throw failure.error
      if (closed) throw new Error('the SQL journal is closed')
      if (transactions.length === 0) return
      sql.replayBatches([{ n: replica.batches, transactions }])
      stats.transactions += transactions.length
      enqueuedTransactions += transactions.length
      try {
        const carried = seeding.carry
          ? await (async () => {
              const carrying = carry(seeding.carry!.from, seeding.carry!.pruned)
              const body = packCompact(carrying.transactions)
              await ctx.world.streams.write(ctx.runId, carryStream(ctx.runId), body)
              return [
                ...carrying.carried,
                { bytes: body.byteLength, digest: carryDigest(body), run: ctx.runId },
              ]
            })()
          : undefined
        await commit(transactions, [], { base: seeding.base, carried })
      } catch (error) {
        failure = { error }
        ctx.halt?.(error)
        throw error
      }
    },
    settle: () => enqueue(undefined, true),
    stats,
    takeReplica() {
      if (detached || deferred || failure || flushing || queue.length > 0) return undefined
      detached = true
      return replica
    },
    transaction(kind, operation, statements, access = 'write') {
      if (failure) return Promise.reject(failure.error)
      if (closed) return Promise.reject(new Error('the SQL journal is closed'))

      let rows: Contracts.SqlValue[][][]
      let wrote: boolean
      try {
        const before = sql.version()
        rows = sql.run(statements, access)
        wrote = sql.version() !== before
      } catch (error) {
        if (access === 'read' && !flushing && queue.length === 0) throw error
        return Promise.reject(error)
      }

      if (wrote && access === 'read') {
        const error = new Fatal(
          `nanocode: the ${kind} ${operation} transaction is marked read but changed the database`,
        )
        failure = { error }
        ctx.halt?.(error)
        return Promise.reject(error)
      }

      if (wrote) stats.transactions++
      else stats.reads++
      if (deferred) return wrote ? Promise.resolve(rows) : rows
      if (!wrote && !flushing && uncoalesced === 0) return rows

      const tx = wrote
        ? ({
            kind,
            ...(access === 'write' ? {} : { access }),
            operation,
            statements,
          } satisfies Transaction)
        : undefined
      const coalesced = tx !== undefined && options.coalesce?.(tx) === true
      const durable = enqueue(tx, false, coalesced)
      if (!coalesced) return durable.then(() => rows)
      durable.catch(() => undefined)
      return Promise.resolve(rows)
    },
  }
}

export declare namespace create {
  type Options = {
    coalesce?: ((transaction: Transaction) => boolean) | undefined
    deferred?: boolean | undefined
    fold?: boolean | undefined
    places?: ((transaction: Transaction) => boolean) | undefined
    replicas?: Replicas | undefined
  }
}
