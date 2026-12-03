import * as crypto from 'node:crypto'
import * as sqlite from 'node:sqlite'
import { Fatal } from 'durable-harness'
import type * as Contracts from '../../Contracts.ts'
import type * as Journal from '../Journal.ts'

export type LocalSql = {
  bytes(): number
  close(): void
  digest(): string
  replay(transactions: Journal.Transaction[], n: number): void
  run(statements: Contracts.Statement[], access?: Contracts.SqlAccess): Contracts.SqlValue[][][]
  snapshot(): Journal.Transaction[]
  version(): string
}

type Table = { columns: string[]; name: string; rowid: boolean; sql: string }

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`

export function create(batches: Journal.Transaction[][]): LocalSql {
  const db = new sqlite.DatabaseSync(':memory:')
  const statements = new Map<string, sqlite.StatementSync>()

  const prepare = (query: string) => {
    let statement = statements.get(query)
    if (!statement) {
      statement = db.prepare(query)
      statement.setReturnArrays(true)
      statements.set(query, statement)
    }
    return statement
  }

  const run = (list: Contracts.Statement[], access: Contracts.SqlAccess = 'write') => {
    const all = () =>
      list.map((statement) => {
        const [query, ...values] = statement
        const prepared = access === 'schema' ? db.prepare(query) : prepare(query)
        if (access === 'schema') prepared.setReturnArrays(true)
        return prepared.all(
          ...values.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value)),
        ) as unknown as Contracts.SqlValue[][]
      })
    if (access === 'read') return all()
    db.exec('BEGIN IMMEDIATE')
    try {
      const rows = all()
      db.exec('COMMIT')
      return rows
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  const replay = (transactions: Journal.Transaction[], n: number) => {
    for (const transaction of transactions) {
      try {
        run(transaction.statements, transaction.access)
      } catch (error) {
        throw new Fatal(
          `nanocode: SQL batch ${n} of the session's log does not replay: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }

  const tables = (): Table[] =>
    (
      db
        .prepare(
          "SELECT m.name AS name, m.sql AS sql, l.wr AS wr FROM sqlite_master AS m JOIN pragma_table_list AS l ON l.schema = 'main' AND l.name = m.name WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite%' ORDER BY m.rowid",
        )
        .all() as { name: string; sql: string; wr: number }[]
    ).map((table) => ({
      columns: (
        db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table.name) as { name: string }[]
      ).map((column) => column.name),
      name: table.name,
      rowid: table.wr === 0,
      sql: table.sql,
    }))

  const rows = (table: Table) => {
    const columns = [...(table.rowid ? ['rowid'] : []), ...table.columns]
    const statement = db.prepare(
      `SELECT ${columns.map(quote).join(', ')} FROM ${quote(table.name)}${table.rowid ? ' ORDER BY rowid' : ''}`,
    )
    statement.setReturnArrays(true)
    statement.setReadBigInts(true)
    const values = (statement.all() as unknown as sqlite.SQLOutputValue[][]).map((row) =>
      row.map((value) =>
        typeof value === 'bigint' &&
        value >= BigInt(Number.MIN_SAFE_INTEGER) &&
        value <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(value)
          : value,
      ),
    )
    return { columns, values }
  }

  batches.forEach(replay)

  return {
    bytes() {
      const [pages, size] = prepare(
        'SELECT page_count, page_size FROM pragma_page_count, pragma_page_size',
      ).get() as unknown as [number, number]
      return pages * size
    },
    close: () => db.close(),
    digest() {
      const hash = crypto.createHash('sha256')
      for (const table of tables().sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      )) {
        hash.update(`${table.name}\u0000${table.sql}\u0000`)
        for (const row of rows(table).values)
          for (const value of row) {
            if (value instanceof Uint8Array) hash.update(`b${value.byteLength}:`).update(value)
            else
              hash.update(
                `${value === null ? 'n' : typeof value}${String(value).length}:${String(value)}`,
              )
          }
      }
      const indexes = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type <> 'table' AND sql IS NOT NULL ORDER BY name",
        )
        .all() as { sql: string }[]
      for (const index of indexes) hash.update(`${index.sql}\u0000`)
      return hash.digest('hex')
    },
    replay,
    run,
    snapshot() {
      const listed = tables()
      const inserts: Contracts.Statement[] = []
      for (const table of listed) {
        const { columns, values } = rows(table)
        const into = `INSERT INTO ${quote(table.name)} (${columns.map(quote).join(', ')}) VALUES`
        for (const row of values) {
          const bound: Contracts.SqlValue[] = []
          const places = row.map((value) => {
            if (typeof value === 'bigint') return String(value)
            bound.push(
              value instanceof Uint8Array
                ? (value.buffer.slice(
                    value.byteOffset,
                    value.byteOffset + value.byteLength,
                  ) as ArrayBuffer)
                : value,
            )
            return '?'
          })
          inserts.push([`${into} (${places.join(', ')})`, ...bound])
        }
      }
      const sequences = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'")
        .all().length
        ? (db.prepare('SELECT name, seq FROM sqlite_sequence').all() as {
            name: string
            seq: number
          }[])
        : []
      for (const sequence of sequences)
        inserts.push([
          'INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)',
          sequence.name,
          sequence.seq,
        ])
      const indexes = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type <> 'table' AND sql IS NOT NULL ORDER BY rowid",
        )
        .all() as { sql: string }[]
      return [
        {
          access: 'schema',
          kind: 'log',
          operation: 'base.schema',
          statements: listed.map((table) => [table.sql]),
        },
        { kind: 'log', operation: 'base.rows', statements: inserts },
        {
          access: 'schema',
          kind: 'log',
          operation: 'base.indexes',
          statements: indexes.map((index) => [index.sql]),
        },
      ]
    },
    version() {
      const [changes, schema] = prepare(
        'SELECT total_changes(), schema_version FROM pragma_schema_version',
      ).get() as unknown as [number, number]
      return `${changes}:${schema}`
    },
  }
}
