import type * as Sqlite from '../../Sqlite.ts'
import { decode, encode, parentOf } from '../Fs.ts'
import { CommandError, type CommandContext, type CommandHandler } from '../Shell.ts'
import { mkdirs } from './files.ts'
import { put } from './util.ts'

type Mode =
  | 'column'
  | 'csv'
  | 'html'
  | 'insert'
  | 'json'
  | 'line'
  | 'list'
  | 'markdown'
  | 'quote'
  | 'table'
  | 'tabs'

type State = {
  bail: boolean
  colSep: string
  db: Sqlite.Database
  dbPath: string | undefined
  dirty: boolean
  echo: boolean
  headers: boolean
  insertTable: string
  mode: Mode
  nullValue: string
  onceFile: string | undefined
  outputFile: string | undefined
  quit: boolean
  rowSep: string
}

type SqlJsModule = {
  Database: new (data?: Uint8Array) => {
    close(): void
    exec(sql: string): { columns: string[]; values: Sqlite.Value[][] }[]
    export(): Uint8Array
    run(sql: string, params?: readonly Sqlite.Value[]): void
  }
}

type SqlJsInit = (config?: {
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    receiveInstance: (instance: WebAssembly.Instance, module?: WebAssembly.Module) => void,
  ) => WebAssembly.Exports
  locateFile?: (file: string) => string
}) => Promise<SqlJsModule>

let defaultDriver: Promise<Sqlite.Driver> | undefined
const moduleDrivers = new WeakMap<WebAssembly.Module, Promise<Sqlite.Driver>>()

function wrapSqlJs(sql: SqlJsModule): Sqlite.Driver {
  return {
    open(data?: Uint8Array): Sqlite.Database {
      const db = new sql.Database(data)
      return {
        close: () => db.close(),
        exec: (query) => db.exec(query),
        export: () => db.export(),
        run: (query, params) => db.run(query, params),
      }
    },
  }
}

async function initSqlJsWithModule(module: WebAssembly.Module): Promise<Sqlite.Driver> {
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
    if (typeof init !== 'function') throw new CommandError('sqlite3: failed to load sql.js', 1)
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

async function resolveDriver(options: Sqlite.Options | undefined): Promise<Sqlite.Driver> {
  if (options?.unavailable) throw new CommandError(options.unavailable, 1)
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
    if (typeof init !== 'function') throw new CommandError('sqlite3: failed to load sql.js', 1)
    const sql = await init()
    return wrapSqlJs(sql)
  })().catch((error: unknown) => {
    defaultDriver = undefined
    throw error
  })
  return defaultDriver
}

function formatCell(value: Sqlite.Value, nullValue: string): string {
  if (value === null) return nullValue
  if (value instanceof Uint8Array) return decode(value)
  return String(value)
}

function sqlLiteral(value: Sqlite.Value): string {
  if (value === null) return 'NULL'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL'
  if (value instanceof Uint8Array) {
    let hex = ''
    for (let i = 0; i < value.length; i++) hex += value[i]!.toString(16).padStart(2, '0')
    return "X'" + hex.toUpperCase() + "'"
  }
  return "'" + value.replaceAll("'", "''") + "'"
}

function csvField(text: string, sep: string): string {
  if (text.includes('"') || text.includes('\n') || text.includes('\r') || text.includes(sep))
    return '"' + text.replaceAll('"', '""') + '"'
  return text
}

function htmlEscape(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function formatResults(results: readonly Sqlite.QueryResult[], state: State): string {
  let out = ''
  for (const res of results) {
    const cols = res.columns
    const rows = res.values
    switch (state.mode) {
      case 'list': {
        if (state.headers) out += cols.join(state.colSep) + state.rowSep
        for (const row of rows)
          out += row.map((v) => formatCell(v, state.nullValue)).join(state.colSep) + state.rowSep
        break
      }
      case 'tabs': {
        if (state.headers) out += cols.join('\t') + state.rowSep
        for (const row of rows)
          out += row.map((v) => formatCell(v, state.nullValue)).join('\t') + state.rowSep
        break
      }
      case 'csv': {
        const sep = state.colSep === '|' ? ',' : state.colSep
        if (state.headers) out += cols.map((c) => csvField(c, sep)).join(sep) + '\r\n'
        for (const row of rows)
          out += row.map((v) => csvField(formatCell(v, state.nullValue), sep)).join(sep) + '\r\n'
        break
      }
      case 'json': {
        const items = rows.map((row) => {
          const obj: Record<string, number | string | null> = {}
          for (let i = 0; i < cols.length; i++) {
            const val = row[i] ?? null
            obj[cols[i]!] = val instanceof Uint8Array ? decode(val) : val
          }
          return obj
        })
        out += JSON.stringify(items) + '\n'
        break
      }
      case 'line': {
        const width = Math.max(5, ...cols.map((c) => c.length))
        for (let r = 0; r < rows.length; r++) {
          if (r > 0) out += '\n'
          for (let i = 0; i < cols.length; i++)
            out +=
              cols[i]!.padStart(width) +
              ' = ' +
              formatCell(rows[r]![i] ?? null, state.nullValue) +
              '\n'
        }
        break
      }
      case 'quote': {
        if (state.headers) out += cols.map((c) => sqlLiteral(c)).join(',') + state.rowSep
        for (const row of rows) out += row.map((v) => sqlLiteral(v)).join(',') + state.rowSep
        break
      }
      case 'insert': {
        for (const row of rows)
          out +=
            'INSERT INTO ' +
            state.insertTable +
            ' VALUES(' +
            row.map((v) => sqlLiteral(v)).join(',') +
            ');\n'
        break
      }
      case 'html': {
        if (state.headers)
          out += '<TR>' + cols.map((c) => '<TH>' + htmlEscape(c) + '</TH>').join('') + '</TR>\n'
        for (const row of rows)
          out +=
            '<TR>' +
            row.map((v) => '<TD>' + htmlEscape(formatCell(v, state.nullValue)) + '</TD>').join('') +
            '</TR>\n'
        break
      }
      case 'column':
      case 'table':
      case 'markdown': {
        const strRows = rows.map((row) => row.map((v) => formatCell(v, state.nullValue)))
        const widths = cols.map((c, idx) =>
          Math.max(c.length, ...strRows.map((r) => (r[idx] ?? '').length)),
        )
        if (state.mode === 'column') {
          if (state.headers) {
            out += cols.map((c, i) => c.padEnd(widths[i]!)).join('  ') + '\n'
            out += widths.map((w) => '-'.repeat(w)).join('  ') + '\n'
          }
          for (const row of strRows)
            out += row.map((v, i) => v.padEnd(widths[i]!)).join('  ') + '\n'
        } else if (state.mode === 'markdown') {
          out += '| ' + cols.map((c, i) => c.padEnd(widths[i]!)).join(' | ') + ' |\n'
          out += '|-' + widths.map((w) => '-'.repeat(w)).join('-|-') + '-|\n'
          for (const row of strRows)
            out += '| ' + row.map((v, i) => v.padEnd(widths[i]!)).join(' | ') + ' |\n'
        } else {
          const border = '+-' + widths.map((w) => '-'.repeat(w)).join('-+-') + '-+\n'
          out += border
          out += '| ' + cols.map((c, i) => c.padEnd(widths[i]!)).join(' | ') + ' |\n'
          out += border
          for (const row of strRows)
            out += '| ' + row.map((v, i) => v.padEnd(widths[i]!)).join(' | ') + ' |\n'
          out += border
        }
        break
      }
    }
  }
  return out
}

function unescapeSep(raw: string): string {
  return raw
    .replaceAll('\\t', '\t')
    .replaceAll('\\n', '\n')
    .replaceAll('\\r', '\r')
    .replaceAll('\\\\', '\\')
}

function parseDotArgs(line: string): string[] {
  const args: string[] = []
  let i = 0
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i]!)) i++
    if (i >= line.length) break
    let token = ''
    const quote = line[i] === '"' || line[i] === "'" ? line[i++] : undefined
    while (i < line.length) {
      const ch = line[i++]!
      if (quote) {
        if (ch === quote) break
        if (ch === '\\' && quote === '"' && i < line.length) token += line[i++]!
        else token += ch
      } else {
        if (/\s/.test(ch)) break
        token += ch
      }
    }
    args.push(token)
  }
  return args
}

function parseCsvLine(line: string, sep: string): string[] {
  const out: string[] = []
  let i = 0
  while (i <= line.length) {
    if (i === line.length) {
      out.push('')
      break
    }
    if (line[i] === '"') {
      i++
      let field = ''
      while (i < line.length) {
        if (line[i] === '"') {
          if (line[i + 1] === '"') {
            field += '"'
            i += 2
          } else {
            i++
            break
          }
        } else field += line[i++]!
      }
      out.push(field)
      if (line.startsWith(sep, i)) i += sep.length
      else break
    } else {
      const next = line.indexOf(sep, i)
      if (next < 0) {
        out.push(line.slice(i))
        break
      }
      out.push(line.slice(i, next))
      i = next + sep.length
    }
  }
  return out
}

function quoteIdent(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"'
}

async function emit(ctx: CommandContext, state: State, text: string): Promise<void> {
  if (!text) return
  const target = state.onceFile ?? state.outputFile
  if (state.onceFile !== undefined) state.onceFile = undefined
  if (target === undefined || target === 'stdout') {
    await put(ctx, text)
    return
  }
  const path = ctx.resolve(target)
  await mkdirs(ctx.fs, parentOf(path))
  await ctx.fs.write(path, encode(text), true)
}

function dumpDatabase(db: Sqlite.Database, pattern?: string): string {
  let out = 'PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n'
  const where = pattern ? " AND name LIKE '" + pattern.replaceAll("'", "''") + "'" : ''
  const tables = db.exec(
    "SELECT name, type, sql FROM sqlite_master WHERE sql IS NOT NULL AND type='table' AND name NOT LIKE 'sqlite_%'" +
      where +
      ' ORDER BY rowid',
  )
  for (const row of tables[0]?.values ?? []) {
    const name = String(row[0] ?? '')
    const sql = String(row[2] ?? '')
    out += sql + ';\n'
    const data = db.exec('SELECT * FROM ' + quoteIdent(name))
    for (const values of data[0]?.values ?? [])
      out +=
        'INSERT INTO ' +
        quoteIdent(name) +
        ' VALUES(' +
        values.map((v) => sqlLiteral(v)).join(',') +
        ');\n'
  }
  const others = db.exec(
    "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('index','trigger','view') AND name NOT LIKE 'sqlite_%'" +
      where +
      ' ORDER BY rowid',
  )
  for (const row of others[0]?.values ?? []) out += String(row[0] ?? '') + ';\n'
  out += 'COMMIT;\n'
  return out
}

async function runDotCommand(ctx: CommandContext, state: State, line: string): Promise<number> {
  const args = parseDotArgs(line)
  const cmd = args[0]?.toLowerCase() ?? ''
  if (!cmd) return 0
  if (cmd === '.quit' || cmd === '.exit') {
    state.quit = true
    return 0
  }
  if (cmd === '.headers' || cmd === '.header') {
    const val = (args[1] ?? '').toLowerCase()
    state.headers = val === 'on' || val === '1' || val === 'yes' || val === 'true'
    return 0
  }
  if (cmd === '.mode') {
    const next = (args[1] ?? 'list').toLowerCase()
    if (
      next === 'list' ||
      next === 'csv' ||
      next === 'json' ||
      next === 'column' ||
      next === 'table' ||
      next === 'line' ||
      next === 'tabs' ||
      next === 'quote' ||
      next === 'markdown' ||
      next === 'html' ||
      next === 'insert'
    ) {
      state.mode = next
      if (next === 'csv') state.colSep = ','
      else if (next === 'list') state.colSep = '|'
      else if (next === 'tabs') state.colSep = '\t'
      if (next === 'insert' && args[2]) state.insertTable = args[2]
      if (next === 'column' || next === 'table' || next === 'markdown') state.headers = true
    } else
      throw new CommandError(
        'Error: mode should be one of: column csv html insert json line list markdown quote table tabs',
        1,
      )
    return 0
  }
  if (cmd === '.separator') {
    if (args[1] !== undefined) state.colSep = unescapeSep(args[1])
    if (args[2] !== undefined) state.rowSep = unescapeSep(args[2])
    return 0
  }
  if (cmd === '.nullvalue') {
    state.nullValue = args[1] ?? ''
    return 0
  }
  if (cmd === '.bail') {
    const val = (args[1] ?? '').toLowerCase()
    state.bail = val === 'on' || val === '1' || val === 'yes'
    return 0
  }
  if (cmd === '.echo') {
    const val = (args[1] ?? '').toLowerCase()
    state.echo = val === 'on' || val === '1' || val === 'yes'
    return 0
  }
  if (cmd === '.print') {
    await emit(ctx, state, args.slice(1).join(' ') + '\n')
    return 0
  }
  if (cmd === '.output') {
    const target = args[1]
    if (!target || target === 'stdout') state.outputFile = undefined
    else {
      const path = ctx.resolve(target)
      await mkdirs(ctx.fs, parentOf(path))
      await ctx.fs.write(path, new Uint8Array(0))
      state.outputFile = target
    }
    return 0
  }
  if (cmd === '.once') {
    const target = args[1]
    if (target) {
      const path = ctx.resolve(target)
      await mkdirs(ctx.fs, parentOf(path))
      await ctx.fs.write(path, new Uint8Array(0))
      state.onceFile = target
    }
    return 0
  }
  if (cmd === '.tables') {
    const pattern = args[1]
    const sql = pattern
      ? "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' AND name LIKE " +
        sqlLiteral(pattern) +
        ' ORDER BY 1'
      : "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY 1"
    const res = state.db.exec(sql)
    const names = (res[0]?.values ?? []).map((r) => String(r[0] ?? ''))
    if (names.length) await emit(ctx, state, names.join('  ') + '\n')
    return 0
  }
  if (cmd === '.schema') {
    const pattern = args[1]
    const sql = pattern
      ? 'SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name LIKE ' +
        sqlLiteral(pattern) +
        ' ORDER BY rowid'
      : 'SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid'
    const res = state.db.exec(sql)
    const lines = (res[0]?.values ?? []).map((r) => String(r[0] ?? '') + ';')
    if (lines.length) await emit(ctx, state, lines.join('\n') + '\n')
    return 0
  }
  if (cmd === '.indexes') {
    const table = args[1]
    const sql = table
      ? "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name=" +
        sqlLiteral(table) +
        ' ORDER BY 1'
      : "SELECT name FROM sqlite_master WHERE type='index' ORDER BY 1"
    const res = state.db.exec(sql)
    const names = (res[0]?.values ?? []).map((r) => String(r[0] ?? ''))
    if (names.length) await emit(ctx, state, names.join('\n') + '\n')
    return 0
  }
  if (cmd === '.databases') {
    await emit(ctx, state, 'main: ' + (state.dbPath ?? '') + ' r/w\n')
    return 0
  }
  if (cmd === '.dump') {
    await emit(ctx, state, dumpDatabase(state.db, args[1]))
    return 0
  }
  if (cmd === '.read') {
    const file = args[1]
    if (!file) throw new CommandError('Usage: .read FILE', 1)
    const content = decode(await ctx.fs.read(ctx.resolve(file)))
    return runScript(ctx, state, content)
  }
  if (cmd === '.import') {
    let skip = 0
    let sep = state.mode === 'csv' ? ',' : state.colSep
    const rest: string[] = []
    for (let i = 1; i < args.length; i++) {
      const a = args[i]!
      if (a === '--csv') sep = ','
      else if (a === '--ascii') sep = '\x1f'
      else if (a === '--skip') skip = Number(args[++i] ?? '0')
      else rest.push(a)
    }
    const file = rest[0]
    const table = rest[1]
    if (!file || !table) throw new CommandError('Usage: .import FILE TABLE', 1)
    const raw = decode(await ctx.fs.read(ctx.resolve(file)))
    const lines = raw
      .replace(/\r\n/g, '\n')
      .split('\n')
      .filter((l, idx, arr) => l !== '' || idx < arr.length - 1)
    const existing = state.db.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name=" + sqlLiteral(table),
    )
    let startIdx = skip
    let colCount: number
    if (!existing[0]?.values.length) {
      const header = parseCsvLine(lines[startIdx++] ?? '', sep)
      colCount = header.length
      state.db.run(
        'CREATE TABLE ' +
          quoteIdent(table) +
          '(' +
          header.map((h) => quoteIdent(h) + ' TEXT').join(', ') +
          ')',
      )
    } else {
      const info = state.db.exec('PRAGMA table_info(' + quoteIdent(table) + ')')
      colCount = info[0]?.values.length ?? 0
    }
    const placeholders = Array.from({ length: colCount }, () => '?').join(', ')
    const insertSql = 'INSERT INTO ' + quoteIdent(table) + ' VALUES(' + placeholders + ')'
    state.db.run('BEGIN')
    try {
      for (let i = startIdx; i < lines.length; i++) {
        const fields = parseCsvLine(lines[i]!, sep)
        while (fields.length < colCount) fields.push('')
        state.db.run(insertSql, fields.slice(0, colCount))
      }
      state.db.run('COMMIT')
    } catch (error) {
      state.db.run('ROLLBACK')
      throw error
    }
    state.dirty = true
    return 0
  }
  if (cmd === '.show') {
    await emit(
      ctx,
      state,
      '        echo: ' +
        (state.echo ? 'on' : 'off') +
        '\n     headers: ' +
        (state.headers ? 'on' : 'off') +
        '\n        mode: ' +
        state.mode +
        '\n   nullvalue: "' +
        state.nullValue +
        '"\n      output: ' +
        (state.outputFile ?? 'stdout') +
        '\ncolseparator: "' +
        state.colSep +
        '"\nrowseparator: "' +
        state.rowSep +
        '"\n',
    )
    return 0
  }
  if (
    cmd === '.timeout' ||
    cmd === '.width' ||
    cmd === '.timer' ||
    cmd === '.changes' ||
    cmd === '.stats'
  )
    return 0
  ctx.stderr.write('Error: unknown command or invalid arguments:  "' + cmd.slice(1) + '".\n')
  return 1
}

function isWriteSql(sql: string): boolean {
  return /^\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|VACUUM|REINDEX|ATTACH|DETACH|PRAGMA\s+\w+\s*=)/i.test(
    sql.replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/g, ''),
  )
}

function splitScript(input: string): { kind: 'dot' | 'sql'; text: string }[] {
  const items: { kind: 'dot' | 'sql'; text: string }[] = []
  let buf = ''
  let inSingle = false
  let inDouble = false
  let inLineComment = false
  let inBlockComment = false
  let triggerDepth = 0
  let atLineStart = true
  let i = 0
  while (i < input.length) {
    const ch = input[i]!
    const next = input[i + 1]
    if (inLineComment) {
      buf += ch
      if (ch === '\n') {
        inLineComment = false
        atLineStart = true
      }
      i++
      continue
    }
    if (inBlockComment) {
      buf += ch
      if (ch === '*' && next === '/') {
        buf += '/'
        i += 2
        inBlockComment = false
      } else i++
      continue
    }
    if (!inSingle && !inDouble && atLineStart && buf.trim() === '' && ch === '.') {
      let end = input.indexOf('\n', i)
      if (end < 0) end = input.length
      items.push({ kind: 'dot', text: input.slice(i, end).trim() })
      buf = ''
      i = end + 1
      atLineStart = true
      continue
    }
    if (!inSingle && !inDouble && ch === '-' && next === '-') {
      inLineComment = true
      buf += '--'
      i += 2
      atLineStart = false
      continue
    }
    if (!inSingle && !inDouble && ch === '/' && next === '*') {
      inBlockComment = true
      buf += '/*'
      i += 2
      atLineStart = false
      continue
    }
    if (!inDouble && ch === "'") {
      buf += ch
      if (inSingle && next === "'") {
        buf += "'"
        i += 2
        continue
      }
      inSingle = !inSingle
      i++
      atLineStart = false
      continue
    }
    if (!inSingle && ch === '"') {
      buf += ch
      if (inDouble && next === '"') {
        buf += '"'
        i += 2
        continue
      }
      inDouble = !inDouble
      i++
      atLineStart = false
      continue
    }
    if (!inSingle && !inDouble && ch === ';') {
      buf += ';'
      if (/\bCREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(buf) && /\bBEGIN\b/i.test(buf)) {
        if (/\bEND\s*;\s*$/i.test(buf)) triggerDepth = 0
        else triggerDepth = 1
      }
      if (triggerDepth === 0) {
        if (buf.trim()) items.push({ kind: 'sql', text: buf.trim() })
        buf = ''
      }
      i++
      atLineStart = false
      continue
    }
    buf += ch
    atLineStart = ch === '\n'
    i++
  }
  if (buf.trim()) items.push({ kind: 'sql', text: buf.trim() })
  return items
}

async function runScript(ctx: CommandContext, state: State, script: string): Promise<number> {
  let status = 0
  for (const item of splitScript(script)) {
    if (state.quit) break
    if (item.kind === 'dot') {
      const code = await runDotCommand(ctx, state, item.text)
      if (code !== 0) {
        status = code
        if (state.bail) break
      }
      continue
    }
    if (state.echo) await emit(ctx, state, item.text + '\n')
    try {
      const results = state.db.exec(item.text)
      if (isWriteSql(item.text)) state.dirty = true
      if (results.length) await emit(ctx, state, formatResults(results, state))
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      ctx.stderr.write('Parse error: ' + msg + '\n')
      status = 1
      if (state.bail) break
    }
  }
  return status
}

export function sqliteCommands(options?: Sqlite.Options): Record<string, CommandHandler> {
  const sqlite3: CommandHandler = async (ctx) => {
    let mode: Mode = 'list'
    let headers = false
    let colSep = '|'
    let rowSep = '\n'
    let nullValue = ''
    let bail = false
    let echo = false
    let readonly = false
    let initFile: string | undefined
    const cmds: string[] = []
    const positional: string[] = []

    for (let i = 0; i < ctx.args.length; i++) {
      const arg = ctx.args[i]!
      if (arg === '-version' || arg === '--version') {
        const driver = await resolveDriver(options)
        const db = driver.open()
        const ver = String(db.exec('SELECT sqlite_version()')[0]?.values[0]?.[0] ?? '3.0.0')
        db.close()
        ctx.stdout.write(ver + '\n')
        return 0
      }
      if (arg === '-help' || arg === '--help') {
        ctx.stdout.write('Usage: sqlite3 [OPTIONS] FILENAME [SQL]\n')
        return 0
      }
      if (arg === '-batch' || arg === '-interactive' || arg === '-noinit' || arg === '-safe')
        continue
      if (arg === '-header') headers = true
      else if (arg === '-noheader') headers = false
      else if (arg === '-list') {
        mode = 'list'
        colSep = '|'
      } else if (arg === '-csv') {
        mode = 'csv'
        colSep = ','
      } else if (arg === '-json') mode = 'json'
      else if (arg === '-column') {
        mode = 'column'
        headers = true
      } else if (arg === '-table') {
        mode = 'table'
        headers = true
      } else if (arg === '-markdown') {
        mode = 'markdown'
        headers = true
      } else if (arg === '-line') mode = 'line'
      else if (arg === '-tabs') {
        mode = 'tabs'
        colSep = '\t'
      } else if (arg === '-quote') mode = 'quote'
      else if (arg === '-html') mode = 'html'
      else if (arg === '-bail') bail = true
      else if (arg === '-echo') echo = true
      else if (arg === '-readonly') readonly = true
      else if (arg === '-separator') colSep = unescapeSep(ctx.args[++i] ?? '|')
      else if (arg === '-newline') rowSep = unescapeSep(ctx.args[++i] ?? '\n')
      else if (arg === '-nullvalue') nullValue = ctx.args[++i] ?? ''
      else if (arg === '-cmd') cmds.push(ctx.args[++i] ?? '')
      else if (arg === '-init') initFile = ctx.args[++i]
      else if (arg === '--') {
        positional.push(...ctx.args.slice(i + 1))
        break
      } else if (arg.startsWith('-')) throw new CommandError('unknown option: ' + arg, 1)
      else positional.push(arg)
    }

    const dbArg = positional[0]
    const sqlArgs = positional.slice(1)
    const dbPath =
      dbArg === undefined || dbArg === '' || dbArg === ':memory:' ? undefined : ctx.resolve(dbArg)

    let initialBytes: Uint8Array | undefined
    if (dbPath !== undefined) {
      const info = await ctx.fs.stat(dbPath)
      if (info?.kind === 'directory')
        throw new CommandError('Error: unable to open database "' + dbArg + '": Is a directory', 1)
      if (info?.kind === 'file' && info.size > 0) initialBytes = await ctx.fs.read(dbPath)
      else if (!info && readonly)
        throw new CommandError(
          'Error: unable to open database "' + dbArg + '": unable to open database file',
          1,
        )
    }

    const driver = await resolveDriver(options)
    const db = driver.open(initialBytes)
    const state: State = {
      bail,
      colSep,
      db,
      dbPath,
      dirty: false,
      echo,
      headers,
      insertTable: 'table',
      mode,
      nullValue,
      onceFile: undefined,
      outputFile: undefined,
      quit: false,
      rowSep,
    }

    let status = 0
    try {
      if (initFile) {
        const initText = decode(await ctx.fs.read(ctx.resolve(initFile)))
        status = await runScript(ctx, state, initText)
      }
      for (const cmd of cmds) {
        if (state.quit) break
        const code = await runScript(ctx, state, cmd)
        if (code !== 0) {
          status = code
          if (state.bail) break
        }
      }
      if (!state.quit) {
        if (sqlArgs.length) {
          for (const sql of sqlArgs) {
            if (state.quit) break
            const code = await runScript(ctx, state, sql)
            if (code !== 0) {
              status = code
              if (state.bail) break
            }
          }
        } else {
          const stdinText = await ctx.stdin.text()
          if (stdinText.trim()) {
            const code = await runScript(ctx, state, stdinText)
            if (code !== 0) status = code
          }
        }
      }
      if (dbPath !== undefined && !readonly && (state.dirty || initialBytes === undefined)) {
        const outBytes = db.export()
        if (outBytes.length > 0 && (state.dirty || initialBytes === undefined)) {
          await mkdirs(ctx.fs, parentOf(dbPath))
          await ctx.fs.write(dbPath, outBytes)
        }
      }
    } finally {
      db.close()
    }
    return status
  }

  return { sqlite3 }
}
