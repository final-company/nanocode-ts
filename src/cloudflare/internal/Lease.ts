import type * as Contracts from '../../Contracts.ts'
import type * as App from '../App.ts'
import type * as Sql from '../Sql.ts'
import type * as Blobs from './Blobs.ts'
import type * as Metadata from './Metadata.ts'

export type Beat = Stale | { cancels: string[]; kind: 'held'; watchers: boolean }

export type Begin = { scope: string; turn?: { descriptor: App.SessionDescriptor; input: unknown } }

export type Begun =
  | {
      epoch: number
      kind: 'leased'
      metadata: Record<string, string>
      recovery_ms: number
      session_id: string
      turn?: Turn
      value_limit: number
      watchers: boolean
    }
  | { kind: 'busy' }
  | { kind: 'refused' }

export type Cancelled = Cancel & { epoch: number; request_id: string }

export type Cancel = { dequeued?: boolean; turn: Contracts.TurnView | null }

export type End = { epoch: number; outcome: 'pending' | 'settled' }

export type Ended = Stale | { kind: 'ended' }

export type Held = { beat: number; epoch: number }

export type Lived = { epoch: number; events: Contracts.LoggedEvent[] }

export type Published = Lived & { bytes: number[] }

export type Stale = { epoch: number; kind: 'stale' }

export type Turn = { date?: string; descriptor: App.SessionDescriptor; opening: string }

export const epochKey = 'runner_epoch'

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

export function check(metadata: Metadata.Metadata, options: check.Options): Stale | undefined {
  const epoch = current(metadata)
  return epoch === options.epoch ? undefined : { epoch, kind: 'stale' }
}

export declare namespace check {
  type Options = { epoch: number }
}

export function current(metadata: Metadata.Metadata): number {
  return Number(metadata.get(epochKey) ?? '0')
}

export function due(held: Held, options: due.Options): number | undefined {
  const at = held.beat + options.delay
  return current(options.metadata) === held.epoch && options.now < at ? at : undefined
}

export declare namespace due {
  type Options = { delay: number; metadata: Metadata.Metadata; now: number }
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

export function take(metadata: Metadata.Metadata): number {
  const epoch = current(metadata) + 1
  metadata.set(epochKey, String(epoch))
  return epoch
}

export function transaction(
  store: transaction.Store,
  options: transaction.Options,
): transaction.ReturnType {
  return store.storage.transactionSync(() => {
    const epoch = current(options.metadata)
    if (epoch !== options.epoch) return { epoch, kind: 'stale' }
    return {
      kind: 'rows',
      rows: store.transaction(options.kind, options.operation, options.statements, options.access),
    }
  })
}

export declare namespace transaction {
  type Options = Request & { metadata: Metadata.Metadata }
  type Request = {
    access?: Contracts.SqlAccess | undefined
    epoch: number
    kind: Contracts.SqlKind
    operation: string
    statements: Contracts.Statement[]
  }
  type ReturnType = Stale | { kind: 'rows'; rows: Contracts.SqlValue[][][] }
  type Store = Pick<Sql.Host, 'storage'> & {
    transaction(
      kind: Contracts.SqlKind,
      operation: string,
      statements: Contracts.Statement[],
      access?: Contracts.SqlAccess,
    ): Contracts.SqlValue[][][]
  }
}
