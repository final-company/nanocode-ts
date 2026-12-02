import { DurableObject } from 'cloudflare:workers'
import type * as Contracts from '../Contracts.ts'
import * as Sql from './Sql.ts'

const checkBytes = 8

const component = 'gatelog_shard'

const dirFields = 8

const epoch = 1

const hashBytes = 32

const i64TextMax = '-9223372036854775808'.length

const dirEntryMax =
  i64TextMax + '"":[]'.length + dirFields * i64TextMax + (dirFields - 1) + ','.length

const rowFixedMax = i64TextMax + '{}'.length

const varintLow = 0x7f

const varintMore = 0x80

const version = 1

const walk =
  "WITH RECURSIVE w(id) AS (SELECT CAST(?2 AS INTEGER) UNION ALL SELECT json_extract(s.dir, ?1 || '[0]') FROM w JOIN mws_shard s ON s.id = w.id WHERE json_extract(s.dir, ?1 || '[1]') > CAST(?3 AS INTEGER)) "

const schema = [
  'CREATE TABLE IF NOT EXISTS mws_shard (id INTEGER PRIMARY KEY, body BLOB NOT NULL, dir TEXT NOT NULL, tips BLOB)',
  'CREATE TABLE IF NOT EXISTS mws_shard_session (session INTEGER PRIMARY KEY, id TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS mws_shard_spill (row INTEGER NOT NULL, session INTEGER NOT NULL, piece INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY (row, session, piece)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS mws_template (digest BLOB PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID',
] as const

const statements = {
  chunked:
    walk +
    "SELECT CAST(json_extract(s.dir, ?1 || '[1]') AS TEXT), substr(s.body, json_extract(s.dir, ?1 || '[6]'), json_extract(s.dir, ?1 || '[7]')) FROM mws_shard s WHERE s.id IN (SELECT id FROM w) AND json_extract(s.dir, ?1 || '[6]') > 0 AND json_extract(s.dir, ?1 || '[1]') IN (SELECT value FROM json_each(?4)) ORDER BY s.id",
  createFormats:
    'CREATE TABLE IF NOT EXISTS nanocode_formats (component TEXT PRIMARY KEY, version INTEGER NOT NULL)',
  enrol:
    'INSERT INTO mws_shard_session (session, id) VALUES (CAST(?1 AS INTEGER), ?2) ON CONFLICT (session) DO NOTHING',
  flush:
    "INSERT INTO mws_shard (id, body, dir, tips) VALUES (CAST(?1 AS INTEGER), ?2, ?3, nullif(?4, x''))",
  frames:
    "SELECT CAST(s.id AS TEXT), j.key, CAST(json_extract(j.value, '$[1]') AS TEXT), CAST(json_extract(j.value, '$[2]') AS TEXT), CAST(json_extract(j.value, '$[3]') AS TEXT) FROM mws_shard s, json_each(s.dir) j WHERE s.id > (SELECT coalesce(max(id), 0) FROM mws_shard) - CAST(?1 AS INTEGER) ORDER BY s.id",
  last: 'SELECT CAST(coalesce(max(id), 0) AS TEXT) FROM mws_shard',
  live:
    walk +
    "SELECT CAST(json_extract(s.dir, ?1 || '[1]') AS TEXT), substr(s.body, json_extract(s.dir, ?1 || '[4]'), json_extract(s.dir, ?1 || '[5]')) FROM mws_shard s WHERE s.id IN (SELECT id FROM w) ORDER BY s.id",
  putTemplate:
    'INSERT INTO mws_template (digest, body) VALUES (?1, ?2) ON CONFLICT (digest) DO NOTHING',
  readFormat: 'SELECT CAST(version AS TEXT) FROM nanocode_formats WHERE component = ?1',
  session: 'SELECT id FROM mws_shard_session WHERE session = CAST(?1 AS INTEGER)',
  spill:
    'INSERT INTO mws_shard_spill (row, session, piece, body) VALUES (CAST(?1 AS INTEGER), CAST(?2 AS INTEGER), CAST(?3 AS INTEGER), ?4)',
  spilled:
    walk +
    "SELECT CAST(json_extract(s.dir, ?1 || '[1]') AS TEXT), p.body FROM mws_shard s JOIN mws_shard_spill p ON p.row = s.id AND p.session = CAST(?5 AS INTEGER) WHERE s.id IN (SELECT id FROM w) AND json_extract(s.dir, ?1 || '[6]') = 0 AND json_extract(s.dir, ?1 || '[1]') IN (SELECT value FROM json_each(?4)) ORDER BY s.id, p.piece",
  template: 'SELECT body FROM mws_template WHERE digest = ?1',
  tips: 'SELECT CAST(id AS TEXT), tips FROM mws_shard WHERE id > (SELECT coalesce(max(id), 0) FROM mws_shard) - CAST(?1 AS INTEGER) AND tips IS NOT NULL ORDER BY id DESC LIMIT 1',
  writeFormat:
    'INSERT INTO nanocode_formats (component, version) VALUES (?1, CAST(?2 AS INTEGER)) ON CONFLICT (component) DO UPDATE SET version = excluded.version',
} as const

type AgentTip = { check: bigint; last: number; root: number; row: number }

type Frame = {
  check: bigint
  chunks: Uint8Array
  gate: Uint8Array
  next: Contracts.GateHead
  root: number
  seq: number
  settle(appended: Contracts.GateAppended): void
  spilled: boolean
}

type Row = {
  body: Uint8Array[]
  bodyLength: number
  dir: string
  id: number
  spills: [bigint, Uint8Array][]
  tips: Uint8Array
}

type Tips = { tips: Map<bigint, AgentTip>; tipsRow: number }

type Building = Tips & { policy: Policy }

type Built = Tips & { flushed: Contracts.GateFlushed; lastRow: number; rows: Row[] }

type Warm = Tips & { lastRow: number }

type Policy = { tipsEvery: number; valueLimit: number }

type Offset = { offset: number }

const noTip: AgentTip = { check: 0n, last: 0, root: 0, row: 0 }

const unflushed: Contracts.GateFlushed = { bytes: 0, frames: 0, rows: 0, spilled: 0, tips: 0 }

function signed(value: bigint): string {
  return BigInt.asIntN(64, value).toString()
}

function unsigned(text: string): bigint {
  return BigInt.asUintN(64, BigInt(text))
}

function integer(value: unknown): number {
  if (typeof value !== 'string') throw new Error('a shard row holds no integer text')
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) throw new Error(`a shard integer ${value} is not exact`)
  return parsed
}

function bytes(value: unknown): Uint8Array {
  if (!(value instanceof ArrayBuffer)) throw new Error('a shard row holds no blob')
  return new Uint8Array(value)
}

function blob(value: Uint8Array): ArrayBuffer {
  if (value.byteOffset === 0 && value.byteLength === value.buffer.byteLength)
    return value.buffer as ArrayBuffer
  return value.slice().buffer
}

function path(key: bigint): string {
  return `$."${signed(key)}"`
}

function head(tip: AgentTip): Contracts.GateHead {
  return { epoch, last: tip.last, root: tip.root }
}

function first(head: Contracts.GateHead): number {
  return head.root === 0 ? 1 : head.root
}

function byKey<T>(left: [bigint, T], right: [bigint, T]): number {
  if (left[0] === right[0]) return 0
  return left[0] < right[0] ? -1 : 1
}

function putVar(out: number[], value: number) {
  let rest = value
  while (rest > varintLow) {
    out.push((rest % varintMore) | varintMore)
    rest = Math.floor(rest / varintMore)
  }
  out.push(rest)
}

function putWord(out: number[], value: bigint) {
  for (let shift = 0n; shift < 64n; shift += 8n) out.push(Number((value >> shift) & 0xffn))
}

function takeVar(source: Uint8Array, at: Offset): number | undefined {
  let value = 0
  let scale = 1
  for (;;) {
    const byte = source[at.offset]
    if (byte === undefined) return undefined
    at.offset++
    value += (byte & varintLow) * scale
    if (!Number.isSafeInteger(value)) return undefined
    if ((byte & varintMore) === 0) return value
    scale *= varintMore
  }
}

function takeWord(source: Uint8Array, at: Offset): bigint | undefined {
  if (at.offset < 0 || at.offset + checkBytes > source.length) return undefined
  const view = new DataView(source.buffer, source.byteOffset + at.offset, checkBytes)
  at.offset += checkBytes
  return view.getBigUint64(0, true)
}

function encodeTips(tips: Map<bigint, AgentTip>): Uint8Array {
  const out: number[] = []
  putVar(out, tips.size)
  for (const [key, tip] of [...tips].sort(byKey)) {
    putWord(out, key)
    putVar(out, tip.last)
    putVar(out, tip.root)
    putVar(out, tip.row)
    putWord(out, tip.check)
  }
  return Uint8Array.from(out)
}

function decodeTips(source: Uint8Array): Map<bigint, AgentTip> {
  const truncated = () => new Error('a shard tips cell is truncated')
  const at = { offset: 0 }
  const count = takeVar(source, at)
  if (count === undefined) throw truncated()

  const tips = new Map<bigint, AgentTip>()
  for (let index = 0; index < count; index++) {
    const key = takeWord(source, at)
    const last = takeVar(source, at)
    const root = takeVar(source, at)
    const row = takeVar(source, at)
    const check = takeWord(source, at)
    if (
      key === undefined ||
      last === undefined ||
      root === undefined ||
      row === undefined ||
      check === undefined
    )
      throw truncated()
    tips.set(key, { check, last, root, row })
  }

  if (at.offset !== source.length)
    throw new Error(`${source.length - at.offset} bytes follow a shard tips cell`)
  return tips
}

function unpackChunks(packed: Uint8Array): [Uint8Array, Uint8Array][] {
  const rows: [Uint8Array, Uint8Array][] = []
  const at = { offset: 0 }
  while (at.offset < packed.length) {
    const hash = packed.subarray(at.offset, at.offset + hashBytes)
    at.offset += hashBytes
    const length = takeVar(packed, at)
    if (hash.length !== hashBytes || length === undefined || at.offset + length > packed.length)
      throw new Error('a packed chunk row is truncated')

    rows.push([hash, packed.subarray(at.offset, at.offset + length)])
    at.offset += length
  }
  return rows
}

function equal(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false
  return true
}

function gateCheck(gate: Uint8Array): bigint {
  const check = takeWord(gate, { offset: gate.length - checkBytes })
  if (check === undefined) throw new Error('a gate is shorter than its check')
  return check
}

function spills(request: Contracts.GateAppend, policy: Policy): boolean {
  const fixed = rowFixedMax + dirEntryMax
  const gate = request.gate.length
  if (fixed + gate > policy.valueLimit)
    throw new Error(
      `a gate of ${gate} bytes exceeds the host's ${policy.valueLimit}-byte row limit`,
    )
  return fixed + gate + request.chunks.length > policy.valueLimit
}

function open(state: Building, id: number): Row {
  const due = id - state.tipsRow >= state.policy.tipsEvery
  if (due) state.tipsRow = id
  return {
    body: [],
    bodyLength: 0,
    dir: '',
    id,
    spills: [],
    tips: due ? encodeTips(state.tips) : new Uint8Array(),
  }
}

function bound(row: Row): number {
  return row.bodyLength + row.tips.length + row.dir.length + rowFixedMax
}

function entry(row: Row, options: { frame: Frame; key: bigint; prev: number }): string {
  const frame = options.frame
  const off = row.bodyLength + 1
  const length = frame.gate.length
  const [chunkOff, chunkLength] = (() => {
    if (frame.chunks.length === 0) return [0, 0]
    if (frame.spilled) return [0, frame.chunks.length]
    return [off + length, frame.chunks.length]
  })()
  const separator = row.dir === '' ? '' : ','
  return `${separator}"${signed(options.key)}":[${options.prev},${frame.seq},${frame.root},${signed(frame.check)},${off},${length},${chunkOff},${chunkLength}]`
}

function place(row: Row, options: { frame: Frame; key: bigint; text: string; tips: Tips }) {
  const frame = options.frame
  row.body.push(frame.gate)
  row.bodyLength += frame.gate.length
  if (frame.spilled) row.spills.push([options.key, frame.chunks])
  else {
    row.body.push(frame.chunks)
    row.bodyLength += frame.chunks.length
  }
  row.dir += options.text
  options.tips.tips.set(options.key, {
    check: frame.check,
    last: frame.seq,
    root: frame.root,
    row: row.id,
  })
}

function build(warm: Warm, options: { frames: readonly [bigint, Frame][]; policy: Policy }): Built {
  const fits = (row: Row, extra: number) => bound(row) + extra <= options.policy.valueLimit
  const state: Building = {
    policy: options.policy,
    tips: new Map(warm.tips),
    tipsRow: warm.tipsRow,
  }
  const rows: Row[] = []
  let row = open(state, warm.lastRow + 1)
  for (const [key, frame] of options.frames) {
    for (;;) {
      if (!fits(row, 0))
        throw new Error(
          `the shard's tips of ${state.tips.size} sessions exceed the host's row limit`,
        )

      const text = entry(row, { frame, key, prev: state.tips.get(key)?.row ?? 0 })
      const size = frame.gate.length + (frame.spilled ? 0 : frame.chunks.length)
      if ((row.dir === '' && row.tips.length === 0) || fits(row, size + text.length)) {
        place(row, { frame, key, text, tips: state })
        break
      }

      rows.push(row)
      row = open(state, row.id + 1)
    }
  }
  rows.push(row)

  const flushed = { ...unflushed, frames: options.frames.length, rows: rows.length }
  for (const each of rows) {
    flushed.bytes += each.bodyLength + each.dir.length + each.tips.length
    if (each.tips.length > 0) flushed.tips++
  }
  return { flushed, lastRow: row.id, rows, tips: state.tips, tipsRow: state.tipsRow }
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function pieceRoom(policy: Policy, options: { key: bigint; row: number }): number {
  const limit = policy.valueLimit
  const room = limit - (String(options.row).length + i64TextMax * 2 + options.key.toString().length)
  if (room <= 0)
    throw new Error(`the host's ${limit}-byte row limit leaves no room for a chunk piece`)
  return room
}

function write(storage: DurableObjectStorage, options: { built: Built; policy: Policy }): number {
  const built = options.built
  const pieces: [number, bigint, number, Uint8Array][] = []
  for (const row of built.rows)
    for (const [key, chunks] of row.spills) {
      const room = pieceRoom(options.policy, { key, row: row.id })
      for (let piece = 0; piece * room < chunks.length; piece++)
        pieces.push([row.id, key, piece, chunks.subarray(piece * room, (piece + 1) * room)])
    }

  storage.transactionSync(() => {
    for (const row of built.rows)
      storage.sql.exec(
        statements.flush,
        String(row.id),
        blob(concat(row.body)),
        `{${row.dir}}`,
        blob(row.tips),
      )
    for (const [row, key, piece, body] of pieces)
      storage.sql.exec(statements.spill, String(row), signed(key), String(piece), blob(body))
  })
  return pieces.length
}

function migrate(storage: DurableObjectStorage) {
  storage.sql.exec(statements.createFormats)
  const stored = storage.sql.exec(statements.readFormat, component).raw().next()
  const current = stored.done ? 0 : integer(stored.value[0])
  if (current > version)
    throw new Error(`${component} is stored at format ${current}, after the known ${version}`)
  if (current === version) return

  storage.transactionSync(() => {
    for (const statement of schema) storage.sql.exec(statement)
    storage.sql.exec(statements.writeFormat, component, String(version))
  })
}

function load(storage: DurableObjectStorage, every: number): Warm {
  const window = String(every)
  const lastRow = integer(storage.sql.exec(statements.last).raw().next().value?.[0])
  const tipped = storage.sql.exec(statements.tips, window).raw().next()
  const frames = storage.sql.exec(statements.frames, window).raw()

  const [tipsRow, tips] = (() => {
    if (!tipped.done) return [integer(tipped.value[0]), decodeTips(bytes(tipped.value[1]))] as const
    if (lastRow < every) return [0, new Map<bigint, AgentTip>()] as const
    throw new Error(`the shard holds no tips within its last ${every} rows of ${lastRow}`)
  })()

  for (const columns of frames) {
    const row = integer(columns[0])
    const key = columns[1]
    const check = columns[4]
    if (typeof key !== 'string' || typeof check !== 'string')
      throw new Error('a shard frame holds no session key')
    if (row >= tipsRow)
      tips.set(unsigned(key), {
        check: unsigned(check),
        last: integer(columns[2]),
        root: integer(columns[3]),
        row,
      })
  }
  return { lastRow, tips, tipsRow }
}

function checked(session: Contracts.GateSession): bigint {
  if (BigInt.asUintN(64, session.key) !== session.key)
    throw new Error(`session ${session.id} has a key outside 64 bits`)
  return session.key
}

function collides(session: Contracts.GateSession): Error {
  return new Error(`session ${session.id} shares its key with another session`)
}

function positive(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error(`${name} must be a positive integer`)
  return value
}

export function create(options: create.Options): create.ReturnType {
  const policy: Policy = {
    tipsEvery: positive(options.tipsEvery, 'tipsEvery'),
    valueLimit: positive(options.valueLimit ?? Sql.valueLimitBytes, 'valueLimit'),
  }
  if (!Number.isSafeInteger(options.windowMs) || options.windowMs < 0)
    throw new Error('windowMs must be a non-negative integer')

  class Shard extends DurableObject<unknown> implements Contracts.GateShard {
    #loaded: Warm | undefined
    #pending = new Map<bigint, Frame>()
    #timer: ReturnType<typeof setTimeout> | undefined

    constructor(ctx: DurableObjectState, env: unknown) {
      super(ctx, env)
      migrate(ctx.storage)
    }

    append(request: Contracts.GateAppend): Promise<Contracts.GateAppended> {
      const warm = this.#warm()
      const key = checked(request.session)
      if (
        request.epoch !== request.head.epoch ||
        request.head.epoch !== epoch ||
        request.seq !== request.head.last + 1
      )
        return Promise.resolve({ head: this.#fenced(request.session), status: 'fenced' })

      const spilled = spills(request, policy)
      const check = gateCheck(request.gate)
      const tip = warm.tips.get(key) ?? noTip
      if (this.#pending.has(key) || tip.last !== request.head.last)
        return Promise.resolve({ head: head(tip), status: 'fenced' })

      return new Promise((settle) => {
        this.#pending.set(key, {
          check,
          chunks: request.chunks,
          gate: request.gate,
          next: {
            epoch: request.head.epoch,
            last: request.seq,
            root: request.compaction ? request.seq : request.head.root,
          },
          root: request.compaction ? request.seq : tip.root,
          seq: request.seq,
          settle,
          spilled,
        })
        this.#timer ??= setTimeout(() => this.#drain(), options.windowMs)
      })
    }

    chunks(request: Contracts.GateChunks): Uint8Array[] {
      if (request.keys.length === 0) return []

      const key = checked(request.session)
      const tip = this.#durable(key)
      if (!tip) throw new Error('a chunk row is missing')

      const seqs = [...new Set(request.keys.map((chunk) => chunk.seq))].sort((a, b) => a - b)
      const params = [path(key), String(tip.row), String(first(head(tip))), `[${seqs.join(',')}]`]
      const packed = new Map<number, Uint8Array[]>()
      const collect = (cursor: Iterable<unknown[]>) => {
        for (const columns of cursor) {
          const seq = integer(columns[0])
          const parts = packed.get(seq) ?? []
          parts.push(bytes(columns[1]))
          packed.set(seq, parts)
        }
      }
      collect(this.ctx.storage.sql.exec(statements.chunked, ...params).raw())
      collect(this.ctx.storage.sql.exec(statements.spilled, ...params, signed(key)).raw())

      const framed = new Map<number, [Uint8Array, Uint8Array][]>()
      for (const [seq, parts] of packed) framed.set(seq, unpackChunks(concat(parts)))

      return request.keys.map((chunk) => {
        const found = framed.get(chunk.seq)?.[chunk.ord]
        if (!found) throw new Error('a chunk row is missing')
        if (!equal(found[0], chunk.hash)) throw new Error('a chunk row holds another hash')
        return found[1].slice()
      })
    }

    claim(session: Contracts.GateSession): Contracts.GateHead {
      const key = checked(session)
      const owner = this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(statements.enrol, signed(key), session.id)
        return this.#owner(key)
      })
      if (owner !== session.id) throw collides(session)
      return head(this.#durable(key) ?? noTip)
    }

    flush(): Contracts.GateFlushed {
      const drained = this.#drain()
      if ('error' in drained) throw drained.error
      return drained.flushed
    }

    live(session: Contracts.GateSession): Contracts.GateLive {
      const key = checked(session)
      const tip = this.#durable(key)
      if (!tip) {
        const owner = this.#owner(key)
        if (owner === session.id) return { gates: [], head: head(noTip) }
        if (owner !== undefined) throw collides(session)
        throw new Error('the session was never claimed')
      }

      const at = head(tip)
      const gates: Uint8Array[] = []
      let expected = first(at)
      const cursor = this.ctx.storage.sql.exec(
        statements.live,
        path(key),
        String(tip.row),
        String(expected),
      )
      for (const columns of cursor.raw()) {
        const seq = integer(columns[0])
        if (seq !== expected) throw new Error(`the live gates skip from ${expected} to ${seq}`)
        gates.push(bytes(columns[1]))
        expected++
      }

      if (expected !== at.last + 1)
        throw new Error(`the live gates end at ${expected - 1} below the head's ${at.last}`)
      return { gates, head: at }
    }

    putTemplate(request: Contracts.GateTemplate): void {
      this.ctx.storage.sql.exec(statements.putTemplate, blob(request.digest), blob(request.body))
    }

    template(digest: Uint8Array): Uint8Array | null {
      const rows = [...this.ctx.storage.sql.exec(statements.template, blob(digest)).raw()]
      if (rows.length > 1) throw new Error('mws_template answered more than one row')
      return rows[0] ? bytes(rows[0][0]) : null
    }

    tip(session: Contracts.GateSession): Contracts.GateTip | null {
      const key = checked(session)
      const tip = this.#durable(key)
      if (tip) return { check: tip.check, head: head(tip) }

      const owner = this.#owner(key)
      if (owner === undefined) return null
      if (owner !== session.id) throw collides(session)
      return { check: null, head: head(noTip) }
    }

    #drain(): { error: unknown } | { flushed: Contracts.GateFlushed } {
      if (this.#timer !== undefined) clearTimeout(this.#timer)
      this.#timer = undefined
      const warm = this.#loaded
      if (!warm || this.#pending.size === 0) return { flushed: unflushed }

      const frames = [...this.#pending].sort(byKey)
      this.#pending = new Map()
      try {
        const built = build(warm, { frames, policy })
        const spilled = write(this.ctx.storage, { built, policy })
        this.#loaded = { lastRow: built.lastRow, tips: built.tips, tipsRow: built.tipsRow }
        for (const [, frame] of frames) frame.settle({ head: frame.next, status: 'committed' })
        return { flushed: { ...built.flushed, spilled } }
      } catch (error) {
        this.#loaded = undefined
        const text = error instanceof Error ? error.message : String(error)
        for (const [, frame] of frames) frame.settle({ error: text, status: 'uncertain' })
        return { error }
      }
    }

    #durable(key: bigint): AgentTip | undefined {
      return this.#warm().tips.get(key)
    }

    #fenced(session: Contracts.GateSession): Contracts.GateHead {
      const tip = this.tip(session)
      if (!tip) throw new Error('the session was never claimed')
      return tip.head
    }

    #owner(key: bigint): string | undefined {
      const row = this.ctx.storage.sql.exec(statements.session, signed(key)).raw().next()
      if (row.done) return undefined
      const owner = row.value[0]
      if (typeof owner !== 'string') throw new Error('a session id is not text')
      return owner
    }

    #warm(): Warm {
      this.#loaded ??= load(this.ctx.storage, policy.tipsEvery)
      return this.#loaded
    }
  }

  return { Shard }
}

export declare namespace create {
  type Options = {
    tipsEvery: number
    valueLimit?: number | undefined
    windowMs: number
  }

  type ReturnType = {
    Shard: new (
      ctx: DurableObjectState,
      env: unknown,
    ) => DurableObject<unknown> & Contracts.GateShard & { flush(): Contracts.GateFlushed }
  }
}
