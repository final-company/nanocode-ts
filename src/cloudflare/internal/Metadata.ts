export type Metadata = {
  delete(key: string): void
  first(prefix: string): [string, string] | undefined
  get(key: string): string | undefined
  insert(key: string, value: string): void
  reset(): void
  set(key: string, value: string): void
  transaction<T>(operation: () => T): T
}

const packedKey = ''

export function create(storage: DurableObjectStorage): Metadata {
  let values: Map<string, string> | undefined
  let legacy = false
  let depth = 0
  let dirty = false

  const entries = () => {
    if (values) return values
    const loaded = new Map<string, string>()
    legacy = false
    for (const row of storage.sql
      .exec<{ key: string; value: string }>('SELECT key, value FROM metadata')
      .toArray()) {
      if (row.key === packedKey) {
        for (const [key, value] of Object.entries(JSON.parse(row.value) as Record<string, string>))
          loaded.set(key, value)
      } else {
        legacy = true
        loaded.set(row.key, row.value)
      }
    }
    values = loaded
    return loaded
  }

  const flush = () => {
    if (!dirty || !values) return
    if (legacy) {
      storage.sql.exec('DELETE FROM metadata WHERE key <> ?', packedKey)
      legacy = false
    }
    storage.sql.exec(
      'INSERT INTO metadata VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      packedKey,
      JSON.stringify(Object.fromEntries(values)),
    )
    dirty = false
  }

  const changed = () => {
    dirty = true
    if (depth === 0) flush()
  }

  return {
    delete(key) {
      const current = entries()
      if (!current.has(key)) return
      current.delete(key)
      changed()
    },
    first(prefix) {
      let found: [string, string] | undefined
      for (const entry of entries())
        if (entry[0].startsWith(prefix) && (!found || entry[0] < found[0])) found = entry
      return found
    },
    get(key) {
      return entries().get(key)
    },
    insert(key, value) {
      const current = entries()
      if (current.has(key)) return
      current.set(key, value)
      changed()
    },
    reset() {
      values = undefined
      dirty = false
    },
    set(key, value) {
      const current = entries()
      if (current.get(key) === value) return
      current.set(key, value)
      changed()
    },
    transaction(operation) {
      if (depth > 0) return operation()
      depth++
      try {
        return storage.transactionSync(() => {
          const result = operation()
          flush()
          return result
        })
      } catch (error) {
        values = undefined
        dirty = false
        throw error
      } finally {
        depth--
      }
    },
  }
}
