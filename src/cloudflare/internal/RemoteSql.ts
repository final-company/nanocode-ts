import type * as Contracts from '../../Contracts.ts'
import type * as Lease from './Lease.ts'

export type Host = Contracts.SqlHost & {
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
  sqlTransaction(request: Lease.transaction.Request): Promise<Lease.transaction.ReturnType>
}

export function blobs(
  stub: Pick<Stub, 'blobGet' | 'blobPut'>,
  options: blobs.Options,
): Contracts.BlobHost {
  return {
    async get(key: string): Promise<Uint8Array | null> {
      const found = await stub.blobGet({ epoch: options.epoch, key })
      if (found.kind === 'stale')
        throw new StaleLeaseError({ current: found.epoch, epoch: options.epoch })
      return found.bytes
    },
    async put(key: string, bytes: Uint8Array): Promise<void> {
      const stored = await stub.blobPut({ bytes, epoch: options.epoch, key })
      if (stored.kind === 'stale')
        throw new StaleLeaseError({ current: stored.epoch, epoch: options.epoch })
    },
  }
}

export declare namespace blobs {
  type Options = { epoch: number }
}

export function create(stub: Pick<Stub, 'sqlTransaction'>, options: create.Options): Host {
  if (!Number.isSafeInteger(options.valueLimit) || options.valueLimit <= 0)
    throw new Error('the SQL value limit must be a positive integer')

  return {
    epoch: options.epoch,
    sole_writer: true,
    async transaction(kind, operation, statements, access) {
      const result = await stub.sqlTransaction({
        ...(access === undefined ? {} : { access }),
        epoch: options.epoch,
        kind,
        operation,
        statements,
      })
      if (result.kind === 'stale')
        throw new StaleLeaseError({ current: result.epoch, epoch: options.epoch })
      return result.rows
    },
    value_limit: options.valueLimit,
  }
}

export declare namespace create {
  type Options = { epoch: number; valueLimit: number }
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
