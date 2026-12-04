import { DurableObject } from 'cloudflare:workers'
import type * as Contracts from '../../Contracts.ts'
import * as Sql from '../Sql.ts'

const cellsPrefix = new TextEncoder().encode('\0nanocode-cells\0')

const checkBytes = 8

const emptyBody = new Uint8Array()

const encoder = new TextEncoder()

const hashBytes = 32

const i64TextMax = '-9223372036854775808'.length

const sqliteRowOverhead = 256

const snapshotPrefix = new TextEncoder().encode('\0nanocode-snapshot\0')

const varintLow = 0x7f

const varintMore = 0x80

const coreSchema = [
  'CREATE TABLE IF NOT EXISTS mws_head (session INTEGER PRIMARY KEY, epoch INTEGER NOT NULL, root INTEGER NOT NULL, id TEXT NOT NULL) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS mws_gate (session INTEGER NOT NULL, seq INTEGER NOT NULL, check_word INTEGER NOT NULL, body BLOB NOT NULL, chunks BLOB, PRIMARY KEY (session, seq)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS mws_template (digest BLOB PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID',
] as const

const spillSchema =
  'CREATE TABLE IF NOT EXISTS mws_spill (session INTEGER NOT NULL, seq INTEGER NOT NULL, piece INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY (session, seq, piece)) WITHOUT ROWID'

const templateSpillSchema =
  'CREATE TABLE IF NOT EXISTS mws_template_spill (digest BLOB NOT NULL, piece INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY (digest, piece)) WITHOUT ROWID'

const spilledTemplateMarker = new Uint8Array([0, 0x6e, 0x63, 0x74, 0x73, 0x70, 0x69, 0x6c])

const sqlText = {
  bumpEpoch: 'UPDATE mws_head SET epoch = epoch + 1 WHERE session = CAST(?1 AS INTEGER)',
  chunked:
    'SELECT CAST(seq AS TEXT), chunks FROM mws_gate WHERE session = CAST(?1 AS INTEGER) AND seq IN (SELECT value FROM json_each(?2)) AND chunks IS NOT NULL ORDER BY seq',
  counts:
    'SELECT (SELECT count(*) FROM mws_head), (SELECT count(*) FROM mws_gate), (SELECT count(*) FROM mws_template WHERE substr(digest, 1, length(?1)) = ?1), (SELECT count(*) FROM mws_template)',
  countsForSession:
    'SELECT (SELECT count(*) FROM mws_head WHERE session = CAST(?1 AS INTEGER)), (SELECT count(*) FROM mws_gate WHERE session = CAST(?1 AS INTEGER)), (SELECT count(*) FROM mws_template WHERE digest = ?2), (SELECT count(*) FROM mws_template WHERE digest IN (?2, ?3))',
  deleteSessionGates: 'DELETE FROM mws_gate WHERE session = CAST(?1 AS INTEGER)',
  deleteSessionHead: 'DELETE FROM mws_head WHERE session = CAST(?1 AS INTEGER)',
  deleteSessionSpills: 'DELETE FROM mws_spill WHERE session = CAST(?1 AS INTEGER)',
  deleteTemplate: 'DELETE FROM mws_template WHERE digest = ?1',
  deleteTemplateSpill: 'DELETE FROM mws_template_spill WHERE digest = ?1',
  findSessionById: 'SELECT CAST(session AS TEXT) FROM mws_head WHERE id = ?1 LIMIT 1',
  importGate:
    'INSERT OR IGNORE INTO mws_gate (session, seq, check_word, body, chunks) VALUES (CAST(?1 AS INTEGER), CAST(?2 AS INTEGER), CAST(?3 AS INTEGER), ?4, ?5)',
  importHead:
    'INSERT OR IGNORE INTO mws_head (session, epoch, root, id) VALUES (CAST(?1 AS INTEGER), 1, CAST(?2 AS INTEGER), ?3)',
  importSpill:
    'INSERT OR IGNORE INTO mws_spill (session, seq, piece, body) VALUES (CAST(?1 AS INTEGER), CAST(?2 AS INTEGER), CAST(?3 AS INTEGER), ?4)',
  insertGate:
    'INSERT INTO mws_gate (session, seq, check_word, body, chunks) VALUES (CAST(?1 AS INTEGER), CAST(?2 AS INTEGER), CAST(?3 AS INTEGER), ?4, ?5)',
  insertHead:
    'INSERT INTO mws_head (session, epoch, root, id) VALUES (CAST(?1 AS INTEGER), 1, 0, ?2)',
  insertSpill:
    'INSERT INTO mws_spill (session, seq, piece, body) VALUES (CAST(?1 AS INTEGER), CAST(?2 AS INTEGER), CAST(?3 AS INTEGER), ?4)',
  insertTemplateSpill:
    'INSERT INTO mws_template_spill (digest, piece, body) VALUES (?1, CAST(?2 AS INTEGER), ?3)',
  liveAfter:
    'SELECT CAST(seq AS TEXT), body FROM mws_gate WHERE session = CAST(?1 AS INTEGER) AND seq >= CAST(?2 AS INTEGER) AND seq <= CAST(?3 AS INTEGER) ORDER BY seq',
  putTemplate:
    'INSERT INTO mws_template (digest, body) VALUES (?1, ?2) ON CONFLICT (digest) DO NOTHING',
  readGateSpill:
    'SELECT CAST(seq AS TEXT), body FROM mws_spill WHERE session = CAST(?1 AS INTEGER) AND seq IN (SELECT value FROM json_each(?2)) AND piece < 0 ORDER BY seq, piece',
  readHead:
    'SELECT CAST(h.epoch AS TEXT), CAST(coalesce(g.seq, 0) AS TEXT), CAST(h.root AS TEXT), CAST(g.check_word AS TEXT), h.id FROM mws_head h LEFT JOIN (SELECT seq, check_word FROM mws_gate WHERE session = CAST(?1 AS INTEGER) ORDER BY seq DESC LIMIT 1) g WHERE h.session = CAST(?1 AS INTEGER)',
  readSpill:
    'SELECT CAST(seq AS TEXT), body FROM mws_spill WHERE session = CAST(?1 AS INTEGER) AND seq IN (SELECT value FROM json_each(?2)) AND piece >= 0 ORDER BY seq, piece',
  readTables:
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('mws_head', 'mws_spill', 'mws_template_spill')",
  readTemplate: 'SELECT body FROM mws_template WHERE digest = ?1',
  readTemplateSpill: 'SELECT body FROM mws_template_spill WHERE digest = ?1 ORDER BY piece',
  updateRoot: 'UPDATE mws_head SET root = CAST(?2 AS INTEGER) WHERE session = CAST(?1 AS INTEGER)',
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

export type Opened = {
  check: bigint | null
  claimed: Contracts.GateHead
  live: Contracts.GateLive | null
  snapshot: Uint8Array | null
}

export type PutSnapshot = {
  body: Uint8Array
  epoch?: number | undefined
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
  forget(session: Contracts.GateSession): void | Promise<void>
  forgetById(id: string): void | Promise<void>
  importSession(request: ImportSession): ImportedSession | Promise<ImportedSession>
  liveAfter(request: LiveAfter): Contracts.GateLive | Promise<Contracts.GateLive>
  open(session: Contracts.GateSession): Opened | Promise<Opened>
  putSnapshot(request: PutSnapshot): boolean | Promise<boolean>
  snapshot(session: Contracts.GateSession): Uint8Array | null | Promise<Uint8Array | null>
  stats(session?: Contracts.GateSession): Stats | Promise<Stats>
  statsById(id: string): Stats | Promise<Stats>
}

export type Store = DurableObject<unknown> & Client

type HeadRow = {
  check: bigint | null
  epoch: number
  id: string
  last: number
  root: number
}

type Offset = { offset: number }

function signed(value: bigint): string {
  return BigInt.asIntN(64, value).toString()
}

function unsigned(value: unknown): bigint {
  if (typeof value !== 'string') throw new Error('a gate store check holds no integer text')
  return BigInt.asUintN(64, BigInt(value))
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
  return {
    check: row[3] === null ? null : unsigned(row[3]),
    epoch: integer(row[0]),
    id,
    last: integer(row[1]),
    root: integer(row[2]),
  }
}

function snapshotKey(id: string): Uint8Array {
  return concat([snapshotPrefix, encoder.encode(id)])
}

function gateHead(row: HeadRow): Contracts.GateHead {
  return { epoch: row.epoch, last: row.last, root: row.root }
}

function cellsKey(id: string): Uint8Array {
  const idBytes = encoder.encode(id)
  const out = new Uint8Array(cellsPrefix.length + idBytes.length)
  out.set(cellsPrefix, 0)
  out.set(idBytes, cellsPrefix.length)
  return out
}

export function create(options: create.Options = {}): create.ReturnType {
  const valueLimit = positive(options.valueLimit ?? Sql.valueLimitBytes, 'valueLimit')

  class GateStore extends DurableObject<unknown> implements Client {
    #awakeMs = 0
    #hasSpill: boolean | undefined
    #hasTemplateSpill: boolean | undefined
    #initialized: boolean | undefined
    #rpcCalls = 0

    constructor(ctx: DurableObjectState, env: unknown) {
      super(ctx, env)
    }

    async append(request: Contracts.GateAppend): Promise<Contracts.GateAppended> {
      return this.#metered(() => {
        const key = checked(request.session)
        if (!this.#ready(false)) throw new Error('the session was never claimed')

        const check = gateCheck(request.gate)
        const fixed = i64TextMax * 3 + sqliteRowOverhead
        const room = valueLimit - fixed
        const gateSpilled = fixed + request.gate.length > valueLimit
        const inlineGate = gateSpilled ? 0 : request.gate.length
        const chunksSpilled =
          request.chunks.length > 0 && fixed + inlineGate + request.chunks.length > valueLimit
        if ((gateSpilled || chunksSpilled) && room <= 0)
          throw new Error(
            `the host's ${valueLimit}-byte row limit leaves no room for a spilled piece`,
          )

        let createdSpill = false
        const result = this.ctx.storage.transactionSync((): Contracts.GateAppended => {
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
          const inlineBody = gateSpilled ? blob(emptyBody) : blob(request.gate)
          const inlineChunks =
            request.chunks.length === 0 || chunksSpilled ? null : blob(request.chunks)
          this.ctx.storage.sql.exec(
            sqlText.insertGate,
            signed(key),
            String(request.seq),
            signed(check),
            inlineBody,
            inlineChunks,
          )
          if (gateSpilled || chunksSpilled) {
            if (!this.#hasSpill) {
              this.ctx.storage.sql.exec(spillSchema)
              createdSpill = true
            }
            if (gateSpilled) {
              const count = Math.ceil(request.gate.length / room)
              for (let index = 0; index < count; index++) {
                const slice = request.gate.subarray(index * room, (index + 1) * room)
                this.ctx.storage.sql.exec(
                  sqlText.insertSpill,
                  signed(key),
                  String(request.seq),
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
                  signed(key),
                  String(request.seq),
                  String(piece),
                  blob(slice),
                )
              }
            }
          }
          if (nextRoot !== current.root)
            this.ctx.storage.sql.exec(sqlText.updateRoot, signed(key), String(nextRoot))
          return {
            head: { epoch: current.epoch, last: request.seq, root: nextRoot },
            status: 'committed',
          }
        })
        if (createdSpill) this.#hasSpill = true
        return result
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
        const packed = new Map<number, Uint8Array[]>()
        for (const columns of this.ctx.storage.sql
          .exec(sqlText.chunked, signed(key), wanted)
          .raw()) {
          const seq = integer(columns[0])
          const list = packed.get(seq) ?? []
          list.push(bytes(columns[1]))
          packed.set(seq, list)
        }
        if (this.#hasSpill) {
          for (const columns of this.ctx.storage.sql
            .exec(sqlText.readSpill, signed(key), wanted)
            .raw()) {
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
      return this.#metered(() => {
        const flags = { core: false }
        const result = this.ctx.storage.transactionSync(() => gateHead(this.#claim(session, flags)))
        this.#applyFlags(flags)
        return result
      })
    }

    async destroy(): Promise<void> {
      this.#initialized = false
      this.#hasSpill = false
      this.#hasTemplateSpill = false
      this.#rpcCalls = 0
      this.#awakeMs = 0
      await this.ctx.storage.deleteAll()
    }

    forget(session: Contracts.GateSession): void {
      this.#metered(() => {
        const key = checked(session)
        if (!this.#ready(false)) return

        this.ctx.storage.transactionSync(() => {
          const current = this.#head(key)
          if (!current) return
          if (current.id !== session.id) throw collides(session)
          this.#forgetKey(key, session.id)
        })
      })
    }

    forgetById(id: string): void {
      this.#metered(() => {
        if (!id || !this.#ready(false)) return
        this.ctx.storage.transactionSync(() => {
          const found = this.ctx.storage.sql.exec(sqlText.findSessionById, id).raw().next()
          if (found.done) return
          this.#forgetKey(unsigned(found.value[0]), id)
        })
      })
    }

    importSession(request: ImportSession): ImportedSession {
      return this.#metered(() => {
        const flags = { core: false, spill: false, templateSpill: false }
        const result = this.ctx.storage.transactionSync((): ImportedSession => {
          const key = checked(request.session)
          this.#ensureCore(flags)
          const existing = this.#head(key)
          if (existing && existing.id !== request.session.id) throw collides(request.session)

          const targetLast =
            request.gates.length === 0 ? 0 : request.gates[request.gates.length - 1]!.seq
          if (existing && (existing.last > 0 || targetLast === 0))
            return { check: existing.check, head: gateHead(existing), imported: false }

          this.ctx.storage.sql.exec(
            sqlText.importHead,
            signed(key),
            String(request.root),
            request.session.id,
          )
          if (existing && request.root > existing.root)
            this.ctx.storage.sql.exec(sqlText.updateRoot, signed(key), String(request.root))
          const fixed = i64TextMax * 3 + sqliteRowOverhead
          const room = valueLimit - fixed
          for (const gate of request.gates) {
            const gateSpilled = fixed + gate.body.length > valueLimit
            const inlineGate = gateSpilled ? 0 : gate.body.length
            const chunks = gate.chunks ?? emptyBody
            const chunksSpilled =
              chunks.length > 0 && fixed + inlineGate + chunks.length > valueLimit
            if ((gateSpilled || chunksSpilled) && room <= 0)
              throw new Error(
                `the host's ${valueLimit}-byte row limit leaves no room for a spilled piece`,
              )
            this.ctx.storage.sql.exec(
              sqlText.importGate,
              signed(key),
              String(gate.seq),
              gate.check_word,
              blob(gateSpilled ? emptyBody : gate.body),
              chunks.length === 0 || chunksSpilled ? null : blob(chunks),
            )
            if (gateSpilled || chunksSpilled) {
              if (!this.#hasSpill && !flags.spill) {
                this.ctx.storage.sql.exec(spillSchema)
                flags.spill = true
              }
              if (gateSpilled) {
                const count = Math.ceil(gate.body.length / room)
                for (let index = 0; index < count; index++) {
                  const slice = gate.body.subarray(index * room, (index + 1) * room)
                  this.ctx.storage.sql.exec(
                    sqlText.importSpill,
                    signed(key),
                    String(gate.seq),
                    String(index - count),
                    blob(slice),
                  )
                }
              }
              if (chunksSpilled) {
                for (let piece = 0; piece * room < chunks.length; piece++) {
                  const slice = chunks.subarray(piece * room, (piece + 1) * room)
                  this.ctx.storage.sql.exec(
                    sqlText.importSpill,
                    signed(key),
                    String(gate.seq),
                    String(piece),
                    blob(slice),
                  )
                }
              }
            }
          }
          if (request.spills.length > 0) {
            if (!this.#hasSpill && !flags.spill) {
              this.ctx.storage.sql.exec(spillSchema)
              flags.spill = true
            }
            for (const spill of request.spills) {
              this.ctx.storage.sql.exec(
                sqlText.importSpill,
                signed(key),
                String(spill.seq),
                String(spill.piece),
                blob(spill.body),
              )
            }
          }
          for (const template of request.templates) {
            const upsert =
              hasPrefix(template.digest, snapshotPrefix) || hasPrefix(template.digest, cellsPrefix)
            this.#writeTemplate(template.digest, template.body, upsert, flags)
          }
          const after = this.#head(key)!
          return { check: after.check, head: gateHead(after), imported: true }
        })
        this.#applyFlags(flags)
        return result
      })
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
      return this.#metered(() => {
        const flags = { core: false }
        const result = this.ctx.storage.transactionSync((): Opened => {
          const key = checked(session)
          this.#ensureCore(flags)
          const current = this.#head(key)
          if (current && current.id !== session.id) throw collides(session)

          const live = current ? this.#live(key, current, { after: 0, session }) : null
          const snapshot = current ? this.#template(snapshotKey(session.id)) : null
          const claimed = this.#claim(session, flags)
          return { check: claimed.check, claimed: gateHead(claimed), live, snapshot }
        })
        this.#applyFlags(flags)
        return result
      })
    }

    putSnapshot(request: PutSnapshot): boolean {
      return this.#metered(() => {
        const key = checked(request.session)
        if (!this.#ready(false)) return false

        const flags = { core: false, spill: false, templateSpill: false }
        const result = this.ctx.storage.transactionSync(() => {
          const current = this.#head(key)
          if (!current) return false
          if (current.id !== request.session.id) throw collides(request.session)
          if (request.epoch !== undefined && current.epoch !== request.epoch) return false

          this.#writeTemplate(snapshotKey(request.session.id), request.body, true, flags)
          return true
        })
        this.#applyFlags(flags)
        return result
      })
    }

    putTemplate(request: Contracts.GateTemplate): void {
      this.#metered(() => {
        const flags = { core: false, spill: false, templateSpill: false }
        this.ctx.storage.transactionSync(() => {
          this.#ensureCore(flags)
          const mutable =
            hasPrefix(request.digest, snapshotPrefix) || hasPrefix(request.digest, cellsPrefix)
          if (request.session !== undefined) {
            const key = checked(request.session)
            const current = this.#head(key)
            if (!current) throw new Error('the session was never claimed')
            if (current.id !== request.session.id) throw collides(request.session)
            if (request.epoch !== undefined && current.epoch !== request.epoch)
              throw new Error(
                `template write fenced: epoch ${request.epoch} !== current epoch ${current.epoch}`,
              )
          }
          this.#writeTemplate(request.digest, request.body, mutable, flags)
        })
        this.#applyFlags(flags)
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

    stats(session?: Contracts.GateSession): Stats {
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
      const row =
        session === undefined
          ? this.ctx.storage.sql.exec(sqlText.counts, blob(snapshotPrefix)).raw().next().value
          : this.ctx.storage.sql
              .exec(
                sqlText.countsForSession,
                signed(checked(session)),
                blob(snapshotKey(session.id)),
                blob(cellsKey(session.id)),
              )
              .raw()
              .next().value
      return {
        awake_ms: Math.round(this.#awakeMs * 1000) / 1000,
        database_bytes: this.ctx.storage.sql.databaseSize,
        gates: Number(row?.[1] ?? 0),
        heads: Number(row?.[0] ?? 0),
        rpc_calls: this.#rpcCalls,
        snapshots: Number(row?.[2] ?? 0),
        templates: Number(row?.[3] ?? 0),
      }
    }

    statsById(id: string): Stats {
      const initialized = this.#ready(false)
      if (!initialized) return this.stats()
      const found = this.ctx.storage.sql.exec(sqlText.findSessionById, id).raw().next()
      if (found.done) {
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
      return this.stats({ id, key: unsigned(found.value[0]) })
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

    #applyFlags(flags: { core?: boolean; spill?: boolean; templateSpill?: boolean }): void {
      if (flags.core) {
        this.#initialized = true
        this.#hasSpill = this.#hasSpill ?? false
        this.#hasTemplateSpill = this.#hasTemplateSpill ?? false
      }
      if (flags.spill) this.#hasSpill = true
      if (flags.templateSpill) this.#hasTemplateSpill = true
    }

    #claim(session: Contracts.GateSession, flags: { core?: boolean }): HeadRow {
      const key = checked(session)
      this.#ensureCore(flags)
      const current = this.#head(key)
      if (!current) {
        this.ctx.storage.sql.exec(sqlText.insertHead, signed(key), session.id)
        return { check: null, epoch: 1, id: session.id, last: 0, root: 0 }
      }
      if (current.id !== session.id) throw collides(session)

      this.ctx.storage.sql.exec(sqlText.bumpEpoch, signed(key))
      return { ...current, epoch: current.epoch + 1 }
    }

    #ensureCore(flags: { core?: boolean }): void {
      if (this.#initialized || flags.core) return
      if (this.#ready(false)) return
      for (const statement of coreSchema) this.ctx.storage.sql.exec(statement)
      flags.core = true
    }

    #forgetKey(key: bigint, id: string): void {
      this.ctx.storage.sql.exec(sqlText.deleteSessionGates, signed(key))
      if (this.#hasSpill) this.ctx.storage.sql.exec(sqlText.deleteSessionSpills, signed(key))
      this.ctx.storage.sql.exec(sqlText.deleteSessionHead, signed(key))
      for (const digest of [snapshotKey(id), cellsKey(id)]) {
        this.ctx.storage.sql.exec(sqlText.deleteTemplate, blob(digest))
        if (this.#hasTemplateSpill)
          this.ctx.storage.sql.exec(sqlText.deleteTemplateSpill, blob(digest))
      }
    }

    #head(key: bigint): HeadRow | undefined {
      const found = this.ctx.storage.sql.exec(sqlText.readHead, signed(key)).raw().next()
      if (found.done) return undefined
      return parseHead(found.value)
    }

    #live(key: bigint, current: HeadRow, range: LiveAfter): Contracts.GateLive {
      const head = gateHead(current)
      if (head.last === 0) return { gates: [], head }

      const start = Math.max(head.root === 0 ? 1 : head.root, range.after + 1)
      const last = range.until === undefined ? head.last : Math.min(head.last, range.until)
      if (start > last) return { gates: [], head }

      const gates: Uint8Array[] = []
      const spilled: { index: number; seq: number }[] = []
      let expected = start
      for (const columns of this.ctx.storage.sql
        .exec(sqlText.liveAfter, signed(key), String(start), String(last))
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
          .exec(sqlText.readGateSpill, signed(key), wanted)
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
        this.#hasTemplateSpill = tables.has('mws_template_spill')
        return true
      }
      if (!write) return false
      const flags = { core: false }
      this.ctx.storage.transactionSync(() => this.#ensureCore(flags))
      this.#applyFlags(flags)
      return true
    }

    #template(digest: Uint8Array): Uint8Array | null {
      const rows = [...this.ctx.storage.sql.exec(sqlText.readTemplate, blob(digest)).raw()]
      if (rows.length > 1) throw new Error('mws_template answered more than one row')
      if (!rows[0]) return null
      const raw = bytes(rows[0][0])
      if (!equal(raw, spilledTemplateMarker) || !this.#hasTemplateSpill) return raw
      const parts: Uint8Array[] = []
      for (const row of this.ctx.storage.sql.exec(sqlText.readTemplateSpill, blob(digest)).raw()) {
        parts.push(bytes(row[0]))
      }
      return parts.length > 0 ? concat(parts) : raw
    }

    #writeTemplate(
      digest: Uint8Array,
      body: Uint8Array,
      upsert: boolean,
      flags: { templateSpill?: boolean },
    ): void {
      const overhead = digest.length + i64TextMax + sqliteRowOverhead
      const room = valueLimit - overhead
      if (overhead + body.length <= valueLimit && !equal(body, spilledTemplateMarker)) {
        this.ctx.storage.sql.exec(
          upsert ? sqlText.upsertTemplate : sqlText.putTemplate,
          blob(digest),
          blob(body),
        )
        if (upsert && (this.#hasTemplateSpill || flags.templateSpill))
          this.ctx.storage.sql.exec(sqlText.deleteTemplateSpill, blob(digest))
        return
      }
      if (room <= 0)
        throw new Error(
          `the host's ${valueLimit}-byte row limit leaves no room for a spilled template`,
        )
      if (!upsert) {
        const existing = this.ctx.storage.sql.exec(sqlText.readTemplate, blob(digest)).raw().next()
        if (!existing.done) return
      }
      if (!this.#hasTemplateSpill && !flags.templateSpill) {
        this.ctx.storage.sql.exec(templateSpillSchema)
        flags.templateSpill = true
      }
      this.ctx.storage.sql.exec(sqlText.deleteTemplateSpill, blob(digest))
      this.ctx.storage.sql.exec(sqlText.upsertTemplate, blob(digest), blob(spilledTemplateMarker))
      for (let piece = 0; piece * room < body.length; piece++) {
        const slice = body.subarray(piece * room, (piece + 1) * room)
        this.ctx.storage.sql.exec(
          sqlText.insertTemplateSpill,
          blob(digest),
          String(piece),
          blob(slice),
        )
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
