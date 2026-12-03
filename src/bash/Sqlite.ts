export type Value = number | string | Uint8Array | null

export type QueryResult = {
  columns: readonly string[]
  values: readonly (readonly Value[])[]
}

export type Database = {
  close(): void
  exec(sql: string): QueryResult[]
  export(): Uint8Array
  run(sql: string, params?: readonly Value[]): void
}

export type Driver = {
  open(data?: Uint8Array): Database
}

export type Options = {
  driver?: Driver | (() => Promise<Driver>)
  module?: WebAssembly.Module | (() => Promise<WebAssembly.Module>)
  unavailable?: string
}
