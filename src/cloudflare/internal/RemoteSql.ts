import * as Sql from '../Sql.ts'
import type * as Contracts from '../../Contracts.ts'
import type * as Lease from './Lease.ts'

export type CommitOptions = {
  alarm_ms?: number | null | undefined
  bind?: Record<string, string> | undefined
  clear_pending_turn?: string | undefined
  session_id?: string | undefined
}

export type Host = Contracts.SqlHost & {
  clearStaleError(): void
  commitNext(commit: CommitOptions): void
  readonly epoch: number
  lastStaleError(): StaleLeaseError | undefined
  readonly sole_writer: true
  readonly value_limit: number
  transaction(
    kind: Contracts.SqlKind,
    operation: string,
    statements: Contracts.Statement[],
    access?: Contracts.SqlAccess,
  ): Promise<Contracts.SqlValue[][][]>
}

export type Stub = {
  blobGet(request: Lease.get.Request): Promise<Lease.get.ReturnType>
  blobPut(request: Lease.put.Request): Promise<Lease.put.ReturnType>
  sqlRead?(request: Lease.read.Request): Promise<Lease.read.ReturnType>
  sqlTransaction(request: Lease.transaction.Request): Promise<Lease.transaction.ReturnType>
}

export function blobs(
  stub: Pick<Stub, 'blobGet' | 'blobPut'> | (() => Pick<Stub, 'blobGet' | 'blobPut'>),
  options: blobs.Options,
): Contracts.BlobHost {
  const current = typeof stub === 'function' ? stub : () => stub
  return {
    async get(key: string): Promise<Uint8Array | null> {
      const found = await current().blobGet({ epoch: options.epoch, key })
      if (found.kind === 'stale')
        throw new StaleLeaseError({ current: found.epoch, epoch: options.epoch })
      return found.bytes
    },
    async put(key: string, bytes: Uint8Array): Promise<void> {
      const stored = await current().blobPut({ bytes, epoch: options.epoch, key })
      if (stored.kind === 'stale')
        throw new StaleLeaseError({ current: stored.epoch, epoch: options.epoch })
    },
  }
}

export declare namespace blobs {
  type Options = { epoch: number }
}

function rethrowSqlError(result: Lease.SqlError): never {
  if (
    result.name === 'Sql.TooLargeError' &&
    result.bytes !== undefined &&
    result.max !== undefined &&
    result.query !== undefined
  )
    throw new Sql.TooLargeError({ bytes: result.bytes, max: result.max, query: result.query })
  const error = new Error(result.message)
  error.name = result.name
  throw error
}

export function create(
  stub: Pick<Stub, 'sqlTransaction'> | (() => Pick<Stub, 'sqlTransaction'>),
  options: create.Options,
): Host {
  if (!Number.isSafeInteger(options.valueLimit) || options.valueLimit <= 0)
    throw new Error('the SQL value limit must be a positive integer')

  const current = typeof stub === 'function' ? stub : () => stub
  let pendingCommit: CommitOptions | undefined
  let staleError: StaleLeaseError | undefined

  const mergeCommit = (
    base: CommitOptions | undefined,
    next: CommitOptions | undefined,
  ): CommitOptions | undefined => {
    if (!base && !next) return undefined
    return {
      ...(base?.alarm_ms === undefined ? {} : { alarm_ms: base.alarm_ms }),
      ...(base?.bind === undefined && next?.bind === undefined
        ? {}
        : { bind: { ...base?.bind, ...next?.bind } }),
      ...(base?.clear_pending_turn === undefined
        ? {}
        : { clear_pending_turn: base.clear_pending_turn }),
      ...(base?.session_id === undefined ? {} : { session_id: base.session_id }),
      ...(next?.alarm_ms === undefined ? {} : { alarm_ms: next.alarm_ms }),
      ...(next?.clear_pending_turn === undefined
        ? {}
        : { clear_pending_turn: next.clear_pending_turn }),
      ...(next?.session_id === undefined ? {} : { session_id: next.session_id }),
    }
  }

  return {
    clearStaleError() {
      staleError = undefined
    },
    commitNext(commit: CommitOptions) {
      pendingCommit = mergeCommit(pendingCommit, commit)
    },
    epoch: options.epoch,
    lastStaleError() {
      return staleError
    },
    sole_writer: true,
    async transaction(kind, operation, statements, access) {
      const writesGate =
        access !== 'read' &&
        statements.some(
          (statement) =>
            typeof statement[0] === 'string' &&
            (statement[0].includes('INTO mws_gate') || statement[0].includes('INTO nanocode_log')),
        )
      const attached = access !== 'read' ? pendingCommit : undefined
      const clearPending = writesGate ? attached?.clear_pending_turn : undefined
      const alarmMs =
        attached?.alarm_ms === null ? (writesGate ? null : undefined) : attached?.alarm_ms
      const sentBind = attached?.bind
      const sentSessionId = attached?.session_id
      if (attached !== undefined) {
        if (writesGate || (attached.clear_pending_turn === undefined && attached.alarm_ms !== null))
          pendingCommit = undefined
        else {
          pendingCommit = {
            ...(attached.alarm_ms === null ? { alarm_ms: null } : {}),
            ...(attached.clear_pending_turn === undefined
              ? {}
              : { clear_pending_turn: attached.clear_pending_turn }),
          }
        }
      }
      const restore = () => {
        if (attached === undefined) return
        const consumed: CommitOptions = {
          ...(alarmMs === undefined ? {} : { alarm_ms: alarmMs }),
          ...(sentBind === undefined ? {} : { bind: sentBind }),
          ...(clearPending === undefined ? {} : { clear_pending_turn: clearPending }),
          ...(sentSessionId === undefined ? {} : { session_id: sentSessionId }),
        }
        pendingCommit = mergeCommit(consumed, pendingCommit)
      }
      let result: Lease.transaction.ReturnType
      try {
        result = await current().sqlTransaction({
          ...(access === undefined ? {} : { access }),
          ...(alarmMs === undefined ? {} : { alarm_ms: alarmMs }),
          ...(sentBind === undefined ? {} : { bind: sentBind }),
          ...(clearPending === undefined ? {} : { clear_pending_turn: clearPending }),
          epoch: options.epoch,
          kind,
          operation,
          ...(sentSessionId === undefined ? {} : { session_id: sentSessionId }),
          statements,
        })
      } catch (error) {
        restore()
        throw error
      }
      if (result.kind === 'stale') {
        restore()
        staleError = new StaleLeaseError({ current: result.epoch, epoch: options.epoch })
        throw staleError
      }
      if (result.kind === 'error') {
        restore()
        rethrowSqlError(result)
      }
      if (result.sideband !== undefined) options.onSideband?.(result.sideband)
      return result.rows
    },
    value_limit: options.valueLimit,
  }
}

export declare namespace create {
  type Options = {
    epoch: number
    onSideband?: ((sideband: Lease.Sideband) => void) | undefined
    valueLimit: number
  }
}

function readKey(kind: Contracts.SqlKind, statements: readonly Contracts.Statement[]): string {
  return JSON.stringify([
    kind,
    statements.map((statement) =>
      statement.map((value) =>
        value instanceof ArrayBuffer
          ? {
              bytes: Array.from(new Uint8Array(value), (byte) =>
                byte.toString(16).padStart(2, '0'),
              ).join(''),
            }
          : value,
      ),
    ),
  ])
}

/**
 * A read-only SqlHost over sqlRead. Given readOpen's read_ahead, it answers a transaction whose
 * kind, statement texts and parameters equal one read ahead from those rows instead of a sqlRead
 * (once, or every time for a shared answer); every other transaction goes over sqlRead.
 */
export function readOnly(
  stub: { sqlRead(request: Lease.read.Request): Promise<Lease.read.ReturnType> },
  options: readOnly.Options,
): Contracts.SqlHost {
  if (!Number.isSafeInteger(options.valueLimit) || options.valueLimit <= 0)
    throw new Error('the SQL value limit must be a positive integer')

  const ahead = new Map<string, Lease.ReadAhead>()
  for (const read of options.readAhead ?? []) ahead.set(readKey(read.kind, read.statements), read)

  return {
    sole_writer: true,
    async transaction(kind, operation, statements, access) {
      if (access === 'write')
        throw new Error('a read-only RemoteSql host executes no write transactions')
      if (ahead.size > 0) {
        const key = readKey(kind, statements)
        const read = ahead.get(key)
        if (read !== undefined) {
          if (!read.shared) ahead.delete(key)
          return read.rows
        }
      }
      const result = await stub.sqlRead({ kind, operation, statements })
      if (result.kind === 'error') rethrowSqlError(result)
      return result.rows
    },
    value_limit: options.valueLimit,
  }
}

export declare namespace readOnly {
  type Options = { readAhead?: Lease.ReadAhead[] | undefined; valueLimit: number }
}

export class StaleLeaseError extends Error {
  readonly current: number
  readonly epoch: number

  override name = 'RemoteSql.StaleLeaseError'

  constructor(options: StaleLeaseError.Options) {
    super(
      `the runner lease of epoch ${options.epoch} was taken by epoch ${options.current}; this runner writes nothing more`,
    )
    this.current = options.current
    this.epoch = options.epoch
  }
}

export declare namespace StaleLeaseError {
  type Options = { current: number; epoch: number }
}
