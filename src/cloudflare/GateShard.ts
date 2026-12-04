import { DurableObject } from 'cloudflare:workers'
import type * as Contracts from '../Contracts.ts'
import * as Sql from './Sql.ts'

const cellsPrefix = new TextEncoder().encode('\u0000nanocode-cells\u0000')

const checkBytes = 8

const component = 'gatelog_shard'

const dirFields = 8

const emptyTail = new Uint8Array()

const frameHeaderBytes = Uint32Array.BYTES_PER_ELEMENT + Uint8Array.BYTES_PER_ELEMENT

const moreFragments = 1

const sqliteRowOverhead = 256

const hashBytes = 32

const snapshotPrefix = new TextEncoder().encode('\u0000nanocode-snapshot\u0000')
const spilledTemplateMarker = new Uint8Array([0, 0x6e, 0x63, 0x74, 0x73, 0x70, 0x69, 0x6c])

const i64TextMax = '-9223372036854775808'.length

const dirEntryMax =
  i64TextMax + '"":[]'.length + dirFields * i64TextMax + (dirFields - 1) + ','.length

const rowFixedMax = i64TextMax + '{}'.length + sqliteRowOverhead

const varintLow = 0x7f

const varintMore = 0x80

const version = 2

const segmentStates = { expired: 2, live: 0, packed: 1 } as const

const schema = [
  'CREATE TABLE IF NOT EXISTS mws_shard_session (session INTEGER PRIMARY KEY, id TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 1)',
  'CREATE TABLE IF NOT EXISTS mws_template (digest BLOB PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS mws_template_spill (digest BLOB NOT NULL, piece INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY (digest, piece)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS mws_shard_tip (session INTEGER PRIMARY KEY, last INTEGER NOT NULL, root INTEGER NOT NULL, row_id INTEGER NOT NULL, check_word INTEGER NOT NULL) WITHOUT ROWID',
  'DROP TABLE IF EXISTS mws_shard',
  'DROP TABLE IF EXISTS mws_shard_spill',
  'CREATE TABLE IF NOT EXISTS mws_shard_segment (seg INTEGER PRIMARY KEY, first INTEGER NOT NULL, opened INTEGER NOT NULL, state INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS mws_shard_pack (first INTEGER PRIMARY KEY, last INTEGER NOT NULL, seg INTEGER NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL, length INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS mws_shard_1 (id INTEGER PRIMARY KEY, body BLOB NOT NULL, dir TEXT NOT NULL, tips BLOB)',
  'CREATE TABLE IF NOT EXISTS mws_shard_spill_1 (row INTEGER NOT NULL, session INTEGER NOT NULL, piece INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY (row, session, piece)) WITHOUT ROWID',
] as const

const statements = {
  allOwners: 'SELECT CAST(session AS TEXT), id, CAST(epoch AS TEXT) FROM mws_shard_session',
  allTips:
    'SELECT CAST(session AS TEXT), CAST(last AS TEXT), CAST(root AS TEXT), CAST(row_id AS TEXT), CAST(check_word AS TEXT) FROM mws_shard_tip',
  bumpEpoch: 'UPDATE mws_shard_session SET epoch = epoch + 1 WHERE session = CAST(?1 AS INTEGER)',
  deleteOwner: 'DELETE FROM mws_shard_session WHERE session = CAST(?1 AS INTEGER)',
  deleteTemplate: 'DELETE FROM mws_template WHERE digest = ?1',
  deleteTemplateSpill: 'DELETE FROM mws_template_spill WHERE digest = ?1',
  deleteTip: 'DELETE FROM mws_shard_tip WHERE session = CAST(?1 AS INTEGER)',
  expired: 'UPDATE mws_shard_segment SET state = 2 WHERE seg = CAST(?1 AS INTEGER)',
  firstSegment:
    'INSERT INTO mws_shard_segment (seg, first, opened, state) VALUES (1, 1, CAST(?1 AS INTEGER), 0) ON CONFLICT (seg) DO NOTHING',
  createFormats:
    'CREATE TABLE IF NOT EXISTS nanocode_formats (component TEXT PRIMARY KEY, version INTEGER NOT NULL)',
  enrol:
    'INSERT INTO mws_shard_session (session, id, epoch) VALUES (CAST(?1 AS INTEGER), ?2, 1) ON CONFLICT (session) DO NOTHING',
  forget: 'DELETE FROM mws_shard_pack WHERE seg = CAST(?1 AS INTEGER)',
  insertTemplateSpill:
    'INSERT INTO mws_template_spill (digest, piece, body) VALUES (?1, CAST(?2 AS INTEGER), ?3)',
  open: 'INSERT INTO mws_shard_segment (seg, first, opened, state) VALUES (CAST(?1 AS INTEGER), CAST(?2 AS INTEGER), CAST(?3 AS INTEGER), 0)',
  pack: 'INSERT INTO mws_shard_pack (first, last, seg, name, at, length) VALUES (CAST(?1 AS INTEGER), CAST(?2 AS INTEGER), CAST(?3 AS INTEGER), ?4, CAST(?5 AS INTEGER), CAST(?6 AS INTEGER))',
  packOf:
    'SELECT CAST(first AS TEXT), CAST(last AS TEXT), name, CAST(at AS TEXT), CAST(length AS TEXT) FROM mws_shard_pack WHERE first <= CAST(?1 AS INTEGER) ORDER BY first DESC LIMIT 1',
  packed: 'UPDATE mws_shard_segment SET state = 1 WHERE seg = CAST(?1 AS INTEGER) AND state = 0',
  packsOf: 'SELECT name FROM mws_shard_pack WHERE seg = CAST(?1 AS INTEGER) ORDER BY first',
  hasFormats:
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'nanocode_formats' LIMIT 1",
  putTemplate:
    'INSERT INTO mws_template (digest, body) VALUES (?1, ?2) ON CONFLICT (digest) DO NOTHING',
  upsertTemplate:
    'INSERT INTO mws_template (digest, body) VALUES (?1, ?2) ON CONFLICT (digest) DO UPDATE SET body = excluded.body',
  upsertTip:
    'INSERT INTO mws_shard_tip (session, last, root, row_id, check_word) VALUES (CAST(?1 AS INTEGER), CAST(?2 AS INTEGER), CAST(?3 AS INTEGER), CAST(?4 AS INTEGER), CAST(?5 AS INTEGER)) ON CONFLICT (session) DO UPDATE SET last = excluded.last, root = excluded.root, row_id = excluded.row_id, check_word = excluded.check_word',
  readFormat: 'SELECT CAST(version AS TEXT) FROM nanocode_formats WHERE component = ?1',
  readTemplateSpill: 'SELECT body FROM mws_template_spill WHERE digest = ?1 ORDER BY piece',
  segments:
    'SELECT CAST(seg AS TEXT), CAST(first AS TEXT), CAST(opened AS TEXT), CAST(state AS TEXT) FROM mws_shard_segment ORDER BY seg',
  session:
    'SELECT id, CAST(epoch AS TEXT) FROM mws_shard_session WHERE session = CAST(?1 AS INTEGER)',
  template: 'SELECT body FROM mws_template WHERE digest = ?1',
  writeFormat:
    'INSERT INTO nanocode_formats (component, version) VALUES (?1, CAST(?2 AS INTEGER)) ON CONFLICT (component) DO UPDATE SET version = excluded.version',
} as const

function segmentStatements(seg: number) {
  const parity = seg % 2
  const rows = `mws_shard_${parity}`
  const spill = `mws_shard_spill_${parity}`
  const walk = `WITH RECURSIVE w(id) AS (SELECT CAST(?2 AS INTEGER) UNION ALL SELECT json_extract(s.dir, ?1 || '[0]') FROM w JOIN ${rows} s ON s.id = w.id WHERE json_extract(s.dir, ?1 || '[1]') > CAST(?3 AS INTEGER)) `
  return {
    chunked: `${walk}SELECT CAST(json_extract(s.dir, ?1 || '[1]') AS TEXT), substr(s.body, json_extract(s.dir, ?1 || '[6]'), json_extract(s.dir, ?1 || '[7]')) FROM ${rows} s WHERE s.id IN (SELECT id FROM w) AND json_extract(s.dir, ?1 || '[6]') > 0 AND json_extract(s.dir, ?1 || '[1]') IN (SELECT value FROM json_each(?4)) ORDER BY s.id`,
    bound: `WITH c AS (SELECT s.id AS id, sum(length(s.body) + coalesce((SELECT sum(length(p.body)) FROM ${spill} p WHERE p.row = s.id), 0)) OVER (ORDER BY s.id) AS run FROM ${rows} s WHERE s.id > CAST(?1 AS INTEGER)) SELECT CAST(id AS TEXT) FROM c WHERE run >= CAST(?2 AS INTEGER) OR id = (SELECT max(id) FROM c) ORDER BY id LIMIT 1`,
    create: [
      `CREATE TABLE ${rows} (id INTEGER PRIMARY KEY, body BLOB NOT NULL, dir TEXT NOT NULL, tips BLOB)`,
      `CREATE TABLE ${spill} (row INTEGER NOT NULL, session INTEGER NOT NULL, piece INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY (row, session, piece)) WITHOUT ROWID`,
    ],
    drop: [`DROP TABLE ${rows}`, `DROP TABLE ${spill}`],
    flush: `INSERT INTO ${rows} (id, body, dir, tips) VALUES (CAST(?1 AS INTEGER), ?2, ?3, nullif(?4, x''))`,
    frames: `SELECT CAST(s.id AS TEXT), j.key, CAST(json_extract(j.value, '$[1]') AS TEXT), CAST(json_extract(j.value, '$[2]') AS TEXT), CAST(json_extract(j.value, '$[3]') AS TEXT) FROM ${rows} s, json_each(s.dir) j WHERE s.id > (SELECT coalesce(max(id), 0) FROM ${rows}) - CAST(?1 AS INTEGER) ORDER BY s.id`,
    last: `SELECT CAST(coalesce(max(id), 0) AS TEXT) FROM ${rows}`,
    live: `${walk}SELECT CAST(json_extract(s.dir, ?1 || '[1]') AS TEXT), CASE WHEN json_extract(s.dir, ?1 || '[4]') > 0 THEN substr(s.body, json_extract(s.dir, ?1 || '[4]'), json_extract(s.dir, ?1 || '[5]')) ELSE x'' END, CAST(json_extract(s.dir, ?1 || '[0]') AS TEXT), CAST(json_extract(s.dir, ?1 || '[5]') AS TEXT) FROM ${rows} s WHERE s.id IN (SELECT id FROM w) ORDER BY s.id`,
    pieces: `SELECT CAST(row AS TEXT), CAST(session AS TEXT), CAST(piece AS TEXT), body FROM ${spill} WHERE row >= CAST(?1 AS INTEGER) AND row <= CAST(?2 AS INTEGER) ORDER BY row, session, piece`,
    rows: `SELECT CAST(id AS TEXT), body, dir FROM ${rows} WHERE id > CAST(?1 AS INTEGER) AND id <= CAST(?2 AS INTEGER) ORDER BY id`,
    spill: `INSERT INTO ${spill} (row, session, piece, body) VALUES (CAST(?1 AS INTEGER), CAST(?2 AS INTEGER), CAST(?3 AS INTEGER), ?4)`,
    spilled: `${walk}SELECT CAST(json_extract(s.dir, ?1 || '[1]') AS TEXT), p.body FROM ${rows} s JOIN ${spill} p ON p.row = s.id AND p.session = CAST(?5 AS INTEGER) WHERE s.id IN (SELECT id FROM w) AND json_extract(s.dir, ?1 || '[6]') = 0 AND p.piece >= 0 AND json_extract(s.dir, ?1 || '[1]') IN (SELECT value FROM json_each(?4)) ORDER BY s.id, p.piece`,
    spilledGates: `${walk}SELECT CAST(json_extract(s.dir, ?1 || '[1]') AS TEXT), p.body FROM ${rows} s JOIN ${spill} p ON p.row = s.id AND p.session = CAST(?4 AS INTEGER) WHERE s.id IN (SELECT id FROM w) AND json_extract(s.dir, ?1 || '[4]') = 0 AND p.piece < 0 ORDER BY s.id, p.piece`,
    tips: `SELECT CAST(id AS TEXT), tips FROM ${rows} WHERE id > (SELECT coalesce(max(id), 0) FROM ${rows}) - CAST(?1 AS INTEGER) AND tips IS NOT NULL ORDER BY id DESC LIMIT 1`,
  }
}

type AgentTip = { check: bigint; last: number; root: number; row: number }

type Owner = { epoch: number; id: string }

type Spill = { chunks: boolean; gate: boolean }

type Spilled = { body: Uint8Array; gate: boolean; key: bigint }

type Frame = {
  check: bigint
  done: Promise<void>
  chunks: Uint8Array
  gate: Uint8Array
  next: Contracts.GateHead
  root: number
  seq: number
  settle(appended: Contracts.GateAppended): void
  spilled: Spill
}

type Row = {
  body: Uint8Array[]
  bodyLength: number
  dir: string
  id: number
  spills: Spilled[]
  tips: Uint8Array
}

type Tips = { tips: Map<bigint, AgentTip>; tipsRow: number }

type Building = Tips & { policy: Policy }

type Segment = { first: number; opened: number; seg: number; state: number }

type Built = Tips & {
  flushed: Contracts.GateFlushed
  lastRow: number
  rolled: Segment | undefined
  rows: Row[]
  seg: number
  updatedTips: [bigint, AgentTip][]
}

type Warm = Tips & { lastRow: number; owners: Map<bigint, Owner>; segments: Segment[] }

type Bucket = {
  delete(keys: string[]): Promise<void>
  get(
    key: string,
    options: { range: { length: number; offset: number } },
  ): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>
  put(key: string, value: Uint8Array): Promise<unknown>
}

type Packs = {
  bucket: Bucket
  packBytes: number
  prefix: string
  retainMs: number
  segmentMs: number
}

type Piece = { chunks: Uint8Array; gate: Uint8Array; seq: number }

type Part = { earliest: number; frames: Piece[]; prev: number }

type Slice = { first: number; last: number; length: number; offset: number; prev: number }

type Policy = { tipsEvery: number; valueLimit: number }

type Offset = { offset: number }

type Wire = { json: unknown; tail: Uint8Array }

type Call = {
  deadline: ReturnType<typeof setTimeout>
  parts: Uint8Array[]
  reject(error: Error): void
  resolve(reply: Wire): void
}

type Link =
  | { state: 'closed' }
  | { opening: Promise<WebSocket>; state: 'opening' }
  | { socket: WebSocket; state: 'open' }

type Stub = Contracts.GateShard & { fetch(input: string, init?: RequestInit): Promise<Response> }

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

function head(tip: AgentTip, epoch = 1): Contracts.GateHead {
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

function hasPrefix(value: Uint8Array, prefix: Uint8Array): boolean {
  if (value.length < prefix.length) return false
  for (let index = 0; index < prefix.length; index++)
    if (value[index] !== prefix[index]) return false
  return true
}

function gateCheck(gate: Uint8Array): bigint {
  const check = takeWord(gate, { offset: gate.length - checkBytes })
  if (check === undefined) throw new Error('a gate is shorter than its check')
  return check
}

function spills(request: Contracts.GateAppend, policy: Policy): Spill {
  const fixed = rowFixedMax + dirEntryMax
  if (fixed > policy.valueLimit)
    throw new Error(`the host's ${policy.valueLimit}-byte row limit leaves no room for a shard row`)
  const gate = fixed + request.gate.length > policy.valueLimit
  const inlineGate = gate ? 0 : request.gate.length
  const chunks =
    request.chunks.length > 0 && fixed + inlineGate + request.chunks.length > policy.valueLimit
  return { chunks, gate }
}

function open(state: Building, options: { forced: boolean; id: number }): Row {
  const id = options.id
  const due = options.forced || id - state.tipsRow >= state.policy.tipsEvery
  if (due) state.tipsRow = id
  return {
    body: [],
    bodyLength: 0,
    dir: '',
    id,
    spills: [],
    tips: new Uint8Array(),
  }
}

function bound(row: Row): number {
  return row.bodyLength + row.tips.length + row.dir.length + rowFixedMax
}

function entry(row: Row, options: { frame: Frame; key: bigint; prev: number }): string {
  const frame = options.frame
  const off = frame.spilled.gate ? 0 : row.bodyLength + 1
  const length = frame.gate.length
  const chunkBase = frame.spilled.gate ? row.bodyLength + 1 : off + length
  const [chunkOff, chunkLength] = (() => {
    if (frame.chunks.length === 0) return [0, 0]
    if (frame.spilled.chunks) return [0, frame.chunks.length]
    return [chunkBase, frame.chunks.length]
  })()
  const separator = row.dir === '' ? '' : ','
  return `${separator}"${signed(options.key)}":[${options.prev},${frame.seq},${frame.root},${signed(frame.check)},${off},${length},${chunkOff},${chunkLength}]`
}

function place(row: Row, options: { frame: Frame; key: bigint; text: string; tips: Tips }) {
  const frame = options.frame
  if (frame.spilled.gate) row.spills.push({ body: frame.gate, gate: true, key: options.key })
  else {
    row.body.push(frame.gate)
    row.bodyLength += frame.gate.length
  }
  if (frame.spilled.chunks) row.spills.push({ body: frame.chunks, gate: false, key: options.key })
  else if (frame.chunks.length > 0) {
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

function build(
  warm: Warm,
  options: { frames: readonly [bigint, Frame][]; policy: Policy; roll: number | undefined },
): Built {
  const current = warm.segments.at(-1)
  const rolled =
    options.roll === undefined
      ? undefined
      : {
          first: warm.lastRow + 1,
          opened: options.roll,
          seg: (current?.seg ?? 0) + 1,
          state: segmentStates.live,
        }
  const seg = rolled?.seg ?? current?.seg
  if (seg === undefined) throw new Error('the shard flushed before it opened a segment')

  const fits = (row: Row, extra: number) => bound(row) + extra <= options.policy.valueLimit
  const state: Building = {
    policy: options.policy,
    tips: new Map(warm.tips),
    tipsRow: warm.tipsRow,
  }
  const rows: Row[] = []
  let row = open(state, { forced: rolled !== undefined, id: warm.lastRow + 1 })
  const updatedTips: [bigint, AgentTip][] = []
  for (const [key, frame] of options.frames) {
    for (;;) {
      if (!fits(row, 0))
        throw new Error(
          `the shard's tips of ${state.tips.size} sessions exceed the host's row limit`,
        )

      const text = entry(row, { frame, key, prev: state.tips.get(key)?.row ?? 0 })
      const size =
        (frame.spilled.gate ? 0 : frame.gate.length) +
        (frame.spilled.chunks ? 0 : frame.chunks.length)
      if ((row.dir === '' && row.tips.length === 0) || fits(row, size + text.length)) {
        place(row, { frame, key, text, tips: state })
        updatedTips.push([key, state.tips.get(key)!])
        break
      }

      if (row.dir === '' && options.policy.tipsEvery === 1) {
        const forced: Frame = {
          ...frame,
          spilled: {
            chunks: frame.chunks.length > 0,
            gate: true,
          },
        }
        const forcedText = entry(row, { frame: forced, key, prev: state.tips.get(key)?.row ?? 0 })
        if (!fits(row, forcedText.length))
          throw new Error(
            `the shard's tips of ${state.tips.size} sessions exceed the host's row limit`,
          )
        place(row, { frame: forced, key, text: forcedText, tips: state })
        updatedTips.push([key, state.tips.get(key)!])
        break
      }

      rows.push(row)
      row = open(state, { forced: false, id: row.id + 1 })
    }
  }
  rows.push(row)

  const flushed = { ...unflushed, frames: options.frames.length, rows: rows.length }
  for (const each of rows) {
    flushed.bytes += each.bodyLength + each.dir.length + each.tips.length
    if (each.tips.length > 0) flushed.tips++
  }
  return {
    flushed,
    lastRow: row.id,
    rolled,
    rows,
    seg,
    tips: state.tips,
    tipsRow: state.tipsRow,
    updatedTips,
  }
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
  const room =
    limit -
    (String(options.row).length + signed(options.key).length + i64TextMax + sqliteRowOverhead)
  if (room <= 0)
    throw new Error(`the host's ${limit}-byte row limit leaves no room for a chunk piece`)
  return room
}

function write(storage: DurableObjectStorage, options: { built: Built; policy: Policy }): number {
  const built = options.built
  const pieces: [number, bigint, number, Uint8Array][] = []
  for (const row of built.rows)
    for (const spilled of row.spills) {
      const room = pieceRoom(options.policy, { key: spilled.key, row: row.id })
      if (spilled.gate) {
        const count = Math.ceil(spilled.body.length / room)
        for (let index = 0; index < count; index++)
          pieces.push([
            row.id,
            spilled.key,
            index - count,
            spilled.body.subarray(index * room, (index + 1) * room),
          ])
      } else {
        for (let piece = 0; piece * room < spilled.body.length; piece++)
          pieces.push([
            row.id,
            spilled.key,
            piece,
            spilled.body.subarray(piece * room, (piece + 1) * room),
          ])
      }
    }

  const segment = segmentStatements(built.seg)
  storage.transactionSync(() => {
    if (built.rolled) {
      for (const statement of segment.create) storage.sql.exec(statement)
      storage.sql.exec(
        statements.open,
        String(built.rolled.seg),
        String(built.rolled.first),
        String(built.rolled.opened),
      )
    }
    for (const row of built.rows)
      storage.sql.exec(
        segment.flush,
        String(row.id),
        blob(concat(row.body)),
        `{${row.dir}}`,
        blob(row.tips),
      )
    for (const [row, key, piece, body] of pieces)
      storage.sql.exec(segment.spill, String(row), signed(key), String(piece), blob(body))
    for (const [key, tip] of built.updatedTips)
      storage.sql.exec(
        statements.upsertTip,
        signed(key),
        String(tip.last),
        String(tip.root),
        String(tip.row),
        signed(tip.check),
      )
  })
  return pieces.length
}

function migrate(storage: DurableObjectStorage) {
  const hasFormats = !storage.sql.exec(statements.hasFormats).raw().next().done
  if (hasFormats) {
    const stored = storage.sql.exec(statements.readFormat, component).raw().next()
    const current = stored.done ? 0 : integer(stored.value[0])
    if (current > version)
      throw new Error(`${component} is stored at format ${current}, after the known ${version}`)
    if (current === version) {
      const cols = new Set(
        [...storage.sql.exec('PRAGMA table_info(mws_shard_session)').raw()].map((row) =>
          String(row[1]),
        ),
      )
      storage.transactionSync(() => {
        if (!cols.has('epoch'))
          storage.sql.exec(
            'ALTER TABLE mws_shard_session ADD COLUMN epoch INTEGER NOT NULL DEFAULT 1',
          )
        storage.sql.exec(
          'CREATE TABLE IF NOT EXISTS mws_template_spill (digest BLOB NOT NULL, piece INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY (digest, piece)) WITHOUT ROWID',
        )
        storage.sql.exec(
          'CREATE TABLE IF NOT EXISTS mws_shard_tip (session INTEGER PRIMARY KEY, last INTEGER NOT NULL, root INTEGER NOT NULL, row_id INTEGER NOT NULL, check_word INTEGER NOT NULL) WITHOUT ROWID',
        )
      })
      return
    }
  }

  storage.transactionSync(() => {
    storage.sql.exec(statements.createFormats)
    for (const statement of schema) storage.sql.exec(statement)
    storage.sql.exec(statements.firstSegment, String(Date.now()))
    storage.sql.exec(statements.writeFormat, component, String(version))
  })
}

function segments(storage: DurableObjectStorage): Segment[] {
  return [...storage.sql.exec(statements.segments).raw()].map((columns) => ({
    first: integer(columns[1]),
    opened: integer(columns[2]),
    seg: integer(columns[0]),
    state: integer(columns[3]),
  }))
}

function load(storage: DurableObjectStorage, every: number): Warm {
  const all = segments(storage)
  const owners = new Map<bigint, Owner>()
  for (const row of storage.sql.exec(statements.allOwners).raw())
    owners.set(unsigned(text(row[0])), { epoch: integer(row[2]), id: text(row[1]) })
  const current = all.at(-1)
  if (!current) return { lastRow: 0, owners, segments: all, tips: new Map(), tipsRow: 0 }
  if (current.state !== segmentStates.live)
    throw new Error(`the shard's newest segment ${current.seg} is not live`)

  const segment = segmentStatements(current.seg)
  const window = String(every)
  const lastRow = integer(storage.sql.exec(segment.last).raw().next().value?.[0])
  if (lastRow < current.first && current.seg !== 1)
    throw new Error(`segment ${current.seg} holds no row from its first ${current.first}`)

  const tips = new Map<bigint, AgentTip>()
  for (const row of storage.sql.exec(statements.allTips).raw()) {
    tips.set(unsigned(text(row[0])), {
      check: unsigned(text(row[4])),
      last: integer(row[1]),
      root: integer(row[2]),
      row: integer(row[3]),
    })
  }
  if (tips.size > 0 || lastRow === 0)
    return { lastRow, owners, segments: all, tips, tipsRow: lastRow }

  const tipped = storage.sql.exec(segment.tips, window).raw().next()
  const frames = storage.sql.exec(segment.frames, window).raw()

  const [tipsRow, legacyTips] = (() => {
    if (!tipped.done) return [integer(tipped.value[0]), decodeTips(bytes(tipped.value[1]))] as const
    if (current.seg === 1 && lastRow < every) return [0, new Map<bigint, AgentTip>()] as const
    throw new Error(`segment ${current.seg} holds no tips within its last ${every} rows`)
  })()

  for (const columns of frames) {
    const row = integer(columns[0])
    const key = columns[1]
    const check = columns[4]
    if (typeof key !== 'string' || typeof check !== 'string')
      throw new Error('a shard frame holds no session key')
    if (row >= tipsRow)
      legacyTips.set(unsigned(key), {
        check: unsigned(check),
        last: integer(columns[2]),
        root: integer(columns[3]),
        row,
      })
  }
  return { lastRow, owners, segments: all, tips: legacyTips, tipsRow }
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('a shard row holds no text')
  return value
}

function signedKey(text: string): bigint {
  return BigInt.asIntN(64, BigInt(text))
}

function bySigned(left: bigint, right: bigint): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

function segmentOf(all: readonly Segment[], row: number): Segment {
  for (let index = all.length - 1; index >= 0; index--) {
    const segment = all[index]
    if (segment && segment.first <= row) return segment
  }
  throw new Error(`row ${row} lies in no segment`)
}

type Spilling = { body: Uint8Array; dir: string; id: number }

type PackPieces = { chunks: Map<string, Uint8Array[]>; gates: Map<string, Uint8Array[]> }

function encodePack(rows: readonly Spilling[], pieces: PackPieces) {
  const slices = new Map<
    bigint,
    { first: number; frames: Uint8Array[]; last: number; prev: number }
  >()
  for (const row of rows) {
    const dir: unknown = JSON.parse(row.dir)
    if (typeof dir !== 'object' || dir === null) throw new Error(`row ${row.id} holds no directory`)

    for (const [name, value] of Object.entries(dir)) {
      if (!Array.isArray(value) || value.length !== dirFields)
        throw new Error(`row ${row.id} holds a malformed frame`)

      const field = (index: number): number => {
        const found: unknown = value[index]
        if (typeof found !== 'number' || !Number.isSafeInteger(found))
          throw new Error(`row ${row.id} holds a malformed frame`)
        return found
      }
      const prev = field(0)
      const seq = field(1)
      const off = field(4)
      const length = field(5)
      const chunkOff = field(6)
      const chunkLength = field(7)

      const gate =
        off > 0
          ? row.body.subarray(off - 1, off - 1 + length)
          : concat(pieces.gates.get(`${row.id}:${name}`) ?? [])
      const chunks = (() => {
        if (chunkOff > 0) return row.body.subarray(chunkOff - 1, chunkOff - 1 + chunkLength)
        if (chunkLength === 0) return emptyTail
        return concat(pieces.chunks.get(`${row.id}:${name}`) ?? [])
      })()
      if (gate.length !== length || chunks.length !== chunkLength)
        throw new Error(`row ${row.id} is shorter than its frame of session ${name}`)

      const key = signedKey(name)
      const header: number[] = []
      putVar(header, seq)
      putVar(header, gate.length)
      const middle: number[] = []
      putVar(middle, chunks.length)

      const slice = slices.get(key) ?? {
        first: seq,
        frames: new Array<Uint8Array>(),
        last: seq,
        prev,
      }
      slice.frames.push(Uint8Array.from(header), gate, Uint8Array.from(middle), chunks)
      slice.last = seq
      slices.set(key, slice)
    }
  }

  const parts: Uint8Array[] = []
  const index: number[] = []
  let offset = 0
  const keys = [...slices.keys()].sort(bySigned)
  putVar(index, keys.length)
  for (const key of keys) {
    const slice = slices.get(key)
    if (!slice) continue

    const body = concat(slice.frames)
    parts.push(body)
    putWord(index, BigInt.asUintN(64, key))
    putVar(index, offset)
    putVar(index, body.length)
    putVar(index, slice.first)
    putVar(index, slice.last)
    putVar(index, slice.prev)
    offset += body.length
  }
  parts.push(Uint8Array.from(index))
  return { at: offset, bytes: concat(parts), length: index.length }
}

function decodeIndex(source: Uint8Array): Map<bigint, Slice> {
  const truncated = () => new Error('a pack index is truncated')
  const at = { offset: 0 }
  const count = takeVar(source, at)
  if (count === undefined) throw truncated()

  const slices = new Map<bigint, Slice>()
  for (let index = 0; index < count; index++) {
    const key = takeWord(source, at)
    const offset = takeVar(source, at)
    const length = takeVar(source, at)
    const first = takeVar(source, at)
    const last = takeVar(source, at)
    const prev = takeVar(source, at)
    if (
      key === undefined ||
      offset === undefined ||
      length === undefined ||
      first === undefined ||
      last === undefined ||
      prev === undefined
    )
      throw truncated()
    slices.set(key, { first, last, length, offset, prev })
  }

  if (at.offset !== source.length) throw new Error('bytes follow a pack index')
  return slices
}

function decodeSlice(source: Uint8Array): Piece[] {
  const truncated = () => new Error('a pack slice is truncated')
  const at = { offset: 0 }
  const frames: Piece[] = []
  while (at.offset < source.length) {
    const seq = takeVar(source, at)
    const gateLength = takeVar(source, at)
    if (seq === undefined || gateLength === undefined) throw truncated()

    const gate = source.subarray(at.offset, at.offset + gateLength)
    at.offset += gateLength
    const chunkLength = takeVar(source, at)
    if (chunkLength === undefined || gate.length !== gateLength) throw truncated()

    const chunks = source.subarray(at.offset, at.offset + chunkLength)
    at.offset += chunkLength
    if (chunks.length !== chunkLength) throw truncated()
    frames.push({ chunks, gate, seq })
  }
  return frames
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

const utf8Encoder = new TextEncoder()

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })

function encodeWire(wire: Wire): Uint8Array {
  const text = utf8Encoder.encode(JSON.stringify(wire.json))
  const out = new Uint8Array(Uint32Array.BYTES_PER_ELEMENT + text.length + wire.tail.length)
  new DataView(out.buffer).setUint32(0, text.length, true)
  out.set(text, Uint32Array.BYTES_PER_ELEMENT)
  out.set(wire.tail, Uint32Array.BYTES_PER_ELEMENT + text.length)
  return out
}

function decodeWire(payload: Uint8Array): Wire {
  if (payload.length < Uint32Array.BYTES_PER_ELEMENT)
    throw new Error('a gate shard message is truncated')
  const length = new DataView(payload.buffer, payload.byteOffset).getUint32(0, true)
  const end = Uint32Array.BYTES_PER_ELEMENT + length
  if (end > payload.length) throw new Error('a gate shard message is truncated')
  return {
    json: JSON.parse(utf8Decoder.decode(payload.subarray(Uint32Array.BYTES_PER_ELEMENT, end))),
    tail: payload.subarray(end),
  }
}

function fragments(
  payload: Uint8Array,
  options: { id: number; messageBytes: number },
): Uint8Array[] {
  const room = options.messageBytes - frameHeaderBytes
  const out: Uint8Array[] = []
  for (let start = 0; start === 0 || start < payload.length; start += room) {
    const part = payload.subarray(start, start + room)
    const frame = new Uint8Array(frameHeaderBytes + part.length)
    const view = new DataView(frame.buffer)
    view.setUint32(0, options.id, true)
    view.setUint8(Uint32Array.BYTES_PER_ELEMENT, start + room < payload.length ? moreFragments : 0)
    frame.set(part, frameHeaderBytes)
    out.push(frame)
  }
  return out
}

function framed(message: ArrayBuffer): { id: number; more: boolean; part: Uint8Array } {
  if (message.byteLength < frameHeaderBytes) throw new Error('a gate shard frame is truncated')
  const view = new DataView(message)
  return {
    id: view.getUint32(0, true),
    more: (view.getUint8(Uint32Array.BYTES_PER_ELEMENT) & moreFragments) !== 0,
    part: new Uint8Array(message, frameHeaderBytes),
  }
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error(`a gate shard ${name} is not an object`)
  return value as Record<string, unknown>
}

function count(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`a gate shard ${name} is not a count`)
  return value
}

function wireHead(value: unknown): Contracts.GateHead {
  const head = record(value, 'head')
  return {
    epoch: count(head.epoch, 'head epoch'),
    last: count(head.last, 'head last'),
    root: count(head.root, 'head root'),
  }
}

function wireSession(value: unknown): Contracts.GateSession {
  const session = record(value, 'session')
  if (typeof session.id !== 'string' || typeof session.key !== 'string')
    throw new Error('a gate shard session is malformed')
  return { id: session.id, key: BigInt(session.key) }
}

function sessionJson(session: Contracts.GateSession): { id: string; key: string } {
  return { id: session.id, key: session.key.toString() }
}

function split(tail: Uint8Array, lengths: unknown): Uint8Array[] {
  if (!Array.isArray(lengths)) throw new Error('a gate shard reply holds no lengths')
  const out: Uint8Array[] = []
  let at = 0
  for (const length of lengths) {
    const size = count(length, 'length')
    if (at + size > tail.length) throw new Error('a gate shard reply is truncated')
    out.push(tail.slice(at, at + size))
    at += size
  }
  if (at !== tail.length) throw new Error('a gate shard reply has trailing bytes')
  return out
}

async function answer(shard: Contracts.GateShard, wire: Wire): Promise<Wire> {
  const request = record(wire.json, 'request')
  const tail = wire.tail
  switch (request.op) {
    case 'append': {
      const gate = count(request.gate, 'gate length')
      if (gate > tail.length) throw new Error('a gate shard append is truncated')
      const appended = await shard.append({
        chunks: tail.slice(gate),
        compaction: request.compaction === true,
        epoch: count(request.epoch, 'epoch'),
        gate: tail.slice(0, gate),
        head: wireHead(request.head),
        seq: count(request.seq, 'seq'),
        session: wireSession(request.session),
      })
      return { json: appended, tail: emptyTail }
    }
    case 'chunks': {
      if (!Array.isArray(request.keys)) throw new Error('a gate shard chunk request holds no keys')
      const size = request.keys.length === 0 ? 0 : tail.length / request.keys.length
      if (!Number.isSafeInteger(size)) throw new Error('a gate shard chunk request is truncated')
      const keys = request.keys.map((position: unknown, index) => {
        if (!Array.isArray(position)) throw new Error('a gate shard chunk key is malformed')
        return {
          hash: tail.slice(index * size, (index + 1) * size),
          ord: count(position[1], 'chunk ord'),
          seq: count(position[0], 'chunk seq'),
        }
      })
      const chunks = await shard.chunks({ keys, session: wireSession(request.session) })
      return { json: chunks.map((chunk) => chunk.length), tail: concat(chunks) }
    }
    case 'claim':
      return { json: await shard.claim(wireSession(request.session)), tail: emptyTail }
    case 'live': {
      const live = await shard.live(wireSession(request.session))
      return {
        json: { gates: live.gates.map((gate) => gate.length), head: live.head },
        tail: concat(live.gates),
      }
    }
    case 'putTemplate': {
      const digest = count(request.digest, 'digest length')
      if (digest > tail.length) throw new Error('a gate shard template is truncated')
      await shard.putTemplate({
        body: tail.slice(digest),
        digest: tail.slice(0, digest),
        ...(request.epoch === undefined ? {} : { epoch: count(request.epoch, 'epoch') }),
        ...(request.session === undefined ? {} : { session: wireSession(request.session) }),
      })
      return { json: null, tail: emptyTail }
    }
    case 'template': {
      const body = await shard.template(tail.slice())
      return { json: body !== null, tail: body ?? emptyTail }
    }
    case 'tip': {
      const tip = await shard.tip(wireSession(request.session))
      return {
        json: tip && { check: tip.check === null ? null : tip.check.toString(), head: tip.head },
        tail: emptyTail,
      }
    }
    default:
      throw new Error('a gate shard request names no known operation')
  }
}

export class ClosedError extends Error {
  override name = 'GateShard.ClosedError'
}

export function connect(
  namespace: connect.Namespace,
  options: connect.Options,
): connect.ReturnType {
  const idleMs = positive(options.idleMs, 'idleMs')
  const replyMs = positive(options.replyMs, 'replyMs')
  const messageBytes = positive(options.messageBytes, 'messageBytes')
  if (messageBytes <= frameHeaderBytes)
    throw new Error(`messageBytes must exceed the ${frameHeaderBytes}-byte frame header`)

  const shards = new Map<string, Contracts.GateShard>()

  function shard(name: string): Contracts.GateShard {
    const stub = namespace.getByName(name)
    const calls = new Map<number, Call>()
    let idle: ReturnType<typeof setTimeout> | undefined
    let link: Link = { state: 'closed' }
    let next = 0

    function drop(error: Error) {
      link = { state: 'closed' }
      if (idle !== undefined) clearTimeout(idle)
      idle = undefined
      const pending = [...calls.values()]
      calls.clear()
      for (const call of pending) {
        clearTimeout(call.deadline)
        call.reject(error)
      }
    }

    function receive(message: unknown) {
      if (!(message instanceof ArrayBuffer))
        throw new ClosedError('the gate shard sent a text message')

      const frame = framed(message)
      const call = calls.get(frame.id)
      if (!call) throw new Error(`the gate shard answered call ${frame.id}, which is not pending`)

      call.parts.push(frame.part.slice())
      if (frame.more) return

      calls.delete(frame.id)
      clearTimeout(call.deadline)
      const wire = decodeWire(concat(call.parts))
      const reply = wire.json
      if (typeof reply === 'object' && reply !== null && 'error' in reply)
        call.reject(new Error(String(reply.error)))
      else call.resolve(wire)

      if (calls.size === 0) {
        if (idle !== undefined) clearTimeout(idle)
        idle = setTimeout(() => {
          idle = undefined
          if (calls.size > 0 || link.state !== 'open') return
          const socket = link.socket
          link = { state: 'closed' }
          socket.close(1000, 'idle')
        }, idleMs)
      }
    }

    async function dial(): Promise<WebSocket> {
      const response = await stub.fetch('https://gate-shard/', {
        headers: { Upgrade: 'websocket' },
      })
      const socket = response.webSocket
      if (!socket)
        throw new ClosedError(`the gate shard refused the WebSocket with status ${response.status}`)

      let closed = false
      socket.accept()
      socket.binaryType = 'arraybuffer'
      socket.addEventListener('message', (event) => {
        try {
          receive(event.data)
        } catch (error) {
          socket.close(1002, 'the gate shard sent a malformed frame')
          drop(error instanceof Error ? error : new ClosedError(String(error)))
        }
      })
      socket.addEventListener('close', (event) => {
        closed = true
        if (link.state === 'open' && link.socket === socket)
          drop(new ClosedError(`the gate shard socket closed with code ${event.code}`))
      })
      socket.addEventListener('error', () => {
        closed = true
        if (link.state === 'open' && link.socket === socket)
          drop(new ClosedError('the gate shard socket failed'))
      })
      if (
        closed ||
        socket.readyState === WebSocket.CLOSED ||
        socket.readyState === WebSocket.CLOSING
      )
        throw new ClosedError('the gate shard socket closed during handshake')
      return socket
    }

    async function open(): Promise<WebSocket> {
      if (link.state === 'open') return link.socket
      if (link.state === 'opening') return link.opening

      const opening = dial()
      link = { opening, state: 'opening' }
      try {
        const socket = await opening
        link = { socket, state: 'open' }
        return socket
      } catch (error) {
        link = { state: 'closed' }
        throw error
      }
    }

    async function send(payload: Uint8Array): Promise<Wire> {
      const socket = await open()
      if (idle !== undefined) clearTimeout(idle)
      idle = undefined

      const id = next
      next = (next + 1) >>> 0
      const [frame, ...rest] = fragments(payload, { id, messageBytes })
      if (!frame || rest.length > 0) throw new Error('a gate shard request exceeds one message')

      const reply = new Promise<Wire>((resolve, reject) => {
        const deadline = setTimeout(() => {
          if (link.state === 'open' && link.socket === socket) {
            socket.close(1000, 'unanswered')
            drop(new ClosedError(`the gate shard did not answer within ${replyMs} ms`))
          }
        }, replyMs)
        calls.set(id, { deadline, parts: [], reject, resolve })
      })
      try {
        socket.send(frame)
      } catch (error) {
        const entry = calls.get(id)
        if (entry) {
          calls.delete(id)
          clearTimeout(entry.deadline)
        }
        throw error instanceof Error ? error : new ClosedError(String(error))
      }
      return reply
    }

    function call(wire: Wire): Promise<Wire> {
      return send(encodeWire(wire))
    }

    function fitting(wire: Wire): Uint8Array | undefined {
      const payload = encodeWire(wire)
      return frameHeaderBytes + payload.length <= messageBytes ? payload : undefined
    }

    return {
      async append(request) {
        const wire = {
          json: {
            compaction: request.compaction,
            epoch: request.epoch,
            gate: request.gate.length,
            head: request.head,
            op: 'append',
            seq: request.seq,
            session: sessionJson(request.session),
          },
          tail: concat([request.gate, request.chunks]),
        }
        const payload = fitting(wire)
        if (!payload) return stub.append(request)

        const reply = await send(payload)
        return reply.json as Contracts.GateAppended
      },

      async chunks(request) {
        if (request.keys.length === 0) return []

        const wire = {
          json: {
            keys: request.keys.map((key) => [key.seq, key.ord]),
            op: 'chunks',
            session: sessionJson(request.session),
          },
          tail: concat(request.keys.map((key) => key.hash)),
        }
        const payload = fitting(wire)
        if (!payload) return stub.chunks(request)

        const reply = await send(payload)
        return split(reply.tail, reply.json)
      },

      async claim(session) {
        const reply = await call({
          json: { op: 'claim', session: sessionJson(session) },
          tail: emptyTail,
        })
        return wireHead(reply.json)
      },

      async live(session) {
        const reply = await call({
          json: { op: 'live', session: sessionJson(session) },
          tail: emptyTail,
        })
        const live = record(reply.json, 'live reply')
        return { gates: split(reply.tail, live.gates), head: wireHead(live.head) }
      },

      async putTemplate(request) {
        const wire = {
          json: {
            digest: request.digest.length,
            ...(request.epoch === undefined ? {} : { epoch: request.epoch }),
            op: 'putTemplate',
            ...(request.session === undefined ? {} : { session: sessionJson(request.session) }),
          },
          tail: concat([request.digest, request.body]),
        }
        const payload = fitting(wire)
        if (!payload) return stub.putTemplate(request)

        await send(payload)
      },

      async template(digest) {
        const wire = { json: { op: 'template' }, tail: digest }
        const payload = fitting(wire)
        if (!payload) return stub.template(digest)

        const reply = await send(payload)
        return reply.json === true ? reply.tail.slice() : null
      },

      async tip(session) {
        const reply = await call({
          json: { op: 'tip', session: sessionJson(session) },
          tail: emptyTail,
        })
        if (reply.json === null) return null

        const tip = record(reply.json, 'tip reply')
        if (tip.check !== null && typeof tip.check !== 'string')
          throw new Error('a gate shard tip holds no check')
        return { check: tip.check === null ? null : BigInt(tip.check), head: wireHead(tip.head) }
      },
    }
  }

  return {
    getByName(name) {
      const known = shards.get(name)
      if (known) return known

      const created = shard(name)
      shards.set(name, created)
      return created
    },
  }
}

export declare namespace connect {
  type Namespace = { getByName(name: string): Stub }

  type Options = { idleMs: number; messageBytes: number; replyMs: number }

  type ReturnType = Contracts.GateShardHost['namespace']
}

export function create(options: create.Options): create.ReturnType {
  const messageBytes = positive(options.messageBytes, 'messageBytes')
  if (messageBytes <= frameHeaderBytes)
    throw new Error(`messageBytes must exceed the ${frameHeaderBytes}-byte frame header`)

  const policy: Policy = {
    tipsEvery: positive(options.tipsEvery, 'tipsEvery'),
    valueLimit: positive(options.valueLimit ?? Sql.valueLimitBytes, 'valueLimit'),
  }
  if (!Number.isSafeInteger(options.windowMs) || options.windowMs < 0)
    throw new Error('windowMs must be a non-negative integer')

  const spilling = options.packs && {
    bucket: options.packs.bucket,
    packBytes: positive(options.packs.packBytes, 'packs.packBytes'),
    retainMs: positive(options.packs.retainMs, 'packs.retainMs'),
    segmentMs: positive(options.packs.segmentMs, 'packs.segmentMs'),
  }

  class Shard extends DurableObject<unknown> implements Contracts.GateShard {
    #failed: unknown
    #loaded: Warm | undefined
    #maintaining: Promise<void> | undefined
    #packs: Packs | undefined
    #pending = new Map<bigint, Frame>()
    #timer: ReturnType<typeof setTimeout> | undefined

    constructor(ctx: DurableObjectState, env: unknown) {
      super(ctx, env)
      migrate(ctx.storage)
      this.#packs = spilling && {
        bucket: spilling.bucket(env),
        packBytes: spilling.packBytes,
        prefix: ctx.id.toString(),
        retainMs: spilling.retainMs,
        segmentMs: spilling.segmentMs,
      }
    }

    async append(request: Contracts.GateAppend): Promise<Contracts.GateAppended> {
      const warm = this.#warm()
      const key = checked(request.session)
      const owner = warm.owners.get(key)
      if (!owner) throw new Error('the session was never claimed')
      if (owner.id !== request.session.id) throw collides(request.session)
      if (
        request.epoch !== request.head.epoch ||
        request.head.epoch !== owner.epoch ||
        request.seq !== request.head.last + 1
      )
        return { head: this.#fenced(request.session), status: 'fenced' }

      const spilled = spills(request, policy)
      const check = gateCheck(request.gate)
      const tip = warm.tips.get(key) ?? noTip
      if (this.#pending.has(key) || tip.last !== request.head.last)
        return { head: head(tip, owner.epoch), status: 'fenced' }

      let finish = () => {}
      const done = new Promise<void>((resolve) => {
        finish = resolve
      })
      return new Promise((settle) => {
        this.#pending.set(key, {
          check,
          done,
          chunks: request.chunks,
          gate: request.gate,
          next: {
            epoch: request.head.epoch,
            last: request.seq,
            root: request.compaction ? request.seq : request.head.root,
          },
          root: request.compaction ? request.seq : tip.root,
          seq: request.seq,
          settle(appended) {
            settle(appended)
            finish()
          },
          spilled,
        })
        this.#timer ??= setTimeout(() => this.#drain(), options.windowMs)
      })
    }

    async chunks(request: Contracts.GateChunks): Promise<Uint8Array[]> {
      if (request.keys.length === 0) return []

      const key = checked(request.session)
      await this.#settled(key)
      const owner = this.#ownerRow(key)
      if (owner !== undefined && owner.id !== request.session.id) throw collides(request.session)
      const tip = this.#durable(key)
      if (!tip) throw new Error('a chunk row is missing')

      const seqs = new Set(request.keys.map((chunk) => chunk.seq))
      const framed = new Map<number, [Uint8Array, Uint8Array][]>()
      for (const piece of await this.#chain(key, { seqs, tip }))
        if (seqs.has(piece.seq)) framed.set(piece.seq, unpackChunks(piece.chunks))

      return request.keys.map((chunk) => {
        const found = framed.get(chunk.seq)?.[chunk.ord]
        if (!found) throw new Error('a chunk row is missing')
        if (!equal(found[0], chunk.hash)) throw new Error('a chunk row holds another hash')
        return found[1].slice()
      })
    }

    async claim(session: Contracts.GateSession): Promise<Contracts.GateHead> {
      const key = checked(session)
      const owner = this.ctx.storage.transactionSync((): Owner => {
        const existing = this.#ownerRow(key)
        if (!existing) {
          this.ctx.storage.sql.exec(statements.enrol, signed(key), session.id)
          return { epoch: 1, id: session.id }
        }
        if (existing.id !== session.id) throw collides(session)
        this.ctx.storage.sql.exec(statements.bumpEpoch, signed(key))
        return { epoch: existing.epoch + 1, id: existing.id }
      })
      this.#warm().owners.set(key, owner)

      await this.#settled(key)
      return head(this.#durable(key) ?? noTip, owner.epoch)
    }

    async forget(session: Contracts.GateSession): Promise<void> {
      const key = checked(session)
      await this.#settled(key)
      const warm = this.#warm()
      const existing = this.#ownerRow(key)
      if (!existing) return
      if (existing.id !== session.id) throw collides(session)
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(statements.deleteTip, signed(key))
        this.ctx.storage.sql.exec(statements.deleteOwner, signed(key))
        const idBytes = new TextEncoder().encode(session.id)
        for (const prefix of [snapshotPrefix, cellsPrefix]) {
          const digest = new Uint8Array(prefix.length + idBytes.length)
          digest.set(prefix, 0)
          digest.set(idBytes, prefix.length)
          this.ctx.storage.sql.exec(statements.deleteTemplate, blob(digest))
          this.ctx.storage.sql.exec(statements.deleteTemplateSpill, blob(digest))
        }
      })
      warm.tips.delete(key)
      warm.owners.delete(key)
    }

    async fetch(request: Request): Promise<Response> {
      if (request.headers.get('Upgrade') !== 'websocket')
        return new Response('a gate shard takes only WebSocket upgrades', { status: 426 })

      const pair = new WebSocketPair()
      this.ctx.acceptWebSocket(pair[1])
      return new Response(null, { status: 101, webSocket: pair[0] })
    }

    flush(): Contracts.GateFlushed {
      const failed = this.#failed
      this.#failed = undefined
      if (failed !== undefined) throw failed

      const drained = this.#drain()
      if ('error' in drained) throw drained.error
      return drained.flushed
    }

    async maintained(): Promise<void> {
      await this.#maintaining
      const failed = this.#failed
      this.#failed = undefined
      if (failed !== undefined) throw failed
    }

    async live(session: Contracts.GateSession): Promise<Contracts.GateLive> {
      const key = checked(session)
      await this.#settled(key)
      const owner = this.#ownerRow(key)
      if (owner === undefined) throw new Error('the session was never claimed')
      if (owner.id !== session.id) throw collides(session)
      const tip = this.#durable(key)
      if (!tip) {
        return { gates: [], head: head(noTip, owner.epoch) }
      }

      const at = head(tip, owner.epoch)
      const gates: Uint8Array[] = []
      let expected = first(at)
      for (const piece of await this.#chain(key, { seqs: undefined, tip })) {
        if (piece.seq !== expected)
          throw new Error(`the live gates skip from ${expected} to ${piece.seq}`)
        gates.push(piece.gate.slice())
        expected++
      }

      if (expected !== at.last + 1)
        throw new Error(`the live gates end at ${expected - 1} below the head's ${at.last}`)
      return { gates, head: at }
    }

    putTemplate(request: Contracts.GateTemplate): void {
      const upsert =
        hasPrefix(request.digest, snapshotPrefix) || hasPrefix(request.digest, cellsPrefix)
      const overhead = request.digest.length + i64TextMax + sqliteRowOverhead
      const room = policy.valueLimit - overhead
      this.ctx.storage.transactionSync(() => {
        if (request.session !== undefined) {
          const key = checked(request.session)
          const owner = this.#ownerRow(key)
          if (!owner) throw new Error('the session was never claimed')
          if (owner.id !== request.session.id) throw collides(request.session)
          if (request.epoch !== undefined && owner.epoch !== request.epoch)
            throw new Error(
              `template write fenced: epoch ${request.epoch} !== current epoch ${owner.epoch}`,
            )
        }
        if (
          overhead + request.body.length <= policy.valueLimit &&
          !equal(request.body, spilledTemplateMarker)
        ) {
          this.ctx.storage.sql.exec(
            upsert ? statements.upsertTemplate : statements.putTemplate,
            blob(request.digest),
            blob(request.body),
          )
          if (upsert)
            this.ctx.storage.sql.exec(statements.deleteTemplateSpill, blob(request.digest))
          return
        }
        if (room <= 0)
          throw new Error(
            `the host's ${policy.valueLimit}-byte row limit leaves no room for a spilled template`,
          )
        if (!upsert) {
          const existing = this.ctx.storage.sql
            .exec(statements.template, blob(request.digest))
            .raw()
            .next()
          if (!existing.done) return
        }
        this.ctx.storage.sql.exec(statements.deleteTemplateSpill, blob(request.digest))
        this.ctx.storage.sql.exec(
          statements.upsertTemplate,
          blob(request.digest),
          blob(spilledTemplateMarker),
        )
        for (let piece = 0; piece * room < request.body.length; piece++) {
          const slice = request.body.subarray(piece * room, (piece + 1) * room)
          this.ctx.storage.sql.exec(
            statements.insertTemplateSpill,
            blob(request.digest),
            String(piece),
            blob(slice),
          )
        }
      })
    }

    template(digest: Uint8Array): Uint8Array | null {
      const rows = [...this.ctx.storage.sql.exec(statements.template, blob(digest)).raw()]
      if (rows.length > 1) throw new Error('mws_template answered more than one row')
      if (!rows[0]) return null
      const raw = bytes(rows[0][0])
      if (!equal(raw, spilledTemplateMarker)) return raw
      const parts: Uint8Array[] = []
      for (const row of this.ctx.storage.sql.exec(statements.readTemplateSpill, blob(digest)).raw())
        parts.push(bytes(row[0]))
      return parts.length > 0 ? concat(parts) : raw
    }

    async tip(session: Contracts.GateSession): Promise<Contracts.GateTip | null> {
      await this.#settled(checked(session))
      return this.#tipNow(session)
    }

    #tipNow(session: Contracts.GateSession): Contracts.GateTip | null {
      const key = checked(session)
      const owner = this.#ownerRow(key)
      if (owner === undefined) return null
      if (owner.id !== session.id) throw collides(session)
      const tip = this.#durable(key)
      if (tip) return { check: tip.check, head: head(tip, owner.epoch) }
      return { check: null, head: head(noTip, owner.epoch) }
    }

    webSocketClose(socket: WebSocket, code: number, reason: string) {
      socket.close(code, reason)
    }

    async webSocketMessage(socket: WebSocket, message: ArrayBuffer | string) {
      if (typeof message === 'string') {
        socket.close(1003, 'a gate shard takes binary messages')
        return
      }

      let frame: { id: number; more: boolean; part: Uint8Array }
      try {
        frame = framed(message)
      } catch {
        socket.close(1002, 'a gate shard request frame is malformed')
        return
      }
      if (frame.more) {
        socket.close(1009, 'a gate shard request arrived in fragments')
        return
      }

      const reply = await answer(this, decodeWire(frame.part)).catch((error: unknown) => ({
        json: { error: error instanceof Error ? error.message : String(error) },
        tail: emptyTail,
      }))
      if (socket.readyState !== WebSocket.OPEN) return

      for (const part of fragments(encodeWire(reply), { id: frame.id, messageBytes }))
        socket.send(part)
    }

    #drain(): { error: unknown } | { flushed: Contracts.GateFlushed } {
      if (this.#timer !== undefined) clearTimeout(this.#timer)
      this.#timer = undefined
      const warm = this.#loaded
      if (!warm || this.#pending.size === 0) return { flushed: unflushed }

      const frames = [...this.#pending].sort(byKey)
      this.#pending = new Map()
      try {
        const now = Date.now()
        const current = warm.segments.at(-1)
        const previous = warm.segments.at(-2)
        const roll =
          current &&
          this.#packs &&
          now - current.opened >= this.#packs.segmentMs &&
          previous?.state !== segmentStates.live
            ? now
            : undefined
        const built = build(warm, { frames, policy, roll })
        const spilled = write(this.ctx.storage, { built, policy })
        this.#loaded = {
          lastRow: built.lastRow,
          owners: warm.owners,
          segments: built.rolled ? [...warm.segments, built.rolled] : warm.segments,
          tips: built.tips,
          tipsRow: built.tipsRow,
        }
        for (const [, frame] of frames) frame.settle({ head: frame.next, status: 'committed' })
        this.#maintain()
        return { flushed: { ...built.flushed, spilled } }
      } catch (error) {
        this.#loaded = undefined
        const text = error instanceof Error ? error.message : String(error)
        for (const [, frame] of frames) frame.settle({ error: text, status: 'uncertain' })
        return { error }
      }
    }

    async #chain(key: bigint, options: { seqs: ReadonlySet<number> | undefined; tip: AgentTip }) {
      const stop = first(head(options.tip))
      const cache = new Map<string, Map<bigint, Slice>>()
      const parts: Piece[][] = []
      let row = options.tip.row
      while (row > 0) {
        const segment = segmentOf(this.#warm().segments, row)
        if (segment.state === segmentStates.expired)
          throw new Error(
            `the session's live gates reach segment ${segment.seg}, which retention expired`,
          )

        const part =
          segment.state === segmentStates.live
            ? this.#rows(segment, { key, row, seqs: options.seqs, stop })
            : await this.#packed({ cache, key, row, stop })
        parts.unshift(part.frames)
        if (part.earliest <= stop || part.prev === 0) break
        row = part.prev
      }
      return parts.flat()
    }

    #rows(
      segment: Segment,
      options: { key: bigint; row: number; seqs: ReadonlySet<number> | undefined; stop: number },
    ): Part {
      const sql = this.ctx.storage.sql
      const tables = segmentStatements(segment.seg)
      const params = [path(options.key), String(options.row), String(options.stop)]
      const frames: Piece[] = []
      const expectedLengths = new Map<number, number>()
      let found: { earliest: number; prev: number } | undefined
      let hasSpilledGates = false
      for (const columns of sql.exec(tables.live, ...params).raw()) {
        const seq = integer(columns[0])
        const gate = bytes(columns[1])
        const length = integer(columns[3])
        found ??= { earliest: seq, prev: integer(columns[2]) }
        if (gate.length === 0) {
          hasSpilledGates = true
          expectedLengths.set(seq, length)
        } else if (gate.length !== length)
          throw new Error(`gate ${seq} answered ${gate.length} of ${length} bytes`)
        frames.push({ chunks: emptyTail, gate, seq })
      }
      if (!found) throw new Error(`row ${options.row} holds no frame of the session`)

      if (hasSpilledGates && !options.seqs) {
        const gateParts = new Map<number, Uint8Array[]>()
        for (const columns of sql.exec(tables.spilledGates, ...params, signed(options.key)).raw()) {
          const seq = integer(columns[0])
          const parts = gateParts.get(seq) ?? []
          parts.push(bytes(columns[1]))
          gateParts.set(seq, parts)
        }
        for (const frame of frames) {
          const expectedLength = expectedLengths.get(frame.seq)
          if (expectedLength === undefined) continue
          const parts = gateParts.get(frame.seq)
          const gate = parts ? concat(parts) : emptyTail
          if (gate.length !== expectedLength)
            throw new Error(
              `spilled gate ${frame.seq} answered ${gate.length} of ${expectedLength} bytes`,
            )
          frame.gate = gate
        }
      }
      if (!options.seqs) return { ...found, frames }

      const wanted = `[${[...options.seqs].sort((a, b) => a - b).join(',')}]`
      const packed = new Map<number, Uint8Array[]>()
      const collect = (cursor: Iterable<unknown[]>) => {
        for (const columns of cursor) {
          const seq = integer(columns[0])
          const parts = packed.get(seq) ?? []
          parts.push(bytes(columns[1]))
          packed.set(seq, parts)
        }
      }
      collect(sql.exec(tables.chunked, ...params, wanted).raw())
      collect(sql.exec(tables.spilled, ...params, wanted, signed(options.key)).raw())
      for (const frame of frames) {
        const parts = packed.get(frame.seq)
        if (parts) frame.chunks = concat(parts)
      }
      return { ...found, frames }
    }

    async #packed(options: {
      cache: Map<string, Map<bigint, Slice>>
      key: bigint
      row: number
      stop: number
    }): Promise<Part> {
      const packs = this.#packs
      if (!packs) throw new Error('the shard holds packed segments but no pack bucket')

      const found = this.ctx.storage.sql.exec(statements.packOf, String(options.row)).raw().next()
      if (found.done) throw new Error(`row ${options.row} lies in no pack`)

      const [low, high, name, at, length] = found.value
      if (options.row < integer(low) || options.row > integer(high))
        throw new Error(`row ${options.row} lies in no pack`)

      const label = text(name)
      const index =
        options.cache.get(label) ??
        decodeIndex(
          await this.#read(packs, { at: integer(at), length: integer(length), name: label }),
        )
      options.cache.set(label, index)

      const slice = index.get(options.key)
      if (!slice) throw new Error(`pack ${label} holds no frame of the session`)

      const frames = decodeSlice(
        await this.#read(packs, { at: slice.offset, length: slice.length, name: label }),
      ).filter((frame) => frame.seq >= options.stop)
      return { earliest: slice.first, frames, prev: slice.prev }
    }

    async #read(packs: Packs, options: { at: number; length: number; name: string }) {
      const object = await packs.bucket.get(`${packs.prefix}/${options.name}`, {
        range: { length: options.length, offset: options.at },
      })
      if (!object) throw new Error(`pack ${options.name} is missing`)

      const body = new Uint8Array(await object.arrayBuffer())
      if (body.length !== options.length)
        throw new Error(`pack ${options.name} answered ${body.length} of ${options.length} bytes`)
      return body
    }

    #maintain() {
      const packs = this.#packs
      if (!packs || this.#maintaining) return

      this.#maintaining = (async () => {
        const snapshot = [...this.#warm().segments]
        for (const segment of snapshot.slice(0, -1))
          if (segment.state === segmentStates.live) await this.#spill(packs, segment.seg)

        const refreshed = [...this.#warm().segments]
        for (const [index, segment] of refreshed.entries()) {
          const next = refreshed[index + 1]
          if (
            (segment.state === segmentStates.packed || segment.state === segmentStates.expired) &&
            next &&
            next.opened + packs.retainMs <= Date.now()
          )
            await this.#expire(packs, segment.seg)
        }
      })()
        .catch((error: unknown) => {
          this.#failed = error
        })
        .finally(() => {
          this.#maintaining = undefined
        })
    }

    async #spill(packs: Packs, segId: number) {
      const initial = this.#warm().segments.find((item) => item.seg === segId)
      if (!initial || initial.state !== segmentStates.live) return
      const sql = this.ctx.storage.sql
      const tables = segmentStatements(initial.seg)
      const made: { at: number; first: number; last: number; length: number; name: string }[] = []
      let after = initial.first - 1
      for (let index = 0; ; index++) {
        const bound = sql.exec(tables.bound, String(after), String(packs.packBytes)).raw().next()
        if (bound.done) break

        const rows: Spilling[] = [
          ...sql.exec(tables.rows, String(after), String(integer(bound.value[0]))).raw(),
        ].map((columns) => ({
          body: bytes(columns[1]),
          dir: text(columns[2]),
          id: integer(columns[0]),
        }))
        const low = rows[0]
        const high = rows.at(-1)
        if (!low || !high) throw new Error(`segment ${initial.seg} holds no rows after ${after}`)

        const chunkPieces = new Map<string, Uint8Array[]>()
        const gatePieces = new Map<string, Uint8Array[]>()
        for (const columns of sql.exec(tables.pieces, String(low.id), String(high.id)).raw()) {
          const name = `${integer(columns[0])}:${text(columns[1])}`
          const target = integer(columns[2]) < 0 ? gatePieces : chunkPieces
          const parts = target.get(name) ?? []
          parts.push(bytes(columns[3]))
          target.set(name, parts)
        }

        const pack = encodePack(rows, { chunks: chunkPieces, gates: gatePieces })
        const name = `${initial.seg}-${index}`
        await packs.bucket.put(`${packs.prefix}/${name}`, pack.bytes)
        made.push({ at: pack.at, first: low.id, last: high.id, length: pack.length, name })
        after = high.id
      }

      this.ctx.storage.transactionSync(() => {
        for (const pack of made)
          sql.exec(
            statements.pack,
            String(pack.first),
            String(pack.last),
            String(initial.seg),
            pack.name,
            String(pack.at),
            String(pack.length),
          )
        sql.exec(statements.packed, String(initial.seg))
        for (const statement of tables.drop) sql.exec(statement)
      })
      const liveSegment = this.#loaded?.segments.find((item) => item.seg === segId)
      if (liveSegment) liveSegment.state = segmentStates.packed
    }

    async #expire(packs: Packs, segId: number) {
      const sql = this.ctx.storage.sql
      const names = this.ctx.storage.transactionSync(() => {
        sql.exec(statements.expired, String(segId))
        return [...sql.exec(statements.packsOf, String(segId)).raw()].map(
          (columns) => `${packs.prefix}/${text(columns[0])}`,
        )
      })
      const liveSegment = this.#loaded?.segments.find((item) => item.seg === segId)
      if (liveSegment) liveSegment.state = segmentStates.expired
      if (names.length > 0) await packs.bucket.delete(names)

      sql.exec(statements.forget, String(segId))
    }

    #durable(key: bigint): AgentTip | undefined {
      return this.#warm().tips.get(key)
    }

    #fenced(session: Contracts.GateSession): Contracts.GateHead {
      const tip = this.#tipNow(session)
      if (!tip) throw new Error('the session was never claimed')
      return tip.head
    }

    #ownerRow(key: bigint): Owner | undefined {
      const warm = this.#loaded?.owners.get(key)
      if (warm) return warm
      const row = this.ctx.storage.sql.exec(statements.session, signed(key)).raw().next()
      if (row.done) return undefined
      const id = row.value[0]
      if (typeof id !== 'string') throw new Error('a session id is not text')
      const owner = { epoch: integer(row.value[1]), id }
      this.#loaded?.owners.set(key, owner)
      return owner
    }

    async #settled(key: bigint) {
      await this.#pending.get(key)?.done
    }

    #warm(): Warm {
      if (!this.#loaded) {
        this.#loaded = load(this.ctx.storage, policy.tipsEvery)
        this.#maintain()
      }
      return this.#loaded
    }
  }

  return { Shard }
}

export declare namespace create {
  type Options = {
    messageBytes: number
    packs?:
      | {
          bucket(env: unknown): Bucket
          packBytes: number
          retainMs: number
          segmentMs: number
        }
      | undefined
    tipsEvery: number
    valueLimit?: number | undefined
    windowMs: number
  }

  type ReturnType = {
    Shard: new (
      ctx: DurableObjectState,
      env: unknown,
    ) => DurableObject<unknown> &
      Contracts.GateShard & {
        fetch(request: Request): Promise<Response>
        flush(): Contracts.GateFlushed
        maintained(): Promise<void>
        webSocketClose(socket: WebSocket, code: number, reason: string): void
        webSocketMessage(socket: WebSocket, message: ArrayBuffer | string): Promise<void>
      }
  }
}
