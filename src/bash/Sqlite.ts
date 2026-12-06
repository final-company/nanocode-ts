import * as FileSystem from './FileSystem.ts'
import { parentOf } from './internal/Fs.ts'

export type Value = number | string | Uint8Array | null

export type Params = Record<string, Value> | readonly Value[]

export type QueryResult = {
  columns: readonly string[]
  values: readonly (readonly Value[])[]
}

export type Database = {
  close(): void
  exec(sql: string, params?: Params): QueryResult[]
  export(): Uint8Array
  getRowsModified?(): number
  run(sql: string, params?: Params): void
}

export type Driver = {
  open(data?: Uint8Array): Database
}

export type Options = {
  driver?: Driver | (() => Promise<Driver>)
  module?: WebAssembly.Module | (() => Promise<WebAssembly.Module>)
  unavailable?: string
}

export type DatabaseSyncOptions = {
  allowExtension?: boolean
  enableForeignKeyConstraints?: boolean
  open?: boolean
  readOnly?: boolean
}

export type RunResult = {
  changes: number
  lastInsertRowid: number
}

export type StatementSync = {
  all(...params: unknown[]): Array<Record<string, Value>>
  get(...params: unknown[]): Record<string, Value> | undefined
  iterate(...params: unknown[]): IterableIterator<Record<string, Value>>
  run(...params: unknown[]): RunResult
  readonly sourceSQL: string
}

export type DatabaseSyncInstance = {
  close(): void
  exec(sql: string): void
  readonly isOpen: boolean
  open(): void
  prepare(sql: string): StatementSync
}

export type NodeSqliteModule = {
  DatabaseSync: new (location?: string | URL, options?: DatabaseSyncOptions) => DatabaseSyncInstance
}

export type NodeSqliteTarget = Driver | { cwd?: string; driver: Driver }

type SqlJsModule = {
  Database: new (data?: Uint8Array) => {
    close(): void
    exec(sql: string, params?: Params): { columns: string[]; values: Value[][] }[]
    export(): Uint8Array
    getRowsModified?(): number
    run(sql: string, params?: Params): void
  }
}

type SqlJsInit = (config?: {
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    receiveInstance: (instance: WebAssembly.Instance, module?: WebAssembly.Module) => void,
  ) => WebAssembly.Exports
  locateFile?: (file: string) => string
}) => Promise<SqlJsModule>

let defaultDriver: Promise<Driver> | undefined
const moduleDrivers = new WeakMap<WebAssembly.Module, Promise<Driver>>()

function wrapSqlJs(sql: SqlJsModule): Driver {
  return {
    open(data?: Uint8Array): Database {
      const db = new sql.Database(data)
      return {
        close: () => db.close(),
        exec: (query, params) => (params === undefined ? db.exec(query) : db.exec(query, params)),
        export: () => db.export(),
        getRowsModified: () => (db.getRowsModified ? db.getRowsModified() : 0),
        run: (query, params) => {
          if (params === undefined) db.run(query)
          else db.run(query, params)
        },
      }
    },
  }
}

async function initSqlJsWithModule(module: WebAssembly.Module): Promise<Driver> {
  const existing = moduleDrivers.get(module)
  if (existing) return existing
  const loaded = (async () => {
    const scope = globalThis as { location?: { href: string } }
    if (!scope.location) scope.location = { href: 'https://localhost/' }
    // @ts-expect-error sql.js ships no declarations for the browser subpath
    const mod = (await import('sql.js/dist/sql-wasm-browser.js')) as
      | { default?: SqlJsInit }
      | SqlJsInit
    const init = typeof mod === 'function' ? mod : mod.default
    if (typeof init !== 'function') throw new Error('sqlite3: failed to load sql.js')
    const sql = await init({
      instantiateWasm(imports, receiveInstance) {
        void WebAssembly.instantiate(module, imports).then((instance) => {
          receiveInstance(instance, module)
        })
        return {}
      },
      locateFile: () => 'sql-wasm.wasm',
    })
    return wrapSqlJs(sql)
  })().catch((error: unknown) => {
    moduleDrivers.delete(module)
    throw error
  })
  moduleDrivers.set(module, loaded)
  return loaded
}

export async function loadDriver(options?: Options): Promise<Driver> {
  if (options?.unavailable) throw new Error(options.unavailable)
  if (options?.driver)
    return typeof options.driver === 'function' ? options.driver() : options.driver
  if (options?.module) {
    const mod = typeof options.module === 'function' ? await options.module() : options.module
    return initSqlJsWithModule(mod)
  }
  defaultDriver ??= (async () => {
    const scope = globalThis as { location?: { href: string } }
    if (!scope.location) scope.location = { href: 'https://localhost/' }
    const specifier = 'sql.js'
    const mod = (await import(specifier)) as { default?: SqlJsInit } | SqlJsInit
    const init = typeof mod === 'function' ? mod : mod.default
    if (typeof init !== 'function') throw new Error('sqlite3: failed to load sql.js')
    const sql = await init()
    return wrapSqlJs(sql)
  })().catch((error: unknown) => {
    defaultDriver = undefined
    throw error
  })
  return defaultDriver
}

function coerceValue(raw: unknown): Value {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'number') return raw
  if (typeof raw === 'bigint') return Number(raw)
  if (typeof raw === 'boolean') return raw ? 1 : 0
  if (typeof raw === 'string') return raw
  if (raw instanceof Uint8Array) return raw
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  return String(raw)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  if (Array.isArray(value) || value instanceof Uint8Array || ArrayBuffer.isView(value)) return false
  if (value instanceof ArrayBuffer) return false
  return true
}

function normalizeParams(sql: string, args: readonly unknown[]): Params | undefined {
  if (args.length === 0) return undefined
  if (args.length === 1 && isPlainRecord(args[0])) {
    const input = args[0]
    const out: Record<string, Value> = {}
    for (const [key, val] of Object.entries(input)) {
      const coerced = coerceValue(val)
      if (key.startsWith(':') || key.startsWith('$') || key.startsWith('@')) {
        out[key] = coerced
      } else if (sql.includes('$' + key)) {
        out['$' + key] = coerced
      } else if (sql.includes('@' + key)) {
        out['@' + key] = coerced
      } else {
        out[':' + key] = coerced
      }
    }
    return out
  }
  return args.map(coerceValue)
}

function mkdirsSync(sync: FileSystem.SyncFileSystem, dir: string): void {
  if (dir === '/' || sync.stat(dir)) return
  mkdirsSync(sync, parentOf(dir))
  if (!sync.stat(dir)) sync.mkdir(dir)
}

function rowToObject(columns: readonly string[], values: readonly Value[]): Record<string, Value> {
  const row: Record<string, Value> = {}
  for (let i = 0; i < columns.length; i++) {
    row[columns[i]!] = values[i] ?? null
  }
  return row
}

function mayMutateSql(sql: string): boolean {
  const stripped = sql.replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/g, '')
  return /^(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|VACUUM|REINDEX|ATTACH|DETACH|PRAGMA\s+\w+\s*=|WITH\b[\s\S]*?\b(?:INSERT|UPDATE|DELETE|REPLACE)\b)/i.test(
    stripped,
  )
}

export function createNodeSqliteModule(
  fs: FileSystem.FileSystem | FileSystem.SyncFileSystem,
  sqlite: NodeSqliteTarget,
): NodeSqliteModule {
  const driver = 'open' in sqlite ? sqlite : sqlite.driver
  const cwd = 'open' in sqlite ? '/' : (sqlite.cwd ?? '/')

  function getSync(): FileSystem.SyncFileSystem | undefined {
    if ('sync' in fs && fs.sync) return fs.sync
    const candidate = fs as Partial<FileSystem.FileSystem> & Partial<FileSystem.SyncFileSystem>
    if (!('sync' in fs) && typeof candidate.stat === 'function') {
      const probe = candidate.stat('/')
      if (probe === null || (typeof probe === 'object' && !('then' in probe))) {
        return candidate as FileSystem.SyncFileSystem
      }
    }
    return undefined
  }

  const resolvedSync = getSync()
  const asyncFs: FileSystem.FileSystem | undefined = resolvedSync
    ? undefined
    : (fs as FileSystem.FileSystem)

  class DatabaseSync implements DatabaseSyncInstance {
    #db: Database | undefined
    #dbPath: string | undefined
    #dirty = false
    #readOnly: boolean

    constructor(location: string | URL = ':memory:', options: DatabaseSyncOptions = {}) {
      const rawLocation = location instanceof URL ? location.pathname : String(location)
      this.#dbPath =
        rawLocation === '' || rawLocation === ':memory:'
          ? undefined
          : FileSystem.resolvePath(cwd, rawLocation)
      this.#readOnly = options.readOnly ?? false
      if (options.open !== false) this.open()
    }

    get isOpen(): boolean {
      return this.#db !== undefined
    }

    open(): void {
      if (this.#db !== undefined) return
      let initialBytes: Uint8Array | undefined
      if (this.#dbPath !== undefined && resolvedSync) {
        const info = resolvedSync.stat(this.#dbPath)
        if (info?.kind === 'directory') {
          throw new Error('unable to open database "' + this.#dbPath + '": Is a directory')
        }
        if (info?.kind === 'file' && info.size > 0) {
          initialBytes = resolvedSync.read(this.#dbPath)
        } else if (!info && this.#readOnly) {
          throw new Error(
            'unable to open database "' + this.#dbPath + '": unable to open database file',
          )
        }
      }
      const db = driver.open(initialBytes)
      if (this.#readOnly) db.run('PRAGMA query_only = ON')
      this.#db = db
      if (this.#dbPath !== undefined && !this.#readOnly && initialBytes === undefined) {
        this.#dirty = true
        this.#persist()
      }
    }

    #requireOpen(): Database {
      if (this.#db === undefined) throw new Error('database is not open')
      return this.#db
    }

    #persist(): void {
      if (this.#dbPath === undefined || this.#readOnly || this.#db === undefined) return
      const bytes = this.#db.export()
      if (resolvedSync) {
        mkdirsSync(resolvedSync, parentOf(this.#dbPath))
        resolvedSync.write(this.#dbPath, bytes)
        this.#dirty = false
      } else if (asyncFs) {
        void asyncFs.write(this.#dbPath, bytes)
        this.#dirty = false
      }
    }

    exec(sql: string): void {
      const db = this.#requireOpen()
      db.exec(sql)
      if (!this.#readOnly) {
        this.#dirty = true
        this.#persist()
      }
    }

    prepare(sql: string): StatementSync {
      this.#requireOpen()
      const all = (...params: unknown[]): Array<Record<string, Value>> => {
        const db = this.#requireOpen()
        const bound = normalizeParams(sql, params)
        const results = db.exec(sql, bound)
        if (!this.#readOnly && mayMutateSql(sql)) {
          this.#dirty = true
          this.#persist()
        }
        const first = results[0]
        if (!first) return []
        return first.values.map((row) => rowToObject(first.columns, row))
      }
      const get = (...params: unknown[]): Record<string, Value> | undefined => {
        const db = this.#requireOpen()
        const bound = normalizeParams(sql, params)
        const results = db.exec(sql, bound)
        if (!this.#readOnly && mayMutateSql(sql)) {
          this.#dirty = true
          this.#persist()
        }
        const first = results[0]
        if (!first || first.values.length === 0) return undefined
        return rowToObject(first.columns, first.values[0]!)
      }
      const run = (...params: unknown[]): RunResult => {
        const db = this.#requireOpen()
        const bound = normalizeParams(sql, params)
        db.run(sql, bound)
        const changes = db.getRowsModified
          ? db.getRowsModified()
          : Number(db.exec('SELECT changes()')[0]?.values[0]?.[0] ?? 0)
        const lastInsertRowid = Number(
          db.exec('SELECT last_insert_rowid()')[0]?.values[0]?.[0] ?? 0,
        )
        if (!this.#readOnly) {
          this.#dirty = true
          this.#persist()
        }
        return { changes, lastInsertRowid }
      }
      function* iterate(...params: unknown[]): IterableIterator<Record<string, Value>> {
        for (const row of all(...params)) yield row
      }
      return {
        all,
        get,
        iterate,
        run,
        sourceSQL: sql,
      }
    }

    close(): void {
      if (this.#db === undefined) return
      try {
        if (this.#dirty && !this.#readOnly) this.#persist()
      } finally {
        this.#db.close()
        this.#db = undefined
      }
    }
  }

  return { DatabaseSync }
}
