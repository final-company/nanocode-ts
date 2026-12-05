import type * as Contracts from '../../Contracts.ts'
import * as Sql from '../Sql.ts'
import type * as Blobs from './Blobs.ts'
import type * as Metadata from './Metadata.ts'

export type AttachedHand = {
  connection: string
  hand: string
}

export type BeginRequest = {
  child?: { info: string; turn: string } | undefined
  if_idle?: boolean | undefined
  reuse_epoch?: number | undefined
  scope: string
}

export type Begun =
  | {
      attached_hands?: AttachedHand[] | undefined
      child?: string | undefined
      child_notices?: ChildNotice[] | undefined
      epoch: number
      has_gates?: boolean | undefined
      has_legacy_log?: boolean | undefined
      has_subagent_events?: boolean | undefined
      kind: 'leased'
      marked?: boolean | undefined
      metadata: Record<string, string>
      migrated?: boolean | undefined
      migrating?: boolean | undefined
      pending_turns?: PendingTurn[] | undefined
      recorded?: boolean | undefined
      session_date?: string | undefined
      session_id: string
      sideband?: Sideband | undefined
      value_limit: number
    }
  | { kind: 'busy' }

export type CancelRequest = {
  request_id: string
  scope: string
}

export type CancelResult = {
  cancelled: boolean
  running: boolean
}

export type ChildNotice = {
  request_id: string
  session_id: string
  turn: Contracts.ChildTurn
}

export type DeliverEventsRequest = {
  epoch: number
  live?: Contracts.LoggedEvent[] | undefined
  published?: Contracts.LoggedEvent[] | undefined
  published_bytes?: number[] | undefined
  scope: string
}

export type ExportedGate = {
  body: Uint8Array
  check_word: string
  chunks: Uint8Array | null
  seq: number
}

export type ExportedGateLog = {
  gates: ExportedGate[]
  root: number
  session_id: string
  session_key: string
  spills: ExportedSpill[]
  templates: ExportedTemplate[]
}

export type ExportedSpill = {
  body: Uint8Array
  piece: number
  seq: number
}

export type ExportedTemplate = {
  body: Uint8Array
  digest: Uint8Array
}

export type HandExecuteRequest = {
  connection: string
  epoch: number
  id: number
  request: Contracts.RemoteRequest
  scope: string
}

export type HandExecuteResult =
  | Stale
  | { error: string; kind: 'refused' }
  | { kind: 'result'; value: unknown }

export type PendingTurn = {
  input: string
  request_id: string
  scope: string
}

export type PendingSteer = {
  created_at: number
  id: number
  prompt: string
  request_id: string
  scope: string
}

export type Sideband = {
  cancelled: string[]
  hand_version: number
  pending_steers: PendingSteer[]
  watched: boolean
}

export type Stale = { epoch: number; kind: 'stale' }

export type SteerRequest = {
  prompt: string
  request_id: string
  scope: string
}

export const epochKey = 'runner_epoch'

export const pendingTurnsTable =
  'CREATE TABLE IF NOT EXISTS pending_turns (scope TEXT NOT NULL, request_id TEXT NOT NULL, input TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (scope, request_id)) WITHOUT ROWID'

const boundKeys = [
  'claude_orchestration',
  'codex_calls',
  'codex_orchestration',
  'executor',
  'hand',
  'model',
  'model_provider',
  'payer',
  'run_config',
  'subagents',
] as const

export function bound(metadata: Metadata.Metadata, options: bound.Options): Record<string, string> {
  const values: Record<string, string> = {}
  const authority = metadata.get('authority')
  if (authority !== undefined) values.authority = authority
  for (const key of boundKeys) {
    const value = metadata.get(`${key}:${options.scope}`)
    if (value !== undefined) values[key] = value
  }
  return values
}

export declare namespace bound {
  type Options = { scope: string }
}

export function current(metadata: Metadata.Metadata): number {
  return Number(metadata.get(epochKey) ?? '0')
}

export function get(blobs: Blobs.Blobs, options: get.Options): get.ReturnType {
  return options.storage.transactionSync(() => {
    const epoch = current(options.metadata)
    if (epoch !== options.epoch) return { epoch, kind: 'stale' }
    return { bytes: blobs.get(options.key), kind: 'blob' }
  })
}

export declare namespace get {
  type Options = Request & { metadata: Metadata.Metadata; storage: Sql.Storage }
  type Request = { epoch: number; key: string }
  type ReturnType = Stale | { bytes: Uint8Array | null; kind: 'blob' }
}

export function put(blobs: Blobs.Blobs, options: put.Options): put.ReturnType {
  return options.storage.transactionSync(() => {
    const epoch = current(options.metadata)
    if (epoch !== options.epoch) return { epoch, kind: 'stale' }
    blobs.put(options.key, options.bytes)
    return { kind: 'stored' }
  })
}

export declare namespace put {
  type Options = Request & { metadata: Metadata.Metadata; storage: Sql.Storage }
  type Request = { bytes: Uint8Array; epoch: number; key: string }
  type ReturnType = Stale | { kind: 'stored' }
}

export type SqlError = {
  bytes?: number | undefined
  kind: 'error'
  max?: number | undefined
  message: string
  name: string
  query?: string | undefined
}

function toSqlError(error: unknown): SqlError {
  if (error instanceof Sql.TooLargeError) {
    return {
      bytes: error.bytes,
      kind: 'error',
      max: error.max,
      message: error.message,
      name: error.name,
      query: error.message,
    }
  }
  return {
    kind: 'error',
    message: error instanceof Error ? error.message : String(error),
    name: error instanceof Error ? error.name : 'Error',
  }
}

export function read(store: transaction.Store, options: read.Request): read.ReturnType {
  try {
    return {
      kind: 'rows',
      rows: store.transaction(options.kind, options.operation, options.statements, 'read'),
    }
  } catch (error) {
    return toSqlError(error)
  }
}

export declare namespace read {
  type Request = {
    kind: Contracts.SqlKind
    operation: string
    statements: Contracts.Statement[]
  }
  type ReturnType = SqlError | { kind: 'rows'; rows: Contracts.SqlValue[][][] }
}

/**
 * One transaction a read-only runtime is expected to issue, with the rows it answered. A shared
 * answer (a content-addressed template) serves every later identical read; the rest serve once.
 */
export type ReadAhead = {
  kind: Contracts.SqlKind
  rows: Contracts.SqlValue[][][]
  shared: boolean
  statements: Contracts.Statement[]
}

/**
 * The gate log reads nanocode's sole-writer open makes, one dependent round trip each, when a
 * read-only runtime opens a session: the gatelog format, the session records, the head with every
 * live gate, then the templates those gates name. Copied from nanocode's binary-row statements
 * (crates/core/gatelog/src/sqlite.rs, crates/core/durability/src/sql.rs); a statement nanocode
 * stops issuing only misses, and that read goes over sqlRead as before.
 */
const gateSql = {
  format: 'SELECT CAST(version AS TEXT) FROM nanocode_formats WHERE component = ?1',
  head: 'SELECT CAST(m.root AS TEXT), CAST(coalesce((SELECT g.id FROM mws_gate g WHERE g.id >= m.slot * CAST(?2 AS INTEGER) AND g.id < (m.slot + 1) * CAST(?2 AS INTEGER) ORDER BY g.id DESC LIMIT 1) - m.slot * CAST(?2 AS INTEGER), 0) AS TEXT), (SELECT substr(g.body, CAST(?3 AS INTEGER)) FROM mws_gate g WHERE g.id >= m.slot * CAST(?2 AS INTEGER) AND g.id < (m.slot + 1) * CAST(?2 AS INTEGER) ORDER BY g.id DESC LIMIT 1), m.id, CAST(m.slot AS TEXT) FROM mws_root m WHERE m.session = CAST(?1 AS INTEGER)',
  key: 'SELECT CAST(session AS TEXT) FROM mws_root WHERE id = ?1',
  live: 'SELECT CAST(g.id - m.slot * CAST(?2 AS INTEGER) AS TEXT), g.body FROM mws_root m CROSS JOIN mws_gate g WHERE m.session = CAST(?1 AS INTEGER) AND g.id >= m.slot * CAST(?2 AS INTEGER) + max(m.root, 1) AND g.id < (m.slot + 1) * CAST(?2 AS INTEGER) ORDER BY g.id',
  records:
    'SELECT digest, body FROM mws_template WHERE digest >= ?1 AND digest < ?2 ORDER BY digest',
  template: 'SELECT body FROM mws_template WHERE digest = ?1',
  templates:
    'SELECT digest, body FROM mws_template WHERE length(digest) = 32 ORDER BY digest LIMIT ?1',
} as const

const gateSpan = '4294967296'

const gateTail = '-8'

const readAheadTemplates = 16

function latin1(text: string): ArrayBuffer {
  return Uint8Array.from(text, (char) => char.charCodeAt(0)).buffer
}

/**
 * Runs the gate log reads of a read-only open in this one call, so they cost no round trip each.
 * A read that fails is left out (the runtime's own read then fails as it did), and templates are
 * bounded to the first readAheadTemplates rows. It reads what the runtime's reads would, plus the
 * session's mws_root row for its key, and writes nothing.
 */
export function readAhead(store: transaction.Store, options: readAhead.Options): ReadAhead[] {
  const tables = options.tables
  if (!['mws_gate', 'mws_root', 'mws_template', 'nanocode_formats'].every((t) => tables.has(t)))
    return []
  const found: ReadAhead[] = []
  const run = (statements: Contracts.Statement[]) => {
    try {
      return store.transaction('log', 'read_ahead', statements, 'read')
    } catch {
      return undefined
    }
  }
  const once = (statements: Contracts.Statement[]) => {
    const rows = run(statements)
    if (rows) found.push({ kind: 'log', rows, shared: false, statements })
  }
  once([[gateSql.format, 'gatelog']])
  once([[gateSql.records, latin1('\0nanocode-session\0'), latin1('\0nanocode-session\x01')]])
  const key = run([[gateSql.key, options.session_id]])?.[0]?.[0]?.[0]
  if (typeof key === 'string')
    once([
      [gateSql.head, key, gateSpan, gateTail],
      [gateSql.live, key, gateSpan],
    ])
  for (const [digest, body] of run([[gateSql.templates, readAheadTemplates]])?.[0] ?? [])
    found.push({
      kind: 'log',
      rows: [[[body ?? null]]],
      shared: true,
      statements: [[gateSql.template, digest ?? null]],
    })
  return found
}

export declare namespace readAhead {
  type Options = { session_id: string; tables: ReadonlySet<string> }
}

export function take(metadata: Metadata.Metadata): number {
  const epoch = current(metadata) + 1
  metadata.set(epochKey, String(epoch))
  return epoch
}

export function transaction(
  store: transaction.Store,
  options: transaction.Options,
): transaction.ReturnType {
  try {
    return store.storage.transactionSync(() => {
      const epoch = current(options.metadata)
      if (epoch !== options.epoch) return { epoch, kind: 'stale' }
      if (options.bind) {
        for (const [key, value] of Object.entries(options.bind)) {
          if (key.startsWith('hand:')) {
            if (value) options.metadata.set(key, value)
            else options.metadata.delete(key)
          } else {
            options.metadata.insert(key, value)
          }
        }
      }
      if (options.set_metadata) {
        for (const [key, value] of Object.entries(options.set_metadata))
          options.metadata.set(key, value)
      }
      return {
        kind: 'rows',
        rows: store.transaction(
          options.kind,
          options.operation,
          options.statements,
          options.access,
        ),
      }
    })
  } catch (error) {
    return toSqlError(error)
  }
}

export declare namespace transaction {
  type Options = Request & { metadata: Metadata.Metadata }
  type Request = {
    access?: Contracts.SqlAccess | undefined
    alarm_ms?: number | null | undefined
    bind?: Record<string, string> | undefined
    clear_pending_turn?: string | undefined
    epoch: number
    kind: Contracts.SqlKind
    operation: string
    session_id?: string | undefined
    set_metadata?: Record<string, string> | undefined
    statements: Contracts.Statement[]
  }
  type ReturnType =
    | SqlError
    | Stale
    | { kind: 'rows'; rows: Contracts.SqlValue[][][]; sideband?: Sideband | undefined }
  type Store = Pick<Sql.Host, 'storage'> & {
    transaction(
      kind: Contracts.SqlKind,
      operation: string,
      statements: Contracts.Statement[],
      access?: Contracts.SqlAccess,
    ): Contracts.SqlValue[][][]
  }
}
