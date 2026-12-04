import type * as Contracts from '../Contracts.ts'
import * as Utf8 from '../internal/Utf8.ts'

export type Cursor = {
  raw(): IterableIterator<Contracts.SqlValue[]>
  readonly rowsRead: number
  readonly rowsWritten: number
}

export type Storage = {
  readonly sql: { exec(query: string, ...bindings: Contracts.SqlValue[]): Cursor }
  transactionSync<T>(closure: () => T): T
}

export type Observation = {
  kind: Contracts.SqlKind
  access: Contracts.SqlAccess
  operation: string
  statements: number
  rows_read: number
  rows_written: number
  duration_ms: number
}

export type Host = Contracts.SqlHost & {
  readonly sole_writer: true
  readonly value_limit: number
  readonly storage: Storage
  transaction(
    kind: Contracts.SqlKind,
    operation: string,
    statements: Contracts.Statement[],
    access?: Contracts.SqlAccess,
  ): Contracts.SqlValue[][][]
}

export const valueLimitBytes = 2_097_152

const integerBytes = BigInt64Array.BYTES_PER_ELEMENT

export function bytes(values: readonly Contracts.SqlValue[]): number {
  let total = 0
  for (const value of values) {
    if (typeof value === 'string') total += Utf8.length(value)
    else if (value instanceof ArrayBuffer) total += value.byteLength
    else if (ArrayBuffer.isView(value)) total += value.byteLength
    else if (typeof value === 'number') total += integerBytes
  }
  return total
}

export function create(storage: Storage, options: create.Options = {}): Host {
  const valueLimit = options.valueLimit ?? valueLimitBytes
  if (!Number.isSafeInteger(valueLimit) || valueLimit <= 0)
    throw new Error('the SQL value limit must be a positive integer')

  return {
    storage,
    transaction(kind, operation, statements, access = 'write') {
      for (const [query, ...values] of statements) {
        let most = 0
        for (const value of values)
          most +=
            typeof value === 'string'
              ? value.length * 3
              : value instanceof ArrayBuffer
                ? value.byteLength
                : ArrayBuffer.isView(value)
                  ? value.byteLength
                  : integerBytes
        if (most <= valueLimit) continue

        const bound = bytes(values)
        if (bound > valueLimit) throw new TooLargeError({ bytes: bound, max: valueLimit, query })
      }

      const started = performance.now()
      let rows_read = 0
      let rows_written = 0
      const run = () =>
        statements.map(([query, ...values]) => {
          const cursor = storage.sql.exec(query, ...values)
          const rows = [...cursor.raw()]
          rows_read += cursor.rowsRead
          rows_written += cursor.rowsWritten
          return rows
        })
      try {
        return access === 'read' ? run() : storage.transactionSync(run)
      } finally {
        options.observe?.({
          kind,
          access,
          operation,
          statements: statements.length,
          rows_read,
          rows_written,
          duration_ms: performance.now() - started,
        })
      }
    },
    sole_writer: true,
    value_limit: valueLimit,
  }
}

export declare namespace create {
  type Options = {
    observe?: ((observation: Observation) => void) | undefined
    valueLimit?: number | undefined
  }
}

export class TooLargeError extends Error {
  readonly bytes: number
  readonly max: number

  override name = 'Sql.TooLargeError'

  constructor(options: TooLargeError.Options) {
    super(
      `a statement binding ${options.bytes} bytes exceeds the host's ${options.max}-byte SQL row limit: ${options.query.slice(0, 80)}`,
    )
    this.bytes = options.bytes
    this.max = options.max
  }
}

export declare namespace TooLargeError {
  type Options = { bytes: number; max: number; query: string }
}
