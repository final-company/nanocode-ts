import { DurableObject } from 'cloudflare:workers'
import type * as Contracts from '../../Contracts.ts'
import * as Sql from '../Sql.ts'

const cellsPrefix = new TextEncoder().encode('\0nanocode-cells\0')

const checkBytes = 8

const emptyBody = new Uint8Array()

const encoder = new TextEncoder()

const decoder = new TextDecoder()

const hashBytes = 32

const i64TextMax = '-9223372036854775808'.length

const readAheadTemplates = 32

const slotSpan = 4_294_967_296n

const snapshotPrefix = new TextEncoder().encode('\0nanocode-snapshot\0')

const varintLow = 0x7f

const varintMore = 0x80

const coreSchema = [
  'CREATE TABLE IF NOT EXISTS mws_head (session INTEGER PRIMARY KEY, slot INTEGER NOT NULL, epoch INTEGER NOT NULL, root INTEGER NOT NULL, id TEXT NOT NULL, snapshot_seq INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS mws_gate (id INTEGER PRIMARY KEY, body BLOB NOT NULL, chunks BLOB)',
  'CREATE TABLE IF NOT EXISTS mws_template (digest BLOB PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID',
] as const

const spillSchema =
  'CREATE TABLE IF NOT EXISTS mws_spill (gate INTEGER NOT NULL, piece INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY (gate, piece)) WITHOUT ROWID'

const sqlText = {
  bumpEpoch: 'UPDATE mws_head SET epoch = epoch + 1 WHERE session = CAST(?1 AS INTEGER)',
  chunked:
    'SELECT CAST(id - CAST(?1 AS INTEGER) AS TEXT), chunks FROM mws_gate WHERE id IN (SELECT CAST(?1 AS INTEGER) + value FROM json_each(?2)) AND chunks IS NOT NULL ORDER BY id',
  counts:
    'SELECT (SELECT count(*) FROM mws_head), (SELECT count(*) FROM mws_gate), (SELECT count(*) FROM mws_template WHERE substr(digest, 1, length(?1)) = ?1), (SELECT count(*) FROM mws_template)',
  deleteSnapshotRow: 'DELETE FROM mws_template WHERE digest = ?1',
  deleteSnapshotRows: 'DELETE FROM mws_template WHERE digest >= ?1 AND digest < ?2',
  importGate:
    'INSERT OR IGNORE INTO mws_gate (id, body, chunks) VALUES (CAST(?1 AS INTEGER), ?2, ?3)',
  importHead:
    'INSERT OR IGNORE INTO mws_head (session, slot, epoch, root, id, snapshot_seq) VALUES (CAST(?1 AS INTEGER), CAST(?2 AS INTEGER), 1, CAST(?3 AS INTEGER), ?4, 0)',
  importSpill:
    'INSERT OR IGNORE INTO mws_spill (gate, piece, body) VALUES (CAST(?1 AS INTEGER), CAST(?2 AS INTEGER), ?3)',
  insertGate: 'INSERT INTO mws_gate (id, body, chunks) VALUES (CAST(?1 AS INTEGER), ?2, ?3)',
  insertHead:
    'INSERT INTO mws_head (session, slot, epoch, root, id, snapshot_seq) VALUES (CAST(?1 AS INTEGER), CAST(?2 AS INTEGER), 1, 0, ?3, 0)',
  insertSpill:
    'INSERT INTO mws_spill (gate, piece, body) VALUES (CAST(?1 AS INTEGER), CAST(?2 AS INTEGER), ?3)',
  liveAfter:
    'SELECT CAST(id - CAST(?1 AS INTEGER) AS TEXT), body FROM mws_gate WHERE id >= CAST(?2 AS INTEGER) AND id <= CAST(?3 AS INTEGER) ORDER BY id',
  maxSlot: 'SELECT CAST(coalesce(max(slot), 0) AS TEXT) FROM mws_head',
  putTemplate:
    'INSERT INTO mws_template (digest, body) VALUES (?1, ?2) ON CONFLICT (digest) DO NOTHING',
  readGateSpill:
    'SELECT CAST(gate - CAST(?1 AS INTEGER) AS TEXT), body FROM mws_spill WHERE gate IN (SELECT CAST(?1 AS INTEGER) + value FROM json_each(?2)) AND piece < 0 ORDER BY gate, piece',
  readHead:
    'SELECT CAST(h.epoch AS TEXT), CAST(coalesce(g.id - h.slot * 4294967296, 0) AS TEXT), CAST(h.root AS TEXT), CASE WHEN length(g.body) >= 8 THEN substr(g.body, -8) ELSE NULL END, h.id, CAST(h.slot AS TEXT), CAST(h.snapshot_seq AS TEXT) FROM mws_head h LEFT JOIN mws_gate g ON g.id = (SELECT g2.id FROM mws_gate g2 WHERE g2.id > h.slot * 4294967296 AND g2.id < (h.slot + 1) * 4294967296 ORDER BY g2.id DESC LIMIT 1) WHERE h.session = CAST(?1 AS INTEGER)',
  readLastGateSpillCheck:
    'SELECT substr(body, -8) FROM mws_spill WHERE gate = CAST(?1 AS INTEGER) AND piece < 0 ORDER BY piece DESC LIMIT 1',
  readHeadById: 'SELECT CAST(session AS TEXT) FROM mws_head WHERE id = ?1 LIMIT 1',
  readSnapshotRows:
    'SELECT digest, body FROM mws_template WHERE digest >= ?1 AND digest < ?2 ORDER BY digest',
  readSnapshotRowsAfter:
    'SELECT digest, body FROM mws_template WHERE digest > ?1 AND digest < ?2 ORDER BY digest',
  readSpill:
    'SELECT CAST(gate - CAST(?1 AS INTEGER) AS TEXT), body FROM mws_spill WHERE gate IN (SELECT CAST(?1 AS INTEGER) + value FROM json_each(?2)) AND piece >= 0 ORDER BY gate, piece',
  readTables:
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('mws_head', 'mws_spill')",
  readTemplate: 'SELECT body FROM mws_template WHERE digest = ?1',
  readTemplates:
    "SELECT digest, body FROM mws_template WHERE length(digest) = 32 AND substr(digest, 1, 1) != X'00' LIMIT ?1",
  updateRoot: 'UPDATE mws_head SET root = CAST(?2 AS INTEGER) WHERE session = CAST(?1 AS INTEGER)',
  updateSnapshotSeq:
    'UPDATE mws_head SET snapshot_seq = CAST(?2 AS INTEGER) WHERE session = CAST(?1 AS INTEGER)',
  upsertTemplate:
    'INSERT INTO mws_template (digest, body) VALUES (?1, ?2) ON CONFLICT (digest) DO UPDATE SET body = excluded.body',
} as const

export type ImportedSession = {
  check: bigint | null
  head: Contracts.GateHead
  imported: boolean
}

export type ImportSession = {
  gates: readonly {
    body: Uint8Array
    check_word: string
    chunks: Uint8Array | null
    seq: number
  }[]
  root: number
  session: Contracts.GateSession
  spills: readonly {
    body: Uint8Array
    piece: number
    seq: number
  }[]
  templates: readonly {
    body: Uint8Array
    digest: Uint8Array
  }[]
}

export type LiveAfter = {
  after: number
  session: Contracts.GateSession
  until?: number | undefined
}

export type SnapshotRow = {
  body: Uint8Array
  key: Uint8Array
}

export type TemplateRow = {
  body: Uint8Array
  digest: Uint8Array
}

export type Opened = {
  check: bigint | null
  claimed: Contracts.GateHead
  live: Contracts.GateLive | null
  live_after?: number | undefined
  snapshot: Uint8Array | null
  snapshot_rows?: SnapshotRow[] | undefined
  snapshot_rows_more?: boolean | undefined
  templates?: TemplateRow[] | undefined
}

export type PutSnapshot = {
  body: Uint8Array
  epoch?: number | undefined
  session: Contracts.GateSession
}

export type PutSnapshotRows = {
  cleared: boolean
  dropped: readonly Uint8Array[]
  epoch?: number | undefined
  head: Uint8Array
  rows: readonly SnapshotRow[]
  session: Contracts.GateSession
}

export type Stats = {
  awake_ms: number
  database_bytes: number
  gates: number
  heads: number
  rpc_calls: number
  snapshots: number
  templates: number
}

export type Client = Contracts.GateShard & {
  destroy(): void | Promise<void>
  importSession(request: ImportSession): ImportedSession | Promise<ImportedSession>
  liveAfter(request: LiveAfter): Contracts.GateLive | Promise<Contracts.GateLive>
  open(session: Contracts.GateSession): Opened | Promise<Opened>
  putSnapshot(request: PutSnapshot): boolean | Promise<boolean>
  putSnapshotRows(request: PutSnapshotRows): boolean | Promise<boolean>
  snapshot(session: Contracts.GateSession): Uint8Array | null | Promise<Uint8Array | null>
  snapshotRows(session: Contracts.GateSession): SnapshotRow[] | Promise<SnapshotRow[]>
  snapshotRowsPage(
    request: Contracts.GateSnapshotRowsPage,
  ): Contracts.GateSnapshotRowsPageResult | Promise<Contracts.GateSnapshotRowsPageResult>
  stageSnapshotRows(request: Contracts.GateStageSnapshotRows): boolean | Promise<boolean>
  stats(): Stats | Promise<Stats>
}

export type Store = DurableObject<unknown> & Client

type HeadRow = {
  check: bigint | null
  epoch: number
  id: string
  last: number
  root: number
  slot: bigint
  snapshotSeq: number
}

type Counts = {
  gates: number
  heads: number
  snapshots: number
  templates: number
}

type Offset = { offset: number }

function signed(value: bigint): string {
  return BigInt.asIntN(64, value).toString()
}

function integer(value: unknown): number {
  if (typeof value !== 'string') throw new Error('a gate store row holds no integer text')
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) throw new Error(`a gate store integer ${value} is not exact`)
  return parsed
}

function bytes(value: unknown): Uint8Array {
  if (!(value instanceof ArrayBuffer)) throw new Error('a gate store row holds no blob')
  return new Uint8Array(value)
}

function blob(value: Uint8Array): ArrayBuffer {
  if (value.byteOffset === 0 && value.byteLength === value.buffer.byteLength)
    return value.buffer as ArrayBuffer
  return value.slice().buffer
}

function checked(session: Contracts.GateSession): bigint {
  if (session.id === '') throw new Error('a gate session id cannot be empty')
  return BigInt.asUintN(64, session.key)
}

function collides(session: Contracts.GateSession): Error {
  return new Error(`session ${session.id} collides on key ${session.key}`)
}

function hasPrefix(value: Uint8Array, prefix: Uint8Array): boolean {
  if (value.length < prefix.length) return false
  for (let index = 0; index < prefix.length; index++)
    if (value[index] !== prefix[index]) return false
  return true
}

function equal(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false
  return true
}

function gateId(slot: bigint, seq: number): bigint {
  return slot * slotSpan + BigInt(seq)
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

function gateCheck(gate: Uint8Array): bigint {
  if (gate.length < checkBytes) throw new Error('a gate is shorter than its check')
  const view = new DataView(gate.buffer, gate.byteOffset + gate.length - checkBytes, checkBytes)
  return view.getBigUint64(0, true)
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

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function positive(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error(`${name} must be a positive integer`)
  return value
}

function parseHead(row: readonly unknown[]): HeadRow {
  const id = row[4]
  if (typeof id !== 'string') throw new Error('a gate store head holds no session id')
  let check: bigint | null = null
  if (row[3] !== null && row[3] !== undefined) {
    const tail = bytes(row[3])
    if (tail.length === 8) check = gateCheck(tail)
  }
  return {
    check,
    epoch: integer(row[0]),
    id,
    last: integer(row[1]),
    root: integer(row[2]),
    slot: BigInt(String(row[5])),
    snapshotSeq: integer(row[6]),
  }
}

function snapshotKey(id: string): Uint8Array {
  return concat([snapshotPrefix, encoder.encode(id)])
}

function snapshotRangeEnd(id: string): Uint8Array {
  const head = snapshotKey(id)
  const end = new Uint8Array(head.length + 1)
  end.set(head, 0)
  end[head.length] = 1
  return end
}

function snapshotHeadSessionId(digest: Uint8Array): string | null {
  if (!hasPrefix(digest, snapshotPrefix)) return null
  const tail = digest.subarray(snapshotPrefix.length)
  if (tail.length === 0) return null
  return decoder.decode(tail)
}

function gateHead(row: HeadRow): Contracts.GateHead {
  return { epoch: row.epoch, last: row.last, root: row.root }
}

export function create(options: create.Options = {}): create.ReturnType {
  const valueLimit = positive(options.valueLimit ?? Sql.valueLimitBytes, 'valueLimit')

  class GateStore extends DurableObject<unknown> implements Client {
    #awakeMs = 0
    #counts: Counts | null = null
    #hasSpill: boolean | undefined
    #heads = new Map<bigint, HeadRow>()
    #initialized: boolean | undefined
    #nextSlot: bigint | null = null
    #rpcCalls = 0

    constructor(ctx: DurableObjectState, env: unknown) {
      super(ctx, env)
    }

    async append(request: Contracts.GateAppend): Promise<Contracts.GateAppended> {
      return this.#metered(() => {
        const key = checked(request.session)
        if (!this.#ready(false)) throw new Error('the session was never claimed')

        const check = gateCheck(request.gate)
        const fixed = i64TextMax * 3
        const room = valueLimit - fixed
        const gateSpilled = fixed + request.gate.length > valueLimit
        const inlineGate = gateSpilled ? 0 : request.gate.length
        const chunksSpilled =
          request.chunks.length > 0 && fixed + inlineGate + request.chunks.length > valueLimit
        if ((gateSpilled || chunksSpilled) && room <= 0)
          throw new Error(
            `the host's ${valueLimit}-byte row limit leaves no room for a spilled piece`,
          )

        return this.#tx((): Contracts.GateAppended => {
          const current = this.#head(key)
          if (!current) throw new Error('the session was never claimed')
          if (current.id !== request.session.id) throw collides(request.session)

          if (
            request.epoch !== current.epoch ||
            request.head.epoch !== current.epoch ||
            request.head.last !== current.last ||
            request.seq !== current.last + 1
          )
            return { head: gateHead(current), status: 'fenced' }

          const nextRoot = request.compaction ? request.seq : current.root
          const rowId = gateId(current.slot, request.seq)
          const inlineBody = gateSpilled ? blob(emptyBody) : blob(request.gate)
          const inlineChunks =
            request.chunks.length === 0 || chunksSpilled ? null : blob(request.chunks)
          this.ctx.storage.sql.exec(sqlText.insertGate, String(rowId), inlineBody, inlineChunks)
          if (gateSpilled || chunksSpilled) {
            if (!this.#hasSpill) {
              this.ctx.storage.sql.exec(spillSchema)
              this.#hasSpill = true
            }
            if (gateSpilled) {
              const count = Math.ceil(request.gate.length / room)
              for (let index = 0; index < count; index++) {
                const slice = request.gate.subarray(index * room, (index + 1) * room)
                this.ctx.storage.sql.exec(
                  sqlText.insertSpill,
                  String(rowId),
                  String(index - count),
                  blob(slice),
                )
              }
            }
            if (chunksSpilled) {
              for (let piece = 0; piece * room < request.chunks.length; piece++) {
                const slice = request.chunks.subarray(piece * room, (piece + 1) * room)
                this.ctx.storage.sql.exec(
                  sqlText.insertSpill,
                  String(rowId),
                  String(piece),
                  blob(slice),
                )
              }
            }
          }
          if (nextRoot !== current.root)
            this.ctx.storage.sql.exec(sqlText.updateRoot, signed(key), String(nextRoot))
          this.#heads.set(key, {
            ...current,
            check,
            last: request.seq,
            root: nextRoot,
          })
          if (this.#counts !== null) this.#counts.gates++
          return {
            head: { epoch: current.epoch, last: request.seq, root: nextRoot },
            status: 'committed',
          }
        })
      })
    }

    chunks(request: Contracts.GateChunks): Uint8Array[] {
      return this.#metered(() => {
        if (request.keys.length === 0) return []
        if (!this.#ready(false)) throw new Error('a chunk row is missing')

        const key = checked(request.session)
        const current = this.#head(key)
        if (!current) throw new Error('a chunk row is missing')
        if (current.id !== request.session.id) throw collides(request.session)

        const seqs = [...new Set(request.keys.map((chunk) => chunk.seq))].sort((a, b) => a - b)
        const wanted = `[${seqs.join(',')}]`
        const base = String(current.slot * slotSpan)
        const packed = new Map<number, Uint8Array[]>()
        for (const columns of this.ctx.storage.sql.exec(sqlText.chunked, base, wanted).raw()) {
          const seq = integer(columns[0])
          const list = packed.get(seq) ?? []
          list.push(bytes(columns[1]))
          packed.set(seq, list)
        }
        if (this.#hasSpill) {
          for (const columns of this.ctx.storage.sql.exec(sqlText.readSpill, base, wanted).raw()) {
            const seq = integer(columns[0])
            const list = packed.get(seq) ?? []
            list.push(bytes(columns[1]))
            packed.set(seq, list)
          }
        }

        const framed = new Map<number, [Uint8Array, Uint8Array][]>()
        for (const [seq, parts] of packed) framed.set(seq, unpackChunks(concat(parts)))

        return request.keys.map((chunk) => {
          const found = framed.get(chunk.seq)?.[chunk.ord]
          if (!found) throw new Error('a chunk row is missing')
          if (!equal(found[0], chunk.hash)) throw new Error('a chunk row holds another hash')
          return found[1].slice()
        })
      })
    }

    claim(session: Contracts.GateSession): Contracts.GateHead {
      return this.#metered(() => this.#tx(() => gateHead(this.#claim(session))))
    }

    async destroy(): Promise<void> {
      this.#initialized = false
      this.#hasSpill = false
      this.#rpcCalls = 0
      this.#awakeMs = 0
      this.#heads.clear()
      this.#counts = null
      this.#nextSlot = null
      await this.ctx.storage.deleteAll()
    }

    importSession(request: ImportSession): ImportedSession {
      return this.#metered(() =>
        this.#tx((): ImportedSession => {
          const key = checked(request.session)
          this.#ensureCore()
          const existing = this.#head(key)
          if (existing && existing.id !== request.session.id) throw collides(request.session)

          const targetLast =
            request.gates.length === 0 ? 0 : request.gates[request.gates.length - 1]!.seq
          if (existing && existing.last >= targetLast && targetLast > 0)
            return { check: existing.check, head: gateHead(existing), imported: false }

          const slot = existing ? existing.slot : this.#allocSlot()
          this.ctx.storage.sql.exec(
            sqlText.importHead,
            signed(key),
            String(slot),
            String(request.root),
            request.session.id,
          )
          if (existing && request.root > existing.root)
            this.ctx.storage.sql.exec(sqlText.updateRoot, signed(key), String(request.root))
          for (const gate of request.gates) {
            this.ctx.storage.sql.exec(
              sqlText.importGate,
              String(gateId(slot, gate.seq)),
              blob(gate.body),
              gate.chunks === null ? null : blob(gate.chunks),
            )
          }
          if (request.spills.length > 0) {
            if (!this.#hasSpill) {
              this.ctx.storage.sql.exec(spillSchema)
              this.#hasSpill = true
            }
            for (const spill of request.spills) {
              this.ctx.storage.sql.exec(
                sqlText.importSpill,
                String(gateId(slot, spill.seq)),
                String(spill.piece),
                blob(spill.body),
              )
            }
          }
          for (const template of request.templates) {
            const statement =
              hasPrefix(template.digest, snapshotPrefix) || hasPrefix(template.digest, cellsPrefix)
                ? sqlText.upsertTemplate
                : sqlText.putTemplate
            this.ctx.storage.sql.exec(statement, blob(template.digest), blob(template.body))
          }
          this.#heads.delete(key)
          this.#counts = null
          const after = this.#head(key)!
          for (const template of request.templates) {
            if (snapshotHeadSessionId(template.digest) === request.session.id) {
              this.#recordSnapshotSeq(key, after)
            }
          }
          return { check: after.check, head: gateHead(after), imported: true }
        }),
      )
    }

    live(session: Contracts.GateSession): Contracts.GateLive {
      return this.liveAfter({ after: 0, session })
    }

    liveAfter(request: LiveAfter): Contracts.GateLive {
      return this.#metered(() => {
        const key = checked(request.session)
        if (!this.#ready(false)) throw new Error('the session was never claimed')

        const current = this.#head(key)
        if (!current) throw new Error('the session was never claimed')
        if (current.id !== request.session.id) throw collides(request.session)
        return this.#live(key, current, request)
      })
    }

    open(session: Contracts.GateSession): Opened {
      return this.#metered(() =>
        this.#tx((): Opened => {
          const key = checked(session)
          this.#ensureCore()
          const current = this.#head(key)
          if (current && current.id !== session.id) throw collides(session)

          let snapshot: Uint8Array | null = null
          let snapshotRows: SnapshotRow[] | undefined
          let snapshotRowsMore = false
          let templates: TemplateRow[] | undefined
          let liveAfter = 0
          let live: Contracts.GateLive | null = null
          if (current) {
            const page = this.#snapshotRowsPage(session.id, undefined, 12 * 1024 * 1024)
            if (page.rows.length > 0) {
              snapshotRows = page.rows
              snapshotRowsMore = !page.done
              if (page.rows[0]!.key.length === 0) snapshot = page.rows[0]!.body
            }
            if (
              snapshot !== null &&
              current.snapshotSeq > 0 &&
              current.snapshotSeq <= current.last
            ) {
              liveAfter = current.snapshotSeq
            }
            live = this.#live(key, current, { after: liveAfter, session })
            templates = this.#templates()
          }
          const claimed = this.#claim(session)
          return {
            check: claimed.check,
            claimed: gateHead(claimed),
            live,
            ...(liveAfter > 0 ? { live_after: liveAfter } : {}),
            snapshot,
            ...(snapshotRows ? { snapshot_rows: snapshotRows } : {}),
            ...(snapshotRowsMore ? { snapshot_rows_more: true } : {}),
            ...(templates && templates.length > 0 ? { templates } : {}),
          }
        }),
      )
    }

    putSnapshot(request: PutSnapshot): boolean {
      return this.#metered(() => {
        const key = checked(request.session)
        if (!this.#ready(false)) return false

        return this.#tx(() => {
          const current = this.#head(key)
          if (!current) return false
          if (current.id !== request.session.id) throw collides(request.session)
          if (request.epoch !== undefined && current.epoch !== request.epoch) return false

          this.ctx.storage.sql.exec(
            sqlText.upsertTemplate,
            blob(snapshotKey(request.session.id)),
            blob(request.body),
          )
          this.#recordSnapshotSeq(key, current)
          this.#counts = null
          return true
        })
      })
    }

    putSnapshotRows(request: PutSnapshotRows): boolean {
      return this.#metered(() => {
        const key = checked(request.session)
        if (!this.#ready(false)) return false

        return this.#tx(() => {
          const current = this.#head(key)
          if (!current) return false
          if (current.id !== request.session.id) throw collides(request.session)
          if (request.epoch !== undefined && current.epoch !== request.epoch) return false

          const headKey = snapshotKey(request.session.id)
          if (request.cleared) {
            const chunkStart = new Uint8Array(headKey.length + 1)
            chunkStart.set(headKey, 0)
            chunkStart[headKey.length] = 0
            this.ctx.storage.sql.exec(
              sqlText.deleteSnapshotRows,
              blob(chunkStart),
              blob(snapshotRangeEnd(request.session.id)),
            )
          }
          for (const suffix of request.dropped) {
            const full = new Uint8Array(headKey.length + suffix.length)
            full.set(headKey, 0)
            full.set(suffix, headKey.length)
            this.ctx.storage.sql.exec(sqlText.deleteSnapshotRow, blob(full))
          }
          this.ctx.storage.sql.exec(sqlText.upsertTemplate, blob(headKey), blob(request.head))
          for (const row of request.rows) {
            const full = new Uint8Array(headKey.length + row.key.length)
            full.set(headKey, 0)
            full.set(row.key, headKey.length)
            this.ctx.storage.sql.exec(sqlText.upsertTemplate, blob(full), blob(row.body))
          }
          this.#recordSnapshotSeq(key, current)
          this.#counts = null
          return true
        })
      })
    }

    stageSnapshotRows(request: Contracts.GateStageSnapshotRows): boolean {
      return this.#metered(() => {
        const key = checked(request.session)
        if (!this.#ready(false)) return false

        return this.#tx(() => {
          const current = this.#head(key)
          if (!current) return false
          if (current.id !== request.session.id) throw collides(request.session)
          if (request.epoch !== undefined && current.epoch !== request.epoch) return false

          const headKey = snapshotKey(request.session.id)
          if (request.cleared) {
            const chunkStart = new Uint8Array(headKey.length + 1)
            chunkStart.set(headKey, 0)
            chunkStart[headKey.length] = 0
            this.ctx.storage.sql.exec(
              sqlText.deleteSnapshotRows,
              blob(chunkStart),
              blob(snapshotRangeEnd(request.session.id)),
            )
          }
          for (const row of request.rows) {
            const full = new Uint8Array(headKey.length + row.key.length)
            full.set(headKey, 0)
            full.set(row.key, headKey.length)
            this.ctx.storage.sql.exec(sqlText.upsertTemplate, blob(full), blob(row.body))
          }
          this.#counts = null
          return true
        })
      })
    }

    putTemplate(request: Contracts.GateTemplate): void {
      this.#metered(() => {
        this.#tx(() => {
          this.#ensureCore()
          const statement =
            hasPrefix(request.digest, snapshotPrefix) || hasPrefix(request.digest, cellsPrefix)
              ? sqlText.upsertTemplate
              : sqlText.putTemplate
          this.ctx.storage.sql.exec(statement, blob(request.digest), blob(request.body))
          const snapSessionId = snapshotHeadSessionId(request.digest)
          if (snapSessionId !== null) {
            const headEntry = this.#headById(snapSessionId)
            if (headEntry) this.#recordSnapshotSeq(headEntry.key, headEntry.head)
          }
          this.#counts = null
        })
      })
    }

    snapshot(session: Contracts.GateSession): Uint8Array | null {
      return this.#metered(() => {
        const key = checked(session)
        if (!this.#ready(false)) return null

        const current = this.#head(key)
        if (!current) return null
        if (current.id !== session.id) throw collides(session)
        return this.#template(snapshotKey(session.id))
      })
    }

    snapshotRows(session: Contracts.GateSession): SnapshotRow[] {
      return this.#metered(() => {
        const key = checked(session)
        if (!this.#ready(false)) return []

        const current = this.#head(key)
        if (!current) return []
        if (current.id !== session.id) throw collides(session)
        return this.#snapshotRows(session.id)
      })
    }

    snapshotRowsPage(
      request: Contracts.GateSnapshotRowsPage,
    ): Contracts.GateSnapshotRowsPageResult {
      return this.#metered(() => {
        const key = checked(request.session)
        if (!this.#ready(false)) return { done: true, rows: [] }

        const current = this.#head(key)
        if (!current) return { done: true, rows: [] }
        if (current.id !== request.session.id) throw collides(request.session)
        return this.#snapshotRowsPage(
          request.session.id,
          request.after,
          request.maxBytes ?? 12 * 1024 * 1024,
        )
      })
    }

    stats(): Stats {
      const initialized = this.#ready(false)
      if (!initialized) {
        return {
          awake_ms: Math.round(this.#awakeMs * 1000) / 1000,
          database_bytes: this.ctx.storage.sql.databaseSize,
          gates: 0,
          heads: 0,
          rpc_calls: this.#rpcCalls,
          snapshots: 0,
          templates: 0,
        }
      }
      if (this.#counts === null) {
        const row = this.ctx.storage.sql
          .exec(sqlText.counts, blob(snapshotPrefix))
          .raw()
          .next().value
        this.#counts = {
          gates: Number(row?.[1] ?? 0),
          heads: Number(row?.[0] ?? 0),
          snapshots: Number(row?.[2] ?? 0),
          templates: Number(row?.[3] ?? 0),
        }
      }
      return {
        awake_ms: Math.round(this.#awakeMs * 1000) / 1000,
        database_bytes: this.ctx.storage.sql.databaseSize,
        gates: this.#counts.gates,
        heads: this.#counts.heads,
        rpc_calls: this.#rpcCalls,
        snapshots: this.#counts.snapshots,
        templates: this.#counts.templates,
      }
    }

    template(digest: Uint8Array): Uint8Array | null {
      return this.#metered(() => {
        if (!this.#ready(false)) return null
        return this.#template(digest)
      })
    }

    tip(session: Contracts.GateSession): Contracts.GateTip | null {
      return this.#metered(() => {
        const key = checked(session)
        if (!this.#ready(false)) return null

        const current = this.#head(key)
        if (!current) return null
        if (current.id !== session.id) throw collides(session)
        return { check: current.check, head: gateHead(current) }
      })
    }

    #allocSlot(): bigint {
      if (this.#nextSlot === null) {
        const row = this.ctx.storage.sql.exec(sqlText.maxSlot).raw().next().value
        this.#nextSlot = BigInt(String(row?.[0] ?? '0')) + 1n
      }
      const slot = this.#nextSlot
      this.#nextSlot = slot + 1n
      return slot
    }

    #claim(session: Contracts.GateSession): HeadRow {
      const key = checked(session)
      this.#ensureCore()
      const current = this.#head(key)
      if (!current) {
        const slot = this.#allocSlot()
        this.ctx.storage.sql.exec(sqlText.insertHead, signed(key), String(slot), session.id)
        const next: HeadRow = {
          check: null,
          epoch: 1,
          id: session.id,
          last: 0,
          root: 0,
          slot,
          snapshotSeq: 0,
        }
        this.#heads.set(key, next)
        this.#counts = null
        return next
      }
      if (current.id !== session.id) throw collides(session)

      this.ctx.storage.sql.exec(sqlText.bumpEpoch, signed(key))
      const next: HeadRow = { ...current, epoch: current.epoch + 1 }
      this.#heads.set(key, next)
      return next
    }

    #ensureCore(): void {
      if (this.#initialized) return
      if (this.#ready(false)) return
      for (const statement of coreSchema) this.ctx.storage.sql.exec(statement)
      this.#initialized = true
      this.#hasSpill = false
    }

    #head(key: bigint): HeadRow | undefined {
      const cached = this.#heads.get(key)
      if (cached !== undefined) return cached
      const found = this.ctx.storage.sql.exec(sqlText.readHead, signed(key)).raw().next()
      if (found.done) return undefined
      const parsed = parseHead(found.value)
      if (parsed.last > 0 && parsed.check === null && this.#hasSpill) {
        const spillRow = this.ctx.storage.sql
          .exec(sqlText.readLastGateSpillCheck, String(gateId(parsed.slot, parsed.last)))
          .raw()
          .next()
        if (!spillRow.done && spillRow.value[0] != null) {
          const tail = bytes(spillRow.value[0])
          if (tail.length === 8) parsed.check = gateCheck(tail)
        }
      }
      this.#heads.set(key, parsed)
      return parsed
    }

    #headById(id: string): { head: HeadRow; key: bigint } | undefined {
      for (const [key, head] of this.#heads) {
        if (head.id === id) return { head, key }
      }
      const found = this.ctx.storage.sql.exec(sqlText.readHeadById, id).raw().next()
      if (found.done) return undefined
      const key = BigInt.asUintN(64, BigInt(String(found.value[0])))
      const head = this.#head(key)
      return head ? { head, key } : undefined
    }

    #recordSnapshotSeq(key: bigint, current: HeadRow): void {
      if (current.last <= 0 || current.snapshotSeq === current.last) return
      this.ctx.storage.sql.exec(sqlText.updateSnapshotSeq, signed(key), String(current.last))
      this.#heads.set(key, { ...current, snapshotSeq: current.last })
    }

    #live(key: bigint, current: HeadRow, range: LiveAfter): Contracts.GateLive {
      void key
      const head = gateHead(current)
      if (head.last === 0) return { gates: [], head }

      const start = Math.max(head.root === 0 ? 1 : head.root, range.after + 1)
      const last = range.until === undefined ? head.last : Math.min(head.last, range.until)
      if (start > last) return { gates: [], head }

      const gates: Uint8Array[] = []
      const spilled: { index: number; seq: number }[] = []
      let expected = start
      const base = current.slot * slotSpan
      for (const columns of this.ctx.storage.sql
        .exec(
          sqlText.liveAfter,
          String(base),
          String(base + BigInt(start)),
          String(base + BigInt(last)),
        )
        .raw()) {
        const seq = integer(columns[0])
        if (seq !== expected) throw new Error(`the live gates skip from ${expected} to ${seq}`)
        const body = bytes(columns[1])
        if (body.length === 0) spilled.push({ index: gates.length, seq })
        gates.push(body)
        expected++
      }
      if (expected !== last + 1)
        throw new Error(`the live gates end at ${expected - 1} below ${last}`)

      if (spilled.length > 0) {
        if (!this.#hasSpill) throw new Error('a spilled gate row is missing')
        const wanted = `[${spilled.map((entry) => entry.seq).join(',')}]`
        const parts = new Map<number, Uint8Array[]>()
        for (const columns of this.ctx.storage.sql
          .exec(sqlText.readGateSpill, String(base), wanted)
          .raw()) {
          const seq = integer(columns[0])
          const list = parts.get(seq) ?? []
          list.push(bytes(columns[1]))
          parts.set(seq, list)
        }
        for (const entry of spilled) {
          const pieces = parts.get(entry.seq)
          if (!pieces || pieces.length === 0)
            throw new Error(`spilled gate ${entry.seq} is missing`)
          gates[entry.index] = concat(pieces)
        }
      }
      return { gates, head }
    }

    #metered<T>(operation: () => T): T {
      const started = performance.now()
      this.#rpcCalls++
      try {
        return operation()
      } finally {
        this.#awakeMs += performance.now() - started
      }
    }

    #ready(write: boolean): boolean {
      if (this.#initialized) return true
      const tables = new Set(
        [...this.ctx.storage.sql.exec(sqlText.readTables).raw()].map((row) => String(row[0])),
      )
      if (tables.has('mws_head')) {
        this.#initialized = true
        this.#hasSpill = tables.has('mws_spill')
        return true
      }
      if (!write) return false
      this.ctx.storage.transactionSync(() => this.#ensureCore())
      return true
    }

    #snapshotRows(id: string): SnapshotRow[] {
      const headKey = snapshotKey(id)
      const end = snapshotRangeEnd(id)
      const rows: SnapshotRow[] = []
      for (const columns of this.ctx.storage.sql
        .exec(sqlText.readSnapshotRows, blob(headKey), blob(end))
        .raw()) {
        const digest = bytes(columns[0])
        rows.push({
          body: bytes(columns[1]),
          key: digest.slice(headKey.length),
        })
      }
      return rows
    }

    #snapshotRowsPage(
      id: string,
      after: Uint8Array | undefined,
      maxBytes: number,
    ): { done: boolean; rows: SnapshotRow[] } {
      const headKey = snapshotKey(id)
      const end = snapshotRangeEnd(id)
      const rows: SnapshotRow[] = []
      let total = 0
      const cursor =
        after === undefined
          ? this.ctx.storage.sql.exec(sqlText.readSnapshotRows, blob(headKey), blob(end)).raw()
          : this.ctx.storage.sql
              .exec(sqlText.readSnapshotRowsAfter, blob(concat([headKey, after])), blob(end))
              .raw()
      for (const columns of cursor) {
        const digest = bytes(columns[0])
        const body = bytes(columns[1])
        const key = digest.slice(headKey.length)
        rows.push({ body, key })
        total += key.length + body.length
        if (total >= maxBytes) return { done: false, rows }
      }
      return { done: true, rows }
    }

    #template(digest: Uint8Array): Uint8Array | null {
      const rows = [...this.ctx.storage.sql.exec(sqlText.readTemplate, blob(digest)).raw()]
      if (rows.length > 1) throw new Error('mws_template answered more than one row')
      return rows[0] ? bytes(rows[0][0]) : null
    }

    #templates(): TemplateRow[] {
      const rows: TemplateRow[] = []
      for (const columns of this.ctx.storage.sql
        .exec(sqlText.readTemplates, readAheadTemplates)
        .raw()) {
        rows.push({ body: bytes(columns[1]), digest: bytes(columns[0]) })
      }
      return rows
    }

    #tx<T>(fn: () => T): T {
      try {
        return this.ctx.storage.transactionSync(fn)
      } catch (error) {
        this.#heads.clear()
        this.#counts = null
        this.#nextSlot = null
        throw error
      }
    }
  }

  return { GateStore }
}

export declare namespace create {
  type Options = {
    valueLimit?: number | undefined
  }

  type ReturnType = {
    GateStore: new (ctx: DurableObjectState, env: unknown) => Store
  }
}

export function shardHost(store: Contracts.GateShard): Contracts.GateShardHost {
  return {
    namespace: {
      getByName() {
        return store
      },
    },
    shards: 1,
  }
}

export function connect(
  binding: DurableObjectNamespace<Store>,
  options: connect.Options = {},
): connect.ReturnType {
  const shards = options.shards === undefined ? undefined : positive(options.shards, 'shards')
  return {
    get(sessionKey: string) {
      if (shards === undefined) return binding.get(binding.idFromName(sessionKey))
      let hash = 2166136261
      for (let index = 0; index < sessionKey.length; index++) {
        hash ^= sessionKey.charCodeAt(index)
        hash = Math.imul(hash, 16777619)
      }
      const shard = (hash >>> 0) % shards
      return binding.get(binding.idFromName(`shard:${shard}`))
    },
    shards,
  }
}

export declare namespace connect {
  type Options = {
    shards?: number | undefined
  }

  type ReturnType = {
    get(sessionKey: string): DurableObjectStub<Store>
    readonly shards: number | undefined
  }
}
