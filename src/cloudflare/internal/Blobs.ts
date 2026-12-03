import * as Sql from '../Sql.ts'

const createTable =
  'CREATE TABLE IF NOT EXISTS blob_parts (key TEXT NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (key, part)) WITHOUT ROWID'

export type Blobs = {
  get(key: string): Uint8Array | null
  put(key: string, bytes: Uint8Array): void
}

export function create(storage: Sql.Storage, options: create.Options = {}): Blobs {
  const partBytes = options.partBytes ?? Sql.valueLimitBytes
  let created: boolean | undefined

  const exists = (): boolean => {
    if (created !== undefined) return created
    created =
      [
        ...storage.sql
          .exec("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'blob_parts' LIMIT 1")
          .raw(),
      ].length > 0
    return created
  }

  return {
    put(key, bytes) {
      storage.transactionSync(() => {
        if (!exists()) {
          storage.sql.exec(createTable)
          created = true
        }
        if (
          [...storage.sql.exec('SELECT 1 FROM blob_parts WHERE key = ? LIMIT 1', key).raw()].length
        )
          return

        const keyed = Sql.bytes([key, 0])
        const room = partBytes - keyed
        if (room <= 0)
          throw new Sql.TooLargeError({
            bytes: keyed,
            max: partBytes,
            query: 'INSERT INTO blob_parts',
          })

        for (
          let offset = 0, part = 0;
          offset < bytes.length || part === 0;
          offset += room, part++
        ) {
          storage.sql.exec(
            'INSERT INTO blob_parts (key, part, bytes) VALUES (?, ?, ?)',
            key,
            part,
            bytes.slice(offset, offset + room).buffer,
          )
        }
      })
    },
    get(key) {
      if (!exists()) return null

      const parts = [
        ...storage.sql.exec('SELECT bytes FROM blob_parts WHERE key = ? ORDER BY part', key).raw(),
      ].map((row) => new Uint8Array(row[0] as ArrayBuffer))
      if (!parts.length) return null

      const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
      let offset = 0
      for (const part of parts) {
        joined.set(part, offset)
        offset += part.length
      }
      return joined
    },
  }
}

export declare namespace create {
  type Options = {
    partBytes?: number | undefined
  }
}

export function migrate(storage: Sql.Storage): void {
  const tables = new Map(
    [
      ...storage.sql
        .exec(
          "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name IN ('blobs', 'blob_parts')",
        )
        .raw(),
    ].map((row) => [String(row[0]), String(row[1])]),
  )
  if (tables.get('blobs')?.includes('part INTEGER') && !tables.has('blob_parts'))
    storage.sql.exec('ALTER TABLE blobs RENAME TO blob_parts')
}
