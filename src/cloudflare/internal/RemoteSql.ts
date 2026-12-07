import * as Sql from '../Sql.ts'
import type * as Contracts from '../../Contracts.ts'
import * as Lease from './Lease.ts'

export type CommitOptions = {
  alarm_ms?: number | null | undefined
  bind?: Record<string, string> | undefined
  clear_pending_turn?: string | undefined
  session_id?: string | undefined
  set_metadata?: Record<string, string> | undefined
}

export type Host = Contracts.SqlHost & {
  commitNext(commit: CommitOptions): void
  readonly epoch: number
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
  const ahead = new Map<string, Lease.ReadAhead>()
  for (const read of options.readAhead ?? []) ahead.set(readKey(read.kind, read.statements), read)
  const opened = new Map<string, Lease.OpenRead>()
  let opening = options.readAhead !== undefined
  let missed = false

  return {
    commitNext(commit: CommitOptions) {
      pendingCommit = {
        ...(pendingCommit?.alarm_ms === undefined ? {} : { alarm_ms: pendingCommit.alarm_ms }),
        ...(pendingCommit?.bind === undefined && commit.bind === undefined
          ? {}
          : { bind: { ...pendingCommit?.bind, ...commit.bind } }),
        ...(pendingCommit?.clear_pending_turn === undefined
          ? {}
          : { clear_pending_turn: pendingCommit.clear_pending_turn }),
        ...(pendingCommit?.session_id === undefined
          ? {}
          : { session_id: pendingCommit.session_id }),
        ...(commit.alarm_ms === undefined ? {} : { alarm_ms: commit.alarm_ms }),
        ...(commit.clear_pending_turn === undefined
          ? {}
          : { clear_pending_turn: commit.clear_pending_turn }),
        ...(commit.session_id === undefined ? {} : { session_id: commit.session_id }),
        ...(pendingCommit?.set_metadata === undefined && commit.set_metadata === undefined
          ? {}
          : { set_metadata: { ...pendingCommit?.set_metadata, ...commit.set_metadata } }),
      }
    },
    epoch: options.epoch,
    sole_writer: true,
    async transaction(kind, operation, statements, access) {
      let openReads: Lease.OpenRead[] | undefined
      if (opening && access === 'read') {
        const key = readKey(kind, statements)
        opened.set(key, { kind, statements })
        const read = ahead.get(key)
        if (read !== undefined) return read.rows
        missed = true
      } else if (opening) {
        opening = false
        ahead.clear()
        if (missed) openReads = [...opened.values()]
      }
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
      const result = await current().sqlTransaction({
        ...(access === undefined ? {} : { access }),
        ...(alarmMs === undefined ? {} : { alarm_ms: alarmMs }),
        ...(attached?.bind === undefined ? {} : { bind: attached.bind }),
        ...(clearPending === undefined ? {} : { clear_pending_turn: clearPending }),
        epoch: options.epoch,
        kind,
        ...(openReads === undefined ? {} : { open_reads: openReads }),
        operation,
        ...(attached?.session_id === undefined ? {} : { session_id: attached.session_id }),
        ...(attached?.set_metadata === undefined ? {} : { set_metadata: attached.set_metadata }),
        statements,
      })
      if (result.kind === 'stale')
        throw new StaleLeaseError({ current: result.epoch, epoch: options.epoch })
      if (result.kind === 'error') rethrowSqlError(result)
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
      if (result.sideband !== undefined) await options.onSideband?.(result.sideband)
      return result.rows
    },
    value_limit: options.valueLimit,
  }
}

export declare namespace create {
  type Options = {
    epoch: number
    onSideband?: ((sideband: Lease.Sideband) => void | Promise<void>) | undefined
    readAhead?: Lease.ReadAhead[] | undefined
    valueLimit: number
  }
}

function readKey(kind: Contracts.SqlKind, statements: readonly Contracts.Statement[]): string {
  return JSON.stringify([kind, statements.map((statement) => statement.map(Lease.packValue))])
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
