import type * as Contracts from '../../Contracts.ts'
import * as Sql from '../Sql.ts'
import type * as Blobs from './Blobs.ts'
import type * as Metadata from './Metadata.ts'

export type AttachedHand = {
  connection: string
  hand: string
}

export type BeginRequest = {
  reuse_epoch?: number | undefined
  scope: string
}

export type Begun =
  | {
      attached_hands?: AttachedHand[] | undefined
      epoch: number
      has_gates?: boolean | undefined
      has_legacy_log?: boolean | undefined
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
  'codex_orchestration',
  'executor',
  'model',
  'model_provider',
  'payer',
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
        for (const [key, value] of Object.entries(options.bind)) options.metadata.insert(key, value)
      }
      return {
        kind: 'rows',
        rows: store.transaction(options.kind, options.operation, options.statements, options.access),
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
