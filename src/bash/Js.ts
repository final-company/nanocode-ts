export class RuntimeError extends Error {
  override readonly name = 'Js.RuntimeError'
}

export type ExecuteOptions = {
  filename?: string | undefined
  globals?: Record<string, unknown> | undefined
  importMeta?: Record<string, unknown> | undefined
  loadModule?: ModuleLoader | undefined
  loadModuleSync?: SyncModuleLoader | undefined
  maxSteps?: number | undefined
  module?: boolean | undefined
}

export type ExecuteResult = {
  exports: Record<string, unknown>
  value: unknown
}

export type ModuleLoader = (specifier: string, from: string) => Promise<Record<string, unknown>>

export type SyncModuleLoader = (specifier: string, from: string) => Record<string, unknown>

type TokenKind = 'eof' | 'ident' | 'number' | 'punct' | 'regex' | 'string' | 'template'

type Token = {
  col: number
  kind: TokenKind
  line: number
  newline: boolean
  value: string
}

const backtick = String.fromCharCode(96)

const multiPunct = [
  '>>>=',
  '===',
  '!==',
  '>>>',
  '<<=',
  '>>=',
  '**=',
  '&&=',
  '||=',
  '??=',
  '...',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '?.',
  '=>',
  '**',
  '++',
  '--',
  '<<',
  '>>',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
]

const assignOps = new Set([
  '=',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '**=',
  '&&=',
  '||=',
  '??=',
  '&=',
  '|=',
  '^=',
  '<<=',
  '>>=',
  '>>>=',
])

const regexPrevKeywords = new Set([
  'await',
  'case',
  'delete',
  'do',
  'else',
  'in',
  'instanceof',
  'new',
  'of',
  'return',
  'throw',
  'typeof',
  'void',
  'yield',
])

const regexPrevPunct = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '=',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '**=',
  '&&=',
  '||=',
  '??=',
  '&=',
  '|=',
  '^=',
  '<<=',
  '>>=',
  '>>>=',
  '==',
  '!=',
  '===',
  '!==',
  '<',
  '>',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '!',
  '~',
  '+',
  '-',
  '*',
  '/',
  '%',
  '**',
  '&',
  '|',
  '^',
  '<<',
  '>>',
  '>>>',
  '=>',
  '...',
])

function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  let i = source.startsWith('#!') ? source.indexOf('\n') : 0
  if (i < 0) return [{ col: 1, kind: 'eof', line: 1, newline: false, value: '' }]
  const n = source.length
  let sawNewline = false
  let line = 1
  let lineStart = 0
  const advanceLines = (from: number, to: number) => {
    for (let k = from; k < to; k++) {
      if (source[k] === '\n') {
        line++
        lineStart = k + 1
      }
    }
  }
  advanceLines(0, i)

  const push = (kind: TokenKind, value: string, start: number) => {
    tokens.push({ col: start - lineStart + 1, kind, line, newline: sawNewline, value })
    sawNewline = false
  }

  const canStartRegex = (): boolean => {
    const prev = tokens.at(-1)
    if (!prev) return true
    if (prev.kind === 'punct') return regexPrevPunct.has(prev.value)
    if (prev.kind === 'ident') return regexPrevKeywords.has(prev.value)
    return false
  }

  while (i < n) {
    const ch = source[i]!
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++
      continue
    }
    if (ch === '\n') {
      sawNewline = true
      i++
      line++
      lineStart = i
      continue
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i++
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') {
          sawNewline = true
          line++
          lineStart = i + 1
        }
        i++
      }
      i += 2
      continue
    }
    if (ch === '/' && canStartRegex()) {
      let j = i + 1
      let inClass = false
      let pattern = ''
      while (j < n) {
        const c = source[j]!
        if (c === '\\') {
          pattern += c + (source[j + 1] ?? '')
          j += 2
          continue
        }
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) {
          j++
          break
        }
        pattern += c
        j++
      }
      let flags = ''
      while (j < n && /[a-z]/i.test(source[j]!)) flags += source[j++]!
      push('regex', JSON.stringify([pattern, flags]), i)
      advanceLines(i, j)
      i = j
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      let j = i + 1
      let out = ''
      while (j < n && source[j] !== quote) {
        if (source[j] === '\\') {
          j++
          const esc = source[j++] ?? ''
          if (esc === '\n') continue
          if (esc === '\r') {
            if (source[j] === '\n') j++
            continue
          }
          if (esc === 'n') out += '\n'
          else if (esc === 'r') out += '\r'
          else if (esc === 't') out += '\t'
          else if (esc === 'b') out += '\b'
          else if (esc === 'f') out += '\f'
          else if (esc === 'v') out += '\v'
          else if (esc === '0') out += '\0'
          else if (esc === 'x') {
            out += String.fromCharCode(parseInt(source.slice(j, j + 2), 16))
            j += 2
          } else if (esc === 'u') {
            if (source[j] === '{') {
              const end = source.indexOf('}', j)
              out += String.fromCodePoint(parseInt(source.slice(j + 1, end), 16))
              j = end + 1
            } else {
              out += String.fromCharCode(parseInt(source.slice(j, j + 4), 16))
              j += 4
            }
          } else out += esc
        } else out += source[j++]!
      }
      push('string', out, i)
      advanceLines(i, j + 1)
      i = j + 1
      continue
    }
    if (ch === backtick) {
      let j = i + 1
      let raw = ''
      while (j < n && source[j] !== backtick) {
        if (source[j] === '\\') {
          raw += source[j]! + (source[j + 1] ?? '')
          j += 2
          continue
        }
        if (source[j] === '$' && source[j + 1] === '{') {
          raw += '$' + '{'
          j += 2
          let depth = 1
          while (j < n && depth > 0) {
            const c = source[j]!
            if (c === '/') {
              let k = j - 1
              while (
                k >= 0 &&
                (source[k] === ' ' ||
                  source[k] === '\t' ||
                  source[k] === '\n' ||
                  source[k] === '\r')
              )
                k--
              const prev = k >= 0 ? source[k]! : '('
              if ('(,=:[!&|?{;~+-*%^<>'.includes(prev)) {
                raw += source[j++]!
                let inClass = false
                while (j < n) {
                  const rc = source[j]!
                  if (rc === '\\') {
                    raw += rc + (source[j + 1] ?? '')
                    j += 2
                    continue
                  }
                  if (rc === '[') inClass = true
                  else if (rc === ']') inClass = false
                  else if (rc === '/' && !inClass) {
                    raw += source[j++]!
                    break
                  }
                  raw += source[j++]!
                }
                while (j < n && /[a-z]/i.test(source[j]!)) raw += source[j++]!
                continue
              }
            }
            if (c === '"' || c === "'" || c === backtick) {
              const q = c
              raw += c
              j++
              while (j < n && source[j] !== q) {
                if (source[j] === '\\') {
                  raw += source[j]! + (source[j + 1] ?? '')
                  j += 2
                } else raw += source[j++]!
              }
              raw += source[j++] ?? ''
              continue
            }
            if (c === '{') depth++
            else if (c === '}') depth--
            raw += c
            j++
          }
          continue
        }
        raw += source[j++]!
      }
      push('template', raw, i)
      advanceLines(i, j + 1)
      i = j + 1
      continue
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] ?? ''))) {
      let j = i
      if (source[j] === '0' && (source[j + 1] === 'x' || source[j + 1] === 'X')) {
        j += 2
        while (j < n && /[0-9a-fA-F_]/.test(source[j]!)) j++
      } else if (source[j] === '0' && (source[j + 1] === 'b' || source[j + 1] === 'B')) {
        j += 2
        while (j < n && /[01_]/.test(source[j]!)) j++
      } else if (source[j] === '0' && (source[j + 1] === 'o' || source[j + 1] === 'O')) {
        j += 2
        while (j < n && /[0-7_]/.test(source[j]!)) j++
      } else {
        while (j < n && /[0-9_]/.test(source[j]!)) j++
        if (source[j] === '.' && source[j + 1] !== '.') {
          j++
          while (j < n && /[0-9_]/.test(source[j]!)) j++
        }
        if (source[j] === 'e' || source[j] === 'E') {
          j++
          if (source[j] === '+' || source[j] === '-') j++
          while (j < n && /[0-9_]/.test(source[j]!)) j++
        }
      }
      if (source[j] === 'n') j++
      push('number', source.slice(i, j).replaceAll('_', ''), i)
      i = j
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1
      while (j < n && /[A-Za-z0-9_$]/.test(source[j]!)) j++
      push('ident', source.slice(i, j), i)
      i = j
      continue
    }
    const matched = multiPunct.find((p) => source.startsWith(p, i))
    if (matched) {
      push('punct', matched, i)
      i += matched.length
      continue
    }
    push('punct', ch, i)
    i++
  }

  push('eof', '', i)
  return tokens
}

type ParamSpec = {
  default?: Expr | undefined
  pattern: Pattern
  rest?: boolean | undefined
}

type Pattern =
  | {
      items: { default?: Expr | undefined; pattern: Pattern; rest?: boolean | undefined }[]
      kind: 'array'
    }
  | { kind: 'ident'; name: string }
  | {
      kind: 'object'
      props: {
        computed?: boolean | undefined
        default?: Expr | undefined
        key: Expr | string
        pattern: Pattern
      }[]
      rest?: string | undefined
    }

type ClassMember =
  | {
      computed?: boolean | undefined
      init?: Expr | undefined
      key: Expr | string
      kind: 'field'
      static?: boolean | undefined
    }
  | {
      accessor?: 'get' | 'set' | undefined
      async: boolean
      body: Stmt[]
      computed?: boolean | undefined
      generator?: boolean | undefined
      key: Expr | string
      kind: 'method'
      params: ParamSpec[]
      static?: boolean | undefined
    }

type ChainOp =
  | { args: { expr: Expr; spread?: boolean | undefined }[]; kind: 'call'; optional: boolean }
  | { computed: boolean; kind: 'member'; optional: boolean; property: Expr | string }

type Expr =
  | { items: { expr: Expr; spread?: boolean | undefined }[]; kind: 'array' }
  | { kind: 'assign'; left: Expr; op: string; right: Expr }
  | { arg: Expr; kind: 'await' }
  | { kind: 'binary'; left: Expr; op: string; right: Expr }
  | {
      args: { expr: Expr; spread?: boolean | undefined }[]
      callee: Expr
      kind: 'call'
      optional: boolean
    }
  | { base: Expr; kind: 'chain'; ops: ChainOp[] }
  | {
      kind: 'class'
      members: ClassMember[]
      name?: string | undefined
      superClass?: Expr | undefined
    }
  | { alternate: Expr; consequent: Expr; kind: 'cond'; test: Expr }
  | {
      arrow?: boolean | undefined
      async: boolean
      body: Expr | Stmt[]
      generator?: boolean | undefined
      kind: 'fn'
      name?: string | undefined
      params: ParamSpec[]
    }
  | { kind: 'ident'; name: string }
  | { arg: Expr; kind: 'import' }
  | { kind: 'importMeta' }
  | { kind: 'literal'; value: unknown }
  | { kind: 'logical'; left: Expr; op: string; right: Expr }
  | { computed: boolean; kind: 'member'; object: Expr; optional: boolean; property: Expr | string }
  | { args: { expr: Expr; spread?: boolean | undefined }[]; callee: Expr; kind: 'new' }
  | { kind: 'newTarget' }
  | {
      kind: 'object'
      props: (
        | { expr: Expr; kind: 'spread' }
        | {
            accessor?: 'get' | 'set' | undefined
            computed?: boolean | undefined
            key: Expr | string
            kind: 'prop'
            value: Expr
          }
      )[]
    }
  | { flags: string; kind: 'regex'; pattern: string }
  | { exprs: Expr[]; kind: 'seq' }
  | { kind: 'super' }
  | { exprs: Expr[]; kind: 'taggedTemplate'; quasis: string[]; raw: string[]; tag: Expr }
  | { exprs: Expr[]; kind: 'template'; quasis: string[]; raw: string[] }
  | { kind: 'this' }
  | { arg: Expr; kind: 'unary'; op: string }
  | { arg: Expr; kind: 'update'; op: string; prefix: boolean }
  | { arg?: Expr | undefined; delegate?: boolean | undefined; kind: 'yield' }

type Stmt =
  | { body: Stmt[]; kind: 'block' }
  | { kind: 'break'; label?: string | undefined }
  | { kind: 'class'; members: ClassMember[]; name: string; superClass?: Expr | undefined }
  | { kind: 'continue'; label?: string | undefined }
  | { body: Stmt; kind: 'doWhile'; test: Expr }
  | { kind: 'empty' }
  | {
      all?: boolean | undefined
      asName?: string | undefined
      decl?: Stmt | undefined
      kind: 'export'
      named?: { exported: string; local: string }[] | undefined
      source?: string | undefined
    }
  | { expr: Expr; kind: 'exportDefault' }
  | { expr: Expr; kind: 'expr' }
  | {
      async: boolean
      body: Stmt[]
      generator?: boolean | undefined
      kind: 'fn'
      name: string
      params: ParamSpec[]
    }
  | {
      body: Stmt
      init?: Expr | Stmt | undefined
      kind: 'for'
      test?: Expr | undefined
      update?: Expr | undefined
    }
  | {
      await?: boolean | undefined
      body: Stmt
      kind: 'forOf'
      left: Expr | Pattern
      mode: 'in' | 'of'
      right: Expr
      varKind?: 'const' | 'let' | 'var' | undefined
    }
  | { alternate?: Stmt | undefined; consequent: Stmt; kind: 'if'; test: Expr }
  | {
      defaultName?: string | undefined
      kind: 'import'
      named: { imported: string; local: string }[]
      namespace?: string | undefined
      source: string
    }
  | { body: Stmt; kind: 'labeled'; label: string }
  | { arg?: Expr | undefined; kind: 'return' }
  | { cases: { body: Stmt[]; test?: Expr | undefined }[]; discriminant: Expr; kind: 'switch' }
  | { arg: Expr; col: number; kind: 'throw'; line: number }
  | {
      block: Stmt[]
      catchBody?: Stmt[] | undefined
      catchParam?: Pattern | undefined
      finallyBody?: Stmt[] | undefined
      kind: 'try'
    }
  | {
      decls: { init?: Expr | undefined; pattern: Pattern }[]
      kind: 'var'
      varKind: 'const' | 'let' | 'var'
    }
  | { body: Stmt; kind: 'while'; test: Expr }

function decodeTemplateCooked(raw: string): string {
  let out = ''
  let i = 0
  while (i < raw.length) {
    if (raw[i] === '\\') {
      i++
      const esc = raw[i++] ?? ''
      if (esc === '\n') continue
      if (esc === '\r') {
        if (raw[i] === '\n') i++
        continue
      }
      if (esc === 'n') out += '\n'
      else if (esc === 'r') out += '\r'
      else if (esc === 't') out += '\t'
      else if (esc === 'b') out += '\b'
      else if (esc === 'f') out += '\f'
      else if (esc === 'v') out += '\v'
      else if (esc === '0') out += '\0'
      else if (esc === 'x') {
        out += String.fromCharCode(parseInt(raw.slice(i, i + 2), 16))
        i += 2
      } else if (esc === 'u') {
        if (raw[i] === '{') {
          const end = raw.indexOf('}', i)
          out += String.fromCodePoint(parseInt(raw.slice(i + 1, end), 16))
          i = end + 1
        } else {
          out += String.fromCharCode(parseInt(raw.slice(i, i + 4), 16))
          i += 4
        }
      } else out += esc
      continue
    }
    out += raw[i++]!
  }
  return out
}

function parseTemplateParts(raw: string): { exprs: Expr[]; quasis: string[]; raw: string[] } {
  const quasis: string[] = []
  const raws: string[] = []
  const exprs: Expr[] = []
  let i = 0
  let chunk = ''
  while (i < raw.length) {
    if (raw[i] === '\\') {
      chunk += raw[i]! + (raw[i + 1] ?? '')
      i += 2
      continue
    }
    if (raw[i] === '$' && raw[i + 1] === '{') {
      raws.push(chunk)
      quasis.push(decodeTemplateCooked(chunk))
      chunk = ''
      i += 2
      let depth = 1
      let sub = ''
      while (i < raw.length && depth > 0) {
        const c = raw[i]!
        if (c === '/') {
          let k = i - 1
          while (
            k >= 0 &&
            (raw[k] === ' ' || raw[k] === '\t' || raw[k] === '\n' || raw[k] === '\r')
          )
            k--
          const prev = k >= 0 ? raw[k]! : '('
          if ('(,=:[!&|?{;~+-*%^<>'.includes(prev)) {
            sub += raw[i++]!
            let inClass = false
            while (i < raw.length) {
              const rc = raw[i]!
              if (rc === '\\') {
                sub += rc + (raw[i + 1] ?? '')
                i += 2
                continue
              }
              if (rc === '[') inClass = true
              else if (rc === ']') inClass = false
              else if (rc === '/' && !inClass) {
                sub += raw[i++]!
                break
              }
              sub += raw[i++]!
            }
            while (i < raw.length && /[a-z]/i.test(raw[i]!)) sub += raw[i++]!
            continue
          }
        }
        if (c === '"' || c === "'" || c === backtick) {
          const q = c
          sub += c
          i++
          while (i < raw.length && raw[i] !== q) {
            if (raw[i] === '\\') {
              sub += raw[i]! + (raw[i + 1] ?? '')
              i += 2
            } else sub += raw[i++]!
          }
          sub += raw[i++] ?? ''
          continue
        }
        if (c === '{') depth++
        else if (c === '}') {
          depth--
          if (depth === 0) {
            i++
            break
          }
        }
        sub += c
        i++
      }
      exprs.push(createParser(sub).parseExpr())
      continue
    }
    chunk += raw[i++]!
  }
  raws.push(chunk)
  quasis.push(decodeTemplateCooked(chunk))
  return { exprs, quasis, raw: raws }
}

function exprToPattern(expr: Expr): Pattern | undefined {
  if (expr.kind === 'ident') return { kind: 'ident', name: expr.name }
  if (expr.kind === 'array') {
    const items: { default?: Expr | undefined; pattern: Pattern; rest?: boolean | undefined }[] = []
    for (const item of expr.items) {
      if (item.expr.kind === 'assign' && item.expr.op === '=') {
        const inner = exprToPattern(item.expr.left)
        if (!inner) return undefined
        items.push({
          default: item.expr.right,
          pattern: inner,
          ...(item.spread ? { rest: true } : {}),
        })
      } else {
        const inner = exprToPattern(item.expr)
        if (!inner) return undefined
        items.push({ pattern: inner, ...(item.spread ? { rest: true } : {}) })
      }
    }
    return { items, kind: 'array' }
  }
  if (expr.kind === 'object') {
    const props: {
      computed?: boolean | undefined
      default?: Expr | undefined
      key: Expr | string
      pattern: Pattern
    }[] = []
    let rest: string | undefined
    for (const prop of expr.props) {
      if (prop.kind === 'spread') {
        if (prop.expr.kind !== 'ident') return undefined
        rest = prop.expr.name
        continue
      }
      if (prop.value.kind === 'assign' && prop.value.op === '=') {
        const inner = exprToPattern(prop.value.left)
        if (!inner) return undefined
        props.push({
          ...(prop.computed ? { computed: true } : {}),
          default: prop.value.right,
          key: prop.key,
          pattern: inner,
        })
      } else {
        const inner = exprToPattern(prop.value)
        if (!inner) return undefined
        props.push({
          ...(prop.computed ? { computed: true } : {}),
          key: prop.key,
          pattern: inner,
        })
      }
    }
    return { kind: 'object', props, ...(rest ? { rest } : {}) }
  }
  return undefined
}

type ParserApi = {
  parseExpr(): Expr
  parseProgram(): Stmt[]
}

function createParser(source: string): ParserApi {
  const tokens = tokenize(source)
  let pos = 0

  const peek = (offset = 0): Token =>
    tokens[pos + offset] ?? { kind: 'eof', newline: false, value: '' }

  const next = (): Token => tokens[pos++] ?? { kind: 'eof', newline: false, value: '' }

  const is = (kind: TokenKind, value?: string): boolean => {
    const t = peek()
    return t.kind === kind && (value === undefined || t.value === value)
  }

  const eat = (kind: TokenKind, value?: string): boolean => {
    if (!is(kind, value)) return false
    pos++
    return true
  }

  const expect = (kind: TokenKind, value?: string): Token => {
    const t = next()
    if (t.kind !== kind || (value !== undefined && t.value !== value))
      throw new RuntimeError(
        'unexpected token ' + JSON.stringify(t.value || t.kind) + ', expected ' + (value ?? kind),
      )
    return t
  }

  const semi = (): void => {
    eat('punct', ';')
  }

  const canEndStmt = (): boolean =>
    is('punct', ';') || is('punct', '}') || is('eof') || peek().newline

  const parseProgram = (): Stmt[] => {
    const body: Stmt[] = []
    while (!is('eof')) body.push(parseStmt())
    return body
  }

  const parseStmt = (): Stmt => {
    if (eat('punct', ';')) return { kind: 'empty' }
    if (is('punct', '{')) return { body: parseBlock(), kind: 'block' }
    if (is('ident', 'import') && peek(1).value !== '(' && peek(1).value !== '.')
      return parseImport()
    if (is('ident', 'export')) return parseExport()
    if (is('ident', 'const') || is('ident', 'let') || is('ident', 'var')) {
      const stmt = parseVar()
      semi()
      return stmt
    }
    if (
      is('ident', 'function') ||
      (is('ident', 'async') &&
        !peek(1).newline &&
        peek(1).kind === 'ident' &&
        peek(1).value === 'function')
    )
      return parseFnStmt()
    if (is('ident', 'class')) return parseClassStmt()
    if (eat('ident', 'if')) {
      expect('punct', '(')
      const test = parseExpr()
      expect('punct', ')')
      const consequent = parseStmt()
      const alternate = eat('ident', 'else') ? parseStmt() : undefined
      return { ...(alternate ? { alternate } : {}), consequent, kind: 'if', test }
    }
    if (eat('ident', 'while')) {
      expect('punct', '(')
      const test = parseExpr()
      expect('punct', ')')
      return { body: parseStmt(), kind: 'while', test }
    }
    if (eat('ident', 'do')) {
      const body = parseStmt()
      expect('ident', 'while')
      expect('punct', '(')
      const test = parseExpr()
      expect('punct', ')')
      semi()
      return { body, kind: 'doWhile', test }
    }
    if (eat('ident', 'for')) return parseFor()
    if (eat('ident', 'switch')) return parseSwitch()
    if (eat('ident', 'try')) return parseTry()
    if (eat('ident', 'return')) {
      if (canEndStmt()) {
        semi()
        return { kind: 'return' }
      }
      const arg = parseExpr()
      semi()
      return { arg, kind: 'return' }
    }
    if (eat('ident', 'throw')) {
      const origin = tokens[pos - 1]!
      const arg = parseExpr()
      semi()
      return { arg, col: origin.col, kind: 'throw', line: origin.line }
    }
    if (eat('ident', 'break')) {
      const label = !canEndStmt() && is('ident') ? next().value : undefined
      semi()
      return { kind: 'break', ...(label ? { label } : {}) }
    }
    if (eat('ident', 'continue')) {
      const label = !canEndStmt() && is('ident') ? next().value : undefined
      semi()
      return { kind: 'continue', ...(label ? { label } : {}) }
    }
    if (is('ident') && peek(1).kind === 'punct' && peek(1).value === ':') {
      const label = next().value
      next()
      return { body: parseStmt(), kind: 'labeled', label }
    }
    const expr = parseExpr()
    semi()
    return { expr, kind: 'expr' }
  }

  const parseBlock = (): Stmt[] => {
    expect('punct', '{')
    const body: Stmt[] = []
    while (!is('punct', '}') && !is('eof')) body.push(parseStmt())
    expect('punct', '}')
    return body
  }

  const parseImport = (): Stmt => {
    expect('ident', 'import')
    if (is('string')) {
      const src = next().value
      semi()
      return { kind: 'import', named: [], source: src }
    }
    let defaultName: string | undefined
    let namespace: string | undefined
    const named: { imported: string; local: string }[] = []
    if (is('ident')) {
      defaultName = next().value
      eat('punct', ',')
    }
    if (eat('punct', '*')) {
      expect('ident', 'as')
      namespace = expect('ident').value
    } else if (eat('punct', '{')) {
      while (!is('punct', '}') && !is('eof')) {
        const imported = next().value
        const local = eat('ident', 'as') ? expect('ident').value : imported
        named.push({ imported, local })
        eat('punct', ',')
      }
      expect('punct', '}')
    }
    expect('ident', 'from')
    const src = expect('string').value
    semi()
    return {
      ...(defaultName ? { defaultName } : {}),
      kind: 'import',
      named,
      ...(namespace ? { namespace } : {}),
      source: src,
    }
  }

  const parseExport = (): Stmt => {
    expect('ident', 'export')
    if (eat('ident', 'default')) {
      if (
        is('ident', 'function') ||
        (is('ident', 'async') && !peek(1).newline && peek(1).value === 'function')
      )
        return { expr: parseFnExpr(), kind: 'exportDefault' }
      if (is('ident', 'class')) return { expr: parseClassExpr(), kind: 'exportDefault' }
      const expr = parseAssign()
      semi()
      return { expr, kind: 'exportDefault' }
    }
    if (eat('punct', '*')) {
      const asName = eat('ident', 'as') ? expect('ident').value : undefined
      expect('ident', 'from')
      const src = expect('string').value
      semi()
      return { all: true, ...(asName ? { asName } : {}), kind: 'export', source: src }
    }
    if (eat('punct', '{')) {
      const named: { exported: string; local: string }[] = []
      while (!is('punct', '}') && !is('eof')) {
        const local = next().value
        const exported = eat('ident', 'as') ? next().value : local
        named.push({ exported, local })
        eat('punct', ',')
      }
      expect('punct', '}')
      const src = eat('ident', 'from') ? expect('string').value : undefined
      semi()
      return { kind: 'export', named, ...(src ? { source: src } : {}) }
    }
    return { decl: parseStmt(), kind: 'export' }
  }

  const parseVar = (): Extract<Stmt, { kind: 'var' }> => {
    const varKind = next().value as 'const' | 'let' | 'var'
    const decls: { init?: Expr | undefined; pattern: Pattern }[] = []
    do {
      const pattern = parsePattern()
      const init = eat('punct', '=') ? parseAssign() : undefined
      decls.push({ ...(init ? { init } : {}), pattern })
    } while (eat('punct', ','))
    return { decls, kind: 'var', varKind }
  }

  const parsePattern = (): Pattern => {
    if (eat('punct', '[')) {
      const items: { default?: Expr | undefined; pattern: Pattern; rest?: boolean | undefined }[] =
        []
      while (!is('punct', ']') && !is('eof')) {
        if (is('punct', ',')) {
          items.push({ pattern: { kind: 'ident', name: '_' } })
          next()
          continue
        }
        const rest = eat('punct', '...')
        const pattern = parsePattern()
        const def = eat('punct', '=') ? parseAssign() : undefined
        items.push({ ...(def ? { default: def } : {}), pattern, ...(rest ? { rest: true } : {}) })
        eat('punct', ',')
      }
      expect('punct', ']')
      return { items, kind: 'array' }
    }
    if (eat('punct', '{')) {
      const props: {
        computed?: boolean | undefined
        default?: Expr | undefined
        key: Expr | string
        pattern: Pattern
      }[] = []
      let rest: string | undefined
      while (!is('punct', '}') && !is('eof')) {
        if (eat('punct', '...')) {
          rest = expect('ident').value
          eat('punct', ',')
          break
        }
        let computed = false
        let key: Expr | string
        if (eat('punct', '[')) {
          computed = true
          key = parseAssign()
          expect('punct', ']')
        } else key = next().value
        const pattern = eat('punct', ':')
          ? parsePattern()
          : ({ kind: 'ident', name: String(key) } as Pattern)
        const def = eat('punct', '=') ? parseAssign() : undefined
        props.push({
          ...(computed ? { computed: true } : {}),
          ...(def ? { default: def } : {}),
          key,
          pattern,
        })
        eat('punct', ',')
      }
      expect('punct', '}')
      return { kind: 'object', props, ...(rest ? { rest } : {}) }
    }
    return { kind: 'ident', name: expect('ident').value }
  }

  const parseParams = (): ParamSpec[] => {
    expect('punct', '(')
    const params: ParamSpec[] = []
    while (!is('punct', ')') && !is('eof')) {
      const rest = eat('punct', '...')
      const pattern = parsePattern()
      const def = eat('punct', '=') ? parseAssign() : undefined
      params.push({ ...(def ? { default: def } : {}), pattern, ...(rest ? { rest: true } : {}) })
      eat('punct', ',')
    }
    expect('punct', ')')
    return params
  }

  const parseFnStmt = (): Stmt => {
    const isAsync = eat('ident', 'async')
    expect('ident', 'function')
    const generator = eat('punct', '*')
    const name = expect('ident').value
    const params = parseParams()
    return {
      async: isAsync,
      body: parseBlock(),
      ...(generator ? { generator: true } : {}),
      kind: 'fn',
      name,
      params,
    }
  }

  const parseFnExpr = (): Extract<Expr, { kind: 'fn' }> => {
    const isAsync = eat('ident', 'async')
    expect('ident', 'function')
    const generator = eat('punct', '*')
    const name = is('ident') ? next().value : undefined
    const params = parseParams()
    return {
      async: isAsync,
      body: parseBlock(),
      ...(generator ? { generator: true } : {}),
      kind: 'fn',
      ...(name ? { name } : {}),
      params,
    }
  }

  const parseClassBody = (): ClassMember[] => {
    expect('punct', '{')
    const members: ClassMember[] = []
    while (!is('punct', '}') && !is('eof')) {
      if (eat('punct', ';')) continue
      const isStatic =
        is('ident', 'static') &&
        peek(1).value !== '(' &&
        peek(1).value !== '=' &&
        peek(1).value !== ';' &&
        peek(1).value !== '}'
      if (isStatic) next()
      let accessor: 'get' | 'set' | undefined
      if (
        (is('ident', 'get') || is('ident', 'set')) &&
        peek(1).value !== '(' &&
        peek(1).value !== '=' &&
        peek(1).value !== ';' &&
        peek(1).value !== '}'
      )
        accessor = next().value as 'get' | 'set'
      const isAsync =
        !accessor &&
        is('ident', 'async') &&
        !peek(1).newline &&
        peek(1).value !== '(' &&
        peek(1).value !== '=' &&
        peek(1).value !== ';' &&
        peek(1).value !== '}'
      if (isAsync) next()
      const generator = !accessor && eat('punct', '*')
      let computed = false
      let key: Expr | string
      if (eat('punct', '[')) {
        computed = true
        key = parseAssign()
        expect('punct', ']')
      } else key = next().value
      if (is('punct', '(')) {
        const params = parseParams()
        members.push({
          ...(accessor ? { accessor } : {}),
          async: isAsync,
          body: parseBlock(),
          ...(computed ? { computed: true } : {}),
          ...(generator ? { generator: true } : {}),
          key,
          kind: 'method',
          params,
          ...(isStatic ? { static: true } : {}),
        })
      } else {
        const init = eat('punct', '=') ? parseAssign() : undefined
        semi()
        members.push({
          ...(computed ? { computed: true } : {}),
          ...(init ? { init } : {}),
          key,
          kind: 'field',
          ...(isStatic ? { static: true } : {}),
        })
      }
    }
    expect('punct', '}')
    return members
  }

  const parseClassStmt = (): Stmt => {
    expect('ident', 'class')
    const name = expect('ident').value
    const superClass = eat('ident', 'extends') ? parseLeftHand() : undefined
    const members = parseClassBody()
    return { kind: 'class', members, name, ...(superClass ? { superClass } : {}) }
  }

  const parseClassExpr = (): Extract<Expr, { kind: 'class' }> => {
    expect('ident', 'class')
    const name = is('ident') && !is('ident', 'extends') ? next().value : undefined
    const superClass = eat('ident', 'extends') ? parseLeftHand() : undefined
    const members = parseClassBody()
    return {
      kind: 'class',
      members,
      ...(name ? { name } : {}),
      ...(superClass ? { superClass } : {}),
    }
  }

  const parseFor = (): Stmt => {
    const isAwait = eat('ident', 'await')
    expect('punct', '(')
    if (is('ident', 'const') || is('ident', 'let') || is('ident', 'var')) {
      const saved = pos
      const varKind = next().value as 'const' | 'let' | 'var'
      const pattern = parsePattern()
      if (is('ident', 'of') || is('ident', 'in')) {
        const mode = next().value as 'in' | 'of'
        const right = parseExpr()
        expect('punct', ')')
        return {
          ...(isAwait ? { await: true } : {}),
          body: parseStmt(),
          kind: 'forOf',
          left: pattern,
          mode,
          right,
          varKind,
        }
      }
      pos = saved
      const init = parseVar()
      expect('punct', ';')
      const test = is('punct', ';') ? undefined : parseExpr()
      expect('punct', ';')
      const update = is('punct', ')') ? undefined : parseExpr()
      expect('punct', ')')
      return {
        body: parseStmt(),
        init,
        kind: 'for',
        ...(test ? { test } : {}),
        ...(update ? { update } : {}),
      }
    }
    if (!is('punct', ';')) {
      const saved = pos
      const lhs = parseLeftHand()
      if (is('ident', 'of') || is('ident', 'in')) {
        const mode = next().value as 'in' | 'of'
        const right = parseExpr()
        expect('punct', ')')
        return {
          ...(isAwait ? { await: true } : {}),
          body: parseStmt(),
          kind: 'forOf',
          left: lhs,
          mode,
          right,
        }
      }
      pos = saved
    }
    const init = is('punct', ';') ? undefined : parseExpr()
    expect('punct', ';')
    const test = is('punct', ';') ? undefined : parseExpr()
    expect('punct', ';')
    const update = is('punct', ')') ? undefined : parseExpr()
    expect('punct', ')')
    return {
      body: parseStmt(),
      ...(init ? { init } : {}),
      kind: 'for',
      ...(test ? { test } : {}),
      ...(update ? { update } : {}),
    }
  }

  const parseSwitch = (): Stmt => {
    expect('punct', '(')
    const discriminant = parseExpr()
    expect('punct', ')')
    expect('punct', '{')
    const cases: { body: Stmt[]; test?: Expr | undefined }[] = []
    while (!is('punct', '}') && !is('eof')) {
      let test: Expr | undefined
      if (eat('ident', 'case')) {
        test = parseExpr()
        expect('punct', ':')
      } else {
        expect('ident', 'default')
        expect('punct', ':')
      }
      const body: Stmt[] = []
      while (!is('ident', 'case') && !is('ident', 'default') && !is('punct', '}') && !is('eof'))
        body.push(parseStmt())
      cases.push({ body, ...(test ? { test } : {}) })
    }
    expect('punct', '}')
    return { cases, discriminant, kind: 'switch' }
  }

  const parseTry = (): Stmt => {
    const block = parseBlock()
    let catchParam: Pattern | undefined
    let catchBody: Stmt[] | undefined
    let finallyBody: Stmt[] | undefined
    if (eat('ident', 'catch')) {
      if (eat('punct', '(')) {
        catchParam = parsePattern()
        expect('punct', ')')
      }
      catchBody = parseBlock()
    }
    if (eat('ident', 'finally')) finallyBody = parseBlock()
    return {
      block,
      ...(catchBody ? { catchBody } : {}),
      ...(catchParam ? { catchParam } : {}),
      ...(finallyBody ? { finallyBody } : {}),
      kind: 'try',
    }
  }

  const parseExpr = (): Expr => {
    const first = parseAssign()
    if (!is('punct', ',')) return first
    const exprs = [first]
    while (eat('punct', ',')) exprs.push(parseAssign())
    return { exprs, kind: 'seq' }
  }

  const tryArrow = (): Expr | undefined => {
    const saved = pos
    const isAsync = eat('ident', 'async')
    if (isAsync && peek().newline) {
      pos = saved
      return undefined
    }
    if (is('ident') && !peek(1).newline && peek(1).kind === 'punct' && peek(1).value === '=>') {
      const name = next().value
      next()
      return {
        arrow: true,
        async: isAsync,
        body: is('punct', '{') ? parseBlock() : parseAssign(),
        kind: 'fn',
        params: [{ pattern: { kind: 'ident', name } }],
      }
    }
    if (is('punct', '(')) {
      let params: ParamSpec[] | undefined
      try {
        params = parseParams()
      } catch {
        params = undefined
      }
      if (params && !peek().newline && eat('punct', '=>'))
        return {
          arrow: true,
          async: isAsync,
          body: is('punct', '{') ? parseBlock() : parseAssign(),
          kind: 'fn',
          params,
        }
    }
    pos = saved
    return undefined
  }

  const parseAssign = (): Expr => {
    if (eat('ident', 'yield')) {
      if (canEndStmt() || is('punct', ')') || is('punct', ']') || is('punct', ','))
        return { kind: 'yield' }
      const delegate = eat('punct', '*')
      const arg = parseAssign()
      return { arg, ...(delegate ? { delegate: true } : {}), kind: 'yield' }
    }
    const arrow = tryArrow()
    if (arrow) return arrow
    const left = parseCond()
    const op = peek()
    if (op.kind === 'punct' && assignOps.has(op.value)) {
      next()
      return { kind: 'assign', left, op: op.value, right: parseAssign() }
    }
    return left
  }

  const parseCond = (): Expr => {
    const test = parseNullish()
    if (!eat('punct', '?')) return test
    const consequent = parseAssign()
    expect('punct', ':')
    return { alternate: parseAssign(), consequent, kind: 'cond', test }
  }

  const parseNullish = (): Expr => {
    let left = parseOr()
    while (eat('punct', '??')) left = { kind: 'logical', left, op: '??', right: parseOr() }
    return left
  }

  const parseOr = (): Expr => {
    let left = parseAnd()
    while (eat('punct', '||')) left = { kind: 'logical', left, op: '||', right: parseAnd() }
    return left
  }

  const parseAnd = (): Expr => {
    let left = parseBitOr()
    while (eat('punct', '&&')) left = { kind: 'logical', left, op: '&&', right: parseBitOr() }
    return left
  }

  const parseBitOr = (): Expr => {
    let left = parseBitXor()
    while (eat('punct', '|')) left = { kind: 'binary', left, op: '|', right: parseBitXor() }
    return left
  }

  const parseBitXor = (): Expr => {
    let left = parseBitAnd()
    while (eat('punct', '^')) left = { kind: 'binary', left, op: '^', right: parseBitAnd() }
    return left
  }

  const parseBitAnd = (): Expr => {
    let left = parseEq()
    while (eat('punct', '&')) left = { kind: 'binary', left, op: '&', right: parseEq() }
    return left
  }

  const parseEq = (): Expr => {
    let left = parseRel()
    while (is('punct', '==') || is('punct', '!=') || is('punct', '===') || is('punct', '!==')) {
      const op = next().value
      left = { kind: 'binary', left, op, right: parseRel() }
    }
    return left
  }

  const parseRel = (): Expr => {
    let left = parseShift()
    while (
      is('punct', '<') ||
      is('punct', '<=') ||
      is('punct', '>') ||
      is('punct', '>=') ||
      is('ident', 'in') ||
      is('ident', 'instanceof')
    ) {
      const op = next().value
      left = { kind: 'binary', left, op, right: parseShift() }
    }
    return left
  }

  const parseShift = (): Expr => {
    let left = parseAdd()
    while (is('punct', '<<') || is('punct', '>>') || is('punct', '>>>')) {
      const op = next().value
      left = { kind: 'binary', left, op, right: parseAdd() }
    }
    return left
  }

  const parseAdd = (): Expr => {
    let left = parseMul()
    while (is('punct', '+') || is('punct', '-')) {
      const op = next().value
      left = { kind: 'binary', left, op, right: parseMul() }
    }
    return left
  }

  const parseMul = (): Expr => {
    let left = parseExp()
    while (is('punct', '*') || is('punct', '/') || is('punct', '%')) {
      const op = next().value
      left = { kind: 'binary', left, op, right: parseExp() }
    }
    return left
  }

  const parseExp = (): Expr => {
    const left = parseUnary()
    if (eat('punct', '**')) return { kind: 'binary', left, op: '**', right: parseExp() }
    return left
  }

  const parseUnary = (): Expr => {
    if (eat('ident', 'await')) return { arg: parseUnary(), kind: 'await' }
    if (
      is('punct', '!') ||
      is('punct', '-') ||
      is('punct', '+') ||
      is('punct', '~') ||
      is('ident', 'typeof') ||
      is('ident', 'void') ||
      is('ident', 'delete')
    ) {
      const op = next().value
      return { arg: parseUnary(), kind: 'unary', op }
    }
    if (is('punct', '++') || is('punct', '--')) {
      const op = next().value
      return { arg: parseUnary(), kind: 'update', op, prefix: true }
    }
    const expr = parseLeftHand()
    if (!peek().newline && (is('punct', '++') || is('punct', '--'))) {
      const op = next().value
      return { arg: expr, kind: 'update', op, prefix: false }
    }
    return expr
  }

  const parseArgs = (): { expr: Expr; spread?: boolean | undefined }[] => {
    expect('punct', '(')
    const args: { expr: Expr; spread?: boolean | undefined }[] = []
    while (!is('punct', ')') && !is('eof')) {
      const spread = eat('punct', '...')
      args.push({ expr: parseAssign(), ...(spread ? { spread: true } : {}) })
      eat('punct', ',')
    }
    expect('punct', ')')
    return args
  }

  const parseLeftHand = (): Expr => {
    if (eat('ident', 'new')) {
      if (eat('punct', '.')) {
        expect('ident', 'target')
        return parseCalls({ kind: 'newTarget' })
      }
      let callee = parsePrimary()
      while (is('punct', '.') || is('punct', '[')) {
        if (eat('punct', '.'))
          callee = {
            computed: false,
            kind: 'member',
            object: callee,
            optional: false,
            property: next().value,
          }
        else {
          next()
          const property = parseExpr()
          expect('punct', ']')
          callee = { computed: true, kind: 'member', object: callee, optional: false, property }
        }
      }
      const args = is('punct', '(') ? parseArgs() : []
      return parseCalls({ args, callee, kind: 'new' })
    }
    return parseCalls(parsePrimary())
  }

  const parseCalls = (base: Expr): Expr => {
    let expr = base
    let hasOptional = false
    const ops: ChainOp[] = []

    const flushChain = (): Expr => {
      if (!hasOptional) return expr
      const chained: Expr = { base: expr, kind: 'chain', ops: ops.slice() }
      ops.length = 0
      hasOptional = false
      return chained
    }

    for (;;) {
      if (eat('punct', '?.')) {
        hasOptional = true
        if (is('punct', '(')) ops.push({ args: parseArgs(), kind: 'call', optional: true })
        else if (eat('punct', '[')) {
          const property = parseExpr()
          expect('punct', ']')
          ops.push({ computed: true, kind: 'member', optional: true, property })
        } else ops.push({ computed: false, kind: 'member', optional: true, property: next().value })
        continue
      }
      if (eat('punct', '.')) {
        const property = next().value
        if (hasOptional) ops.push({ computed: false, kind: 'member', optional: false, property })
        else expr = { computed: false, kind: 'member', object: expr, optional: false, property }
        continue
      }
      if (eat('punct', '[')) {
        const property = parseExpr()
        expect('punct', ']')
        if (hasOptional) ops.push({ computed: true, kind: 'member', optional: false, property })
        else expr = { computed: true, kind: 'member', object: expr, optional: false, property }
        continue
      }
      if (is('punct', '(')) {
        const args = parseArgs()
        if (hasOptional) ops.push({ args, kind: 'call', optional: false })
        else expr = { args, callee: expr, kind: 'call', optional: false }
        continue
      }
      if (is('template')) {
        expr = flushChain()
        const parts = parseTemplateParts(next().value)
        expr = {
          exprs: parts.exprs,
          kind: 'taggedTemplate',
          quasis: parts.quasis,
          raw: parts.raw,
          tag: expr,
        }
        continue
      }
      break
    }
    return flushChain()
  }

  const parsePrimary = (): Expr => {
    const tok = peek()
    if (tok.kind === 'number') {
      next()
      return {
        kind: 'literal',
        value: tok.value.endsWith('n') ? BigInt(tok.value.slice(0, -1)) : Number(tok.value),
      }
    }
    if (tok.kind === 'string') {
      next()
      return { kind: 'literal', value: tok.value }
    }
    if (tok.kind === 'template') {
      next()
      const parts = parseTemplateParts(tok.value)
      return { exprs: parts.exprs, kind: 'template', quasis: parts.quasis, raw: parts.raw }
    }
    if (tok.kind === 'regex') {
      next()
      const [pattern, flags] = JSON.parse(tok.value) as [string, string]
      return { flags, kind: 'regex', pattern }
    }
    if (tok.kind === 'ident') {
      if (tok.value === 'true') {
        next()
        return { kind: 'literal', value: true }
      }
      if (tok.value === 'false') {
        next()
        return { kind: 'literal', value: false }
      }
      if (tok.value === 'null') {
        next()
        return { kind: 'literal', value: null }
      }
      if (tok.value === 'undefined') {
        next()
        return { kind: 'literal', value: undefined }
      }
      if (tok.value === 'this') {
        next()
        return { kind: 'this' }
      }
      if (tok.value === 'super') {
        next()
        return { kind: 'super' }
      }
      if (tok.value === 'class') return parseClassExpr()
      if (tok.value === 'import' && peek(1).value === '.') {
        next()
        next()
        expect('ident', 'meta')
        return { kind: 'importMeta' }
      }
      if (tok.value === 'import' && peek(1).value === '(') {
        next()
        expect('punct', '(')
        const arg = parseAssign()
        expect('punct', ')')
        return { arg, kind: 'import' }
      }
      if (
        tok.value === 'function' ||
        (tok.value === 'async' &&
          !peek(1).newline &&
          peek(1).kind === 'ident' &&
          peek(1).value === 'function')
      )
        return parseFnExpr()
      next()
      return { kind: 'ident', name: tok.value }
    }
    if (eat('punct', '(')) {
      const expr = parseExpr()
      expect('punct', ')')
      return expr
    }
    if (eat('punct', '[')) {
      const items: { expr: Expr; spread?: boolean | undefined }[] = []
      while (!is('punct', ']') && !is('eof')) {
        if (eat('punct', ',')) {
          items.push({ expr: { kind: 'literal', value: undefined } })
          continue
        }
        const spread = eat('punct', '...')
        items.push({ expr: parseAssign(), ...(spread ? { spread: true } : {}) })
        eat('punct', ',')
      }
      expect('punct', ']')
      return { items, kind: 'array' }
    }
    if (eat('punct', '{')) {
      const props: Extract<Expr, { kind: 'object' }>['props'] = []
      while (!is('punct', '}') && !is('eof')) {
        if (eat('punct', '...')) {
          props.push({ expr: parseAssign(), kind: 'spread' })
          eat('punct', ',')
          continue
        }
        let accessor: 'get' | 'set' | undefined
        if (
          (is('ident', 'get') || is('ident', 'set')) &&
          peek(1).value !== ':' &&
          peek(1).value !== ',' &&
          peek(1).value !== '}' &&
          peek(1).value !== '('
        )
          accessor = next().value as 'get' | 'set'
        const isAsync =
          !accessor &&
          is('ident', 'async') &&
          !peek(1).newline &&
          peek(1).value !== ':' &&
          peek(1).value !== ',' &&
          peek(1).value !== '}' &&
          peek(1).value !== '('
        if (isAsync) next()
        const generator = !accessor && eat('punct', '*')
        let computed = false
        let key: Expr | string
        if (eat('punct', '[')) {
          computed = true
          key = parseAssign()
          expect('punct', ']')
        } else key = next().value
        if (is('punct', '(')) {
          const params = parseParams()
          props.push({
            ...(accessor ? { accessor } : {}),
            ...(computed ? { computed: true } : {}),
            key,
            kind: 'prop',
            value: {
              async: isAsync,
              body: parseBlock(),
              ...(generator ? { generator: true } : {}),
              kind: 'fn',
              params,
            },
          })
        } else if (eat('punct', ':'))
          props.push({
            ...(computed ? { computed: true } : {}),
            key,
            kind: 'prop',
            value: parseAssign(),
          })
        else if (typeof key === 'string')
          props.push({ key, kind: 'prop', value: { kind: 'ident', name: key } })
        eat('punct', ',')
      }
      expect('punct', '}')
      return { kind: 'object', props }
    }
    throw new RuntimeError('unexpected token ' + JSON.stringify(tok.value || tok.kind))
  }

  return { parseExpr, parseProgram }
}

type Env = {
  fnScope?: boolean | undefined
  newTarget?: unknown
  parent: Env | null
  superCtor?: unknown
  superProto?: object | undefined
  thisVal?: unknown
  vars: Map<string, { const: boolean; value: unknown }>
}

type Signal =
  | { kind: 'break'; label?: string | undefined }
  | { kind: 'continue'; label?: string | undefined }
  | { kind: 'return'; value: unknown }

function envGet(env: Env, name: string): { found: boolean; value: unknown } {
  let cur: Env | null = env
  while (cur) {
    const e = cur.vars.get(name)
    if (e) return { found: true, value: e.value }
    cur = cur.parent
  }
  return { found: false, value: undefined }
}

function envFnScope(env: Env): Env {
  let cur: Env = env
  while (cur.parent && !cur.fnScope) cur = cur.parent
  return cur
}

function envSet(env: Env, name: string, value: unknown): void {
  let cur: Env | null = env
  while (cur) {
    const e = cur.vars.get(name)
    if (e) {
      if (e.const) throw new TypeError('Assignment to constant variable: ' + name)
      e.value = value
      return
    }
    cur = cur.parent
  }
  let root = env
  while (root.parent) root = root.parent
  root.vars.set(name, { const: false, value })
}

function envThis(env: Env): unknown {
  let cur: Env | null = env
  while (cur) {
    if ('thisVal' in cur) return cur.thisVal
    cur = cur.parent
  }
  return undefined
}

function envSuper(env: Env): { ctor: unknown; proto: object | undefined } {
  let cur: Env | null = env
  while (cur) {
    if ('superProto' in cur || 'superCtor' in cur)
      return { ctor: cur.superCtor, proto: cur.superProto }
    cur = cur.parent
  }
  return { ctor: undefined, proto: undefined }
}

function envNewTarget(env: Env): unknown {
  let cur: Env | null = env
  while (cur) {
    if ('newTarget' in cur) return cur.newTarget
    cur = cur.parent
  }
  return undefined
}

function collectVarNames(stmts: readonly Stmt[], out: Set<string>): void {
  const fromPattern = (pattern: Pattern) => {
    if (pattern.kind === 'ident') {
      out.add(pattern.name)
      return
    }
    if (pattern.kind === 'array') {
      for (const item of pattern.items) fromPattern(item.pattern)
      return
    }
    for (const prop of pattern.props) fromPattern(prop.pattern)
    if (pattern.rest) out.add(pattern.rest)
  }

  const visit = (stmt: Stmt): void => {
    switch (stmt.kind) {
      case 'var':
        if (stmt.varKind === 'var') for (const d of stmt.decls) fromPattern(d.pattern)
        return
      case 'block':
        for (const s of stmt.body) visit(s)
        return
      case 'if':
        visit(stmt.consequent)
        if (stmt.alternate) visit(stmt.alternate)
        return
      case 'while':
      case 'doWhile':
      case 'labeled':
        visit(stmt.body)
        return
      case 'for':
        if (stmt.init && 'varKind' in stmt.init && stmt.init.varKind === 'var') visit(stmt.init)
        visit(stmt.body)
        return
      case 'forOf':
        if (stmt.varKind === 'var' && 'kind' in stmt.left) {
          const left = stmt.left as Pattern
          if (left.kind === 'ident' || left.kind === 'array' || left.kind === 'object')
            fromPattern(left)
        }
        visit(stmt.body)
        return
      case 'switch':
        for (const c of stmt.cases) for (const s of c.body) visit(s)
        return
      case 'try':
        for (const s of stmt.block) visit(s)
        if (stmt.catchBody) for (const s of stmt.catchBody) visit(s)
        if (stmt.finallyBody) for (const s of stmt.finallyBody) visit(s)
        return
      default:
        return
    }
  }

  for (const stmt of stmts) visit(stmt)
}

function applyBinary(op: string, a: unknown, b: unknown): unknown {
  switch (op) {
    case '+':
      return typeof a === 'bigint' && typeof b === 'bigint' ? a + b : (a as string) + (b as string)
    case '-':
      return typeof a === 'bigint' && typeof b === 'bigint' ? a - b : (a as number) - (b as number)
    case '*':
      return typeof a === 'bigint' && typeof b === 'bigint' ? a * b : (a as number) * (b as number)
    case '/':
      return typeof a === 'bigint' && typeof b === 'bigint' ? a / b : (a as number) / (b as number)
    case '%':
      return typeof a === 'bigint' && typeof b === 'bigint' ? a % b : (a as number) % (b as number)
    case '**':
      return typeof a === 'bigint' && typeof b === 'bigint'
        ? a ** b
        : (a as number) ** (b as number)
    case '<':
      return (a as number) < (b as number)
    case '<=':
      return (a as number) <= (b as number)
    case '>':
      return (a as number) > (b as number)
    case '>=':
      return (a as number) >= (b as number)
    case '==':
      return a == b
    case '!=':
      return a != b
    case '===':
      return a === b
    case '!==':
      return a !== b
    case '&':
      return typeof a === 'bigint' && typeof b === 'bigint' ? a & b : (a as number) & (b as number)
    case '|':
      return typeof a === 'bigint' && typeof b === 'bigint' ? a | b : (a as number) | (b as number)
    case '^':
      return typeof a === 'bigint' && typeof b === 'bigint' ? a ^ b : (a as number) ^ (b as number)
    case '<<':
      return typeof a === 'bigint' && typeof b === 'bigint'
        ? a << b
        : (a as number) << (b as number)
    case '>>':
      return typeof a === 'bigint' && typeof b === 'bigint'
        ? a >> b
        : (a as number) >> (b as number)
    case '>>>':
      return (a as number) >>> (b as number)
    case 'in':
      return (a as string) in (b as object)
    case 'instanceof':
      return a instanceof (b as new (...args: unknown[]) => unknown)
    default:
      throw new RuntimeError('unsupported operator: ' + op)
  }
}

function defaultBuiltins(): Record<string, unknown> {
  return {
    AbortController,
    AbortSignal,
    Array,
    ArrayBuffer,
    BigInt,
    BigInt64Array,
    BigUint64Array,
    Blob,
    Boolean,
    DataView,
    Date,
    Error,
    EvalError,
    Float32Array,
    Float64Array,
    FormData,
    Headers,
    Infinity,
    Int16Array,
    Int32Array,
    Int8Array,
    Intl,
    JSON,
    Map,
    Math,
    NaN,
    Number,
    Object,
    Promise,
    Proxy,
    RangeError,
    ReadableStream,
    ReferenceError,
    Reflect,
    RegExp,
    Request,
    Response,
    Set,
    String,
    Symbol,
    SyntaxError,
    TextDecoder,
    TextEncoder,
    TransformStream,
    TypeError,
    URIError,
    URL,
    URLSearchParams,
    Uint16Array,
    Uint32Array,
    Uint8Array,
    Uint8ClampedArray,
    WeakMap,
    WeakSet,
    WritableStream,
    atob,
    btoa,
    clearInterval,
    clearTimeout,
    crypto,
    decodeURI,
    decodeURIComponent,
    encodeURI,
    encodeURIComponent,
    isFinite,
    isNaN,
    parseFloat,
    parseInt,
    performance,
    queueMicrotask,
    setInterval,
    setTimeout,
    structuredClone,
    undefined,
  }
}

function createRuntime(source: string, options: ExecuteOptions) {
  const program = createParser(source).parseProgram()
  const exportsObj: Record<string, unknown> = {}
  const maxSteps = options.maxSteps ?? 1_000_000
  const filename = options.filename ?? '<eval>'
  const importMeta: Record<string, unknown> = options.importMeta ?? {
    filename,
    url: filename.startsWith('/') ? 'file://' + encodeURI(filename) : filename,
  }
  let steps = 0
  const callFrames: string[] = []

  const attachStack = (thrown: unknown, line: number, col: number): unknown => {
    if (thrown instanceof Error) {
      const top = callFrames.at(-1)
      const loc = top
        ? top + ' (' + filename + ':' + line + ':' + col + ')'
        : filename + ':' + line + ':' + col
      thrown.stack = thrown.name + ': ' + thrown.message + '\n    at ' + loc
    }
    return thrown
  }

  const tick = () => {
    if (++steps > maxSteps) throw new RuntimeError('JavaScript execution step limit exceeded')
  }

  const rootEnv: Env = {
    fnScope: true,
    parent: null,
    thisVal: options.globals?.['globalThis'],
    vars: new Map(),
  }

  const globals: Record<string, unknown> = {
    ...defaultBuiltins(),
    ...options.globals,
  }

  for (const [k, v] of Object.entries(globals)) rootEnv.vars.set(k, { const: false, value: v })
  if (!rootEnv.vars.has('globalThis'))
    rootEnv.vars.set('globalThis', { const: false, value: globals })

  const hoisted = new Set<string>()
  collectVarNames(program, hoisted)
  for (const name of hoisted)
    if (!rootEnv.vars.has(name)) rootEnv.vars.set(name, { const: false, value: undefined })

  const bindPatternSync = (
    env: Env,
    pattern: Pattern,
    value: unknown,
    varKind: 'const' | 'let' | 'var' | null,
  ): void => {
    if (pattern.kind === 'ident') {
      if (varKind === 'var') envFnScope(env).vars.set(pattern.name, { const: false, value })
      else if (varKind) env.vars.set(pattern.name, { const: varKind === 'const', value })
      else envSet(env, pattern.name, value)
      return
    }
    if (pattern.kind === 'array') {
      const arr = Array.isArray(value) ? value : [...(value as Iterable<unknown>)]
      for (let i = 0; i < pattern.items.length; i++) {
        const item = pattern.items[i]!
        if (item.rest) {
          bindPatternSync(env, item.pattern, arr.slice(i), varKind)
          break
        }
        let v = arr[i]
        if (v === undefined && item.default) v = evalExprSync(env, item.default)
        bindPatternSync(env, item.pattern, v, varKind)
      }
      return
    }
    const obj = (value ?? {}) as Record<string, unknown>
    const used = new Set<string>()
    for (const prop of pattern.props) {
      const key = prop.computed ? String(evalExprSync(env, prop.key as Expr)) : String(prop.key)
      used.add(key)
      let v = obj[key]
      if (v === undefined && prop.default) v = evalExprSync(env, prop.default)
      bindPatternSync(env, prop.pattern, v, varKind)
    }
    if (pattern.rest) {
      const restObj: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(obj)) if (!used.has(k)) restObj[k] = v
      if (varKind === 'var')
        envFnScope(env).vars.set(pattern.rest, { const: false, value: restObj })
      else if (varKind) env.vars.set(pattern.rest, { const: varKind === 'const', value: restObj })
      else envSet(env, pattern.rest, restObj)
    }
  }

  const evalClassSync = (
    env: Env,
    spec: { members: ClassMember[]; name?: string | undefined; superClass?: Expr | undefined },
  ): unknown => {
    const superCtor = spec.superClass
      ? (evalExprSync(env, spec.superClass) as (new (...a: unknown[]) => object) | undefined)
      : undefined
    const superProto = superCtor ? (superCtor.prototype as object) : undefined
    const ctorMethod = spec.members.find(
      (m): m is Extract<ClassMember, { kind: 'method' }> =>
        m.kind === 'method' && !m.static && !m.computed && m.key === 'constructor',
    )
    const instanceFields = spec.members.filter(
      (m): m is Extract<ClassMember, { kind: 'field' }> => m.kind === 'field' && !m.static,
    )
    const runCtor = (
      initial: Record<string, unknown>,
      target: (new (...args: unknown[]) => unknown) | undefined,
      args: unknown[],
    ): unknown => {
      let instance: Record<string, unknown> = initial
      const initFields = (obj: Record<string, unknown>) => {
        for (const field of instanceFields) {
          const key = field.computed
            ? String(evalExprSync(env, field.key as Expr))
            : String(field.key)
          const fEnv: Env = { parent: env, superProto, thisVal: obj, vars: new Map() }
          obj[key] = field.init ? evalExprSync(fEnv, field.init) : undefined
        }
      }
      if (ctorMethod) {
        let calledSuper = !superCtor
        const superFn = (...sArgs: unknown[]) => {
          calledSuper = true
          if (superCtor) {
            const created = Reflect.construct(superCtor, sArgs, target ?? ctor) as Record<
              string,
              unknown
            >
            instance = created
            local.thisVal = instance
          }
          initFields(instance)
          return instance
        }
        const local: Env = {
          fnScope: true,
          newTarget: target,
          parent: env,
          superCtor: superFn,
          superProto,
          thisVal: instance,
          vars: new Map(),
        }
        local.vars.set('arguments', { const: false, value: args })
        const vars = new Set<string>()
        collectVarNames(ctorMethod.body, vars)
        for (const v of vars) local.vars.set(v, { const: false, value: undefined })
        for (let i = 0; i < ctorMethod.params.length; i++) {
          const param = ctorMethod.params[i]!
          if (param.rest) {
            bindPatternSync(local, param.pattern, args.slice(i), 'let')
            break
          }
          let val = args[i]
          if (val === undefined && param.default) val = evalExprSync(local, param.default)
          bindPatternSync(local, param.pattern, val, 'let')
        }
        if (calledSuper) initFields(instance)
        const sig = evalBlockSync(local, ctorMethod.body)
        if (sig?.kind === 'return' && sig.value && typeof sig.value === 'object') return sig.value
        return instance
      }
      if (superCtor) {
        instance = Reflect.construct(superCtor, args, target ?? ctor) as Record<string, unknown>
      }
      initFields(instance)
      return instance
    }
    const ctor = function (this: Record<string, unknown>, ...args: unknown[]): unknown {
      return runCtor(
        this,
        new.target as unknown as (new (...args: unknown[]) => unknown) | undefined,
        args,
      )
    }
    if (superCtor) {
      Object.setPrototypeOf(ctor.prototype, superCtor.prototype)
      Object.setPrototypeOf(ctor, superCtor)
    }
    if (spec.name) Object.defineProperty(ctor, 'name', { configurable: true, value: spec.name })
    for (const member of spec.members) {
      if (
        member.kind === 'method' &&
        !member.static &&
        !member.computed &&
        member.key === 'constructor'
      )
        continue
      const targetObj = (member.static ? ctor : ctor.prototype) as Record<string, unknown>
      const key = member.computed
        ? String(evalExprSync(env, member.key as Expr))
        : String(member.key)
      if (member.kind === 'field') {
        if (member.static) {
          const fEnv: Env = { parent: env, superProto: superCtor, thisVal: ctor, vars: new Map() }
          targetObj[key] = member.init ? evalExprSync(fEnv, member.init) : undefined
        }
        continue
      }
      const methodEnv: Env = {
        parent: env,
        superProto: member.static ? (superCtor as object | undefined) : superProto,
        vars: new Map(),
      }
      const fn = makeFn(methodEnv, {
        async: member.async,
        body: member.body,
        ...(member.generator ? { generator: true } : {}),
        params: member.params,
      })
      if (member.accessor) {
        const prev = Object.getOwnPropertyDescriptor(targetObj, key) ?? {
          configurable: true,
          enumerable: false,
        }
        Object.defineProperty(targetObj, key, {
          ...prev,
          ...(member.accessor === 'get'
            ? { get: fn as () => unknown }
            : { set: fn as (v: unknown) => void }),
        })
      } else targetObj[key] = fn
    }
    return ctor
  }

  let syncYieldSink: unknown[] | undefined

  const evalBlockSync = (env: Env, stmts: readonly Stmt[]): Signal | undefined => {
    for (const stmt of stmts)
      if (stmt.kind === 'fn') env.vars.set(stmt.name, { const: false, value: makeFn(env, stmt) })
    for (const stmt of stmts) {
      const sig = evalStmtSync(env, stmt)
      if (sig) return sig
    }
    return undefined
  }

  const evalStmtSync = (env: Env, stmt: Stmt, label?: string): Signal | undefined => {
    tick()
    switch (stmt.kind) {
      case 'empty':
        return undefined
      case 'block': {
        const sig = evalBlockSync({ parent: env, vars: new Map() }, stmt.body)
        if (sig?.kind === 'break' && label && sig.label === label) return undefined
        return sig
      }
      case 'labeled':
        return evalStmtSync(env, stmt.body, stmt.label)
      case 'expr':
        evalExprSync(env, stmt.expr)
        return undefined
      case 'var':
        for (const d of stmt.decls)
          bindPatternSync(
            env,
            d.pattern,
            d.init ? evalExprSync(env, d.init) : undefined,
            stmt.varKind,
          )
        return undefined
      case 'fn':
        env.vars.set(stmt.name, { const: false, value: makeFn(env, stmt) })
        return undefined
      case 'class':
        env.vars.set(stmt.name, { const: false, value: evalClassSync(env, stmt) })
        return undefined
      case 'if':
        if (evalExprSync(env, stmt.test)) return evalStmtSync(env, stmt.consequent)
        if (stmt.alternate) return evalStmtSync(env, stmt.alternate)
        return undefined
      case 'while':
        while (evalExprSync(env, stmt.test)) {
          tick()
          const sig = evalStmtSync(env, stmt.body)
          if (sig?.kind === 'break') {
            if (!sig.label || sig.label === label) break
            return sig
          }
          if (sig?.kind === 'continue') {
            if (!sig.label || sig.label === label) continue
            return sig
          }
          if (sig?.kind === 'return') return sig
        }
        return undefined
      case 'doWhile':
        do {
          tick()
          const sig = evalStmtSync(env, stmt.body)
          if (sig?.kind === 'break') {
            if (!sig.label || sig.label === label) break
            return sig
          }
          if (sig?.kind === 'continue') {
            if (!sig.label || sig.label === label) continue
            return sig
          }
          if (sig?.kind === 'return') return sig
        } while (evalExprSync(env, stmt.test))
        return undefined
      case 'for': {
        const loopEnv: Env = { parent: env, vars: new Map() }
        if (stmt.init) {
          if ('varKind' in stmt.init) evalStmtSync(loopEnv, stmt.init)
          else evalExprSync(loopEnv, stmt.init as Expr)
        }
        for (;;) {
          tick()
          if (stmt.test && !evalExprSync(loopEnv, stmt.test)) break
          const sig = evalStmtSync(loopEnv, stmt.body)
          if (sig?.kind === 'break') {
            if (!sig.label || sig.label === label) break
            return sig
          }
          if (sig?.kind === 'continue') {
            if (sig.label && sig.label !== label) return sig
          } else if (sig?.kind === 'return') return sig
          if (stmt.update) evalExprSync(loopEnv, stmt.update)
        }
        return undefined
      }
      case 'forOf': {
        const target = evalExprSync(env, stmt.right)
        const items: unknown[] =
          stmt.mode === 'in'
            ? (() => {
                const keys: string[] = []
                for (const k in (target ?? {}) as Record<string, unknown>) keys.push(k)
                return keys
              })()
            : [...(target as Iterable<unknown>)]
        for (const item of items) {
          tick()
          const iterEnv: Env = { parent: env, vars: new Map() }
          if (stmt.varKind) bindPatternSync(iterEnv, stmt.left as Pattern, item, stmt.varKind)
          else assignValueSync(iterEnv, stmt.left as Expr, item)
          const sig = evalStmtSync(iterEnv, stmt.body)
          if (sig?.kind === 'break') {
            if (!sig.label || sig.label === label) break
            return sig
          }
          if (sig?.kind === 'continue') {
            if (!sig.label || sig.label === label) continue
            return sig
          }
          if (sig?.kind === 'return') return sig
        }
        return undefined
      }
      case 'switch': {
        const val = evalExprSync(env, stmt.discriminant)
        let matched = false
        for (const c of stmt.cases) {
          if (!matched) {
            if (!c.test) matched = true
            else if (evalExprSync(env, c.test) === val) matched = true
          }
          if (matched) {
            const sig = evalBlockSync({ parent: env, vars: new Map() }, c.body)
            if (sig?.kind === 'break') {
              if (!sig.label || sig.label === label) break
              return sig
            }
            if (sig) return sig
          }
        }
        return undefined
      }
      case 'try': {
        let sig: Signal | undefined
        try {
          sig = evalBlockSync({ parent: env, vars: new Map() }, stmt.block)
        } catch (err) {
          if (stmt.catchBody) {
            const catchEnv: Env = { parent: env, vars: new Map() }
            if (stmt.catchParam) bindPatternSync(catchEnv, stmt.catchParam, err, 'let')
            sig = evalBlockSync(catchEnv, stmt.catchBody)
          } else {
            if (stmt.finallyBody) evalBlockSync({ parent: env, vars: new Map() }, stmt.finallyBody)
            throw err
          }
        }
        if (stmt.finallyBody) {
          const finSig = evalBlockSync({ parent: env, vars: new Map() }, stmt.finallyBody)
          if (finSig) return finSig
        }
        return sig
      }
      case 'return':
        return { kind: 'return', value: stmt.arg ? evalExprSync(env, stmt.arg) : undefined }
      case 'throw':
        throw attachStack(evalExprSync(env, stmt.arg), stmt.line, stmt.col)
      case 'break':
        return { kind: 'break', ...(stmt.label ? { label: stmt.label } : {}) }
      case 'continue':
        return { kind: 'continue', ...(stmt.label ? { label: stmt.label } : {}) }
      case 'import': {
        if (!options.loadModuleSync)
          throw new RuntimeError('import statement requires asynchronous execution')
        const mod = options.loadModuleSync(stmt.source, filename)
        if (stmt.defaultName)
          env.vars.set(stmt.defaultName, { const: true, value: mod['default'] ?? mod })
        if (stmt.namespace) env.vars.set(stmt.namespace, { const: true, value: mod })
        for (const item of stmt.named)
          env.vars.set(item.local, { const: true, value: mod[item.imported] })
        return undefined
      }
      case 'exportDefault':
        exportsObj['default'] = evalExprSync(env, stmt.expr)
        return undefined
      case 'export': {
        if (stmt.all && stmt.source) {
          if (!options.loadModuleSync)
            throw new RuntimeError('re-export requires asynchronous execution')
          const mod = options.loadModuleSync(stmt.source, filename)
          if (stmt.asName) exportsObj[stmt.asName] = mod
          else for (const [k, v] of Object.entries(mod)) if (k !== 'default') exportsObj[k] = v
          return undefined
        }
        if (stmt.source && stmt.named) {
          if (!options.loadModuleSync)
            throw new RuntimeError('re-export requires asynchronous execution')
          const mod = options.loadModuleSync(stmt.source, filename)
          for (const item of stmt.named) exportsObj[item.exported] = mod[item.local]
          return undefined
        }
        if (stmt.named) {
          for (const item of stmt.named) exportsObj[item.exported] = envGet(env, item.local).value
          return undefined
        }
        if (stmt.decl) {
          evalStmtSync(env, stmt.decl)
          if (stmt.decl.kind === 'var') {
            for (const d of stmt.decl.decls)
              if (d.pattern.kind === 'ident')
                exportsObj[d.pattern.name] = envGet(env, d.pattern.name).value
          } else if (stmt.decl.kind === 'fn' || stmt.decl.kind === 'class')
            exportsObj[stmt.decl.name] = envGet(env, stmt.decl.name).value
        }
        return undefined
      }
    }
  }

  const assignValueSync = (env: Env, left: Expr, value: unknown): unknown => {
    if (left.kind === 'ident') {
      envSet(env, left.name, value)
      return value
    }
    if (left.kind === 'member') {
      const obj = evalExprSync(env, left.object) as Record<string, unknown>
      const key = left.computed
        ? String(evalExprSync(env, left.property as Expr))
        : String(left.property)
      obj[key] = value
      return value
    }
    if (left.kind === 'array' || left.kind === 'object') {
      const pat = exprToPattern(left)
      if (!pat) throw new RuntimeError('invalid destructuring assignment target')
      bindPatternSync(env, pat, value, null)
      return value
    }
    throw new RuntimeError('invalid assignment target')
  }

  const assignToSync = (env: Env, left: Expr, op: string, right: Expr): unknown => {
    if (op === '=') return assignValueSync(env, left, evalExprSync(env, right))
    if (left.kind === 'ident') {
      const cur = envGet(env, left.name).value
      if (op === '&&=') return cur ? assignToSync(env, left, '=', right) : cur
      if (op === '||=') return cur ? cur : assignToSync(env, left, '=', right)
      if (op === '??=') return cur ?? assignToSync(env, left, '=', right)
      const next = applyBinary(op.slice(0, -1), cur, evalExprSync(env, right))
      envSet(env, left.name, next)
      return next
    }
    if (left.kind === 'member') {
      const obj = evalExprSync(env, left.object) as Record<string, unknown>
      const key = left.computed
        ? String(evalExprSync(env, left.property as Expr))
        : String(left.property)
      const cur = obj[key]
      if (op === '&&=') {
        if (!cur) return cur
        const v = evalExprSync(env, right)
        obj[key] = v
        return v
      }
      if (op === '||=') {
        if (cur) return cur
        const v = evalExprSync(env, right)
        obj[key] = v
        return v
      }
      if (op === '??=') {
        if (cur !== null && cur !== undefined) return cur
        const v = evalExprSync(env, right)
        obj[key] = v
        return v
      }
      const next = applyBinary(op.slice(0, -1), cur, evalExprSync(env, right))
      obj[key] = next
      return next
    }
    throw new RuntimeError('invalid assignment target')
  }

  const evalChainSync = (env: Env, base: Expr, ops: readonly ChainOp[]): unknown => {
    let cur = evalExprSync(env, base)
    let thisArg: unknown = undefined
    for (const op of ops) {
      if (op.kind === 'member') {
        if (cur === null || cur === undefined) return undefined
        const key = op.computed
          ? String(evalExprSync(env, op.property as Expr))
          : String(op.property)
        thisArg = cur
        cur = (cur as Record<string, unknown>)[key]
      } else {
        if (cur === null || cur === undefined) {
          if (op.optional) return undefined
          throw new TypeError(String(cur) + ' is not a function')
        }
        if (typeof cur !== 'function') throw new TypeError(String(cur) + ' is not a function')
        const args: unknown[] = []
        for (const a of op.args) {
          const v = evalExprSync(env, a.expr)
          if (a.spread) args.push(...(v as Iterable<unknown>))
          else args.push(v)
        }
        cur = (cur as (...a: unknown[]) => unknown).apply(thisArg, args)
        thisArg = undefined
      }
    }
    return cur
  }

  const evalExprSync = (env: Env, expr: Expr): unknown => {
    tick()
    switch (expr.kind) {
      case 'literal':
        return expr.value
      case 'regex':
        return new RegExp(expr.pattern, expr.flags)
      case 'template': {
        let out = expr.quasis[0] ?? ''
        for (let i = 0; i < expr.exprs.length; i++)
          out += String(evalExprSync(env, expr.exprs[i]!)) + (expr.quasis[i + 1] ?? '')
        return out
      }
      case 'taggedTemplate': {
        const tag = evalExprSync(env, expr.tag)
        if (typeof tag !== 'function') throw new TypeError(String(tag) + ' is not a function')
        const strings = Object.assign(expr.quasis.slice(), { raw: expr.raw.slice() })
        const vals = expr.exprs.map((e) => evalExprSync(env, e))
        return (tag as (...a: unknown[]) => unknown)(strings, ...vals)
      }
      case 'this':
        return envThis(env)
      case 'super':
        return envSuper(env).ctor
      case 'newTarget':
        return envNewTarget(env)
      case 'importMeta':
        return importMeta
      case 'ident': {
        const found = envGet(env, expr.name)
        if (found.found) return found.value
        const g = options.globals?.['window'] as Record<string, unknown> | undefined
        if (g && expr.name in g) return g[expr.name]
        throw new ReferenceError(expr.name + ' is not defined')
      }
      case 'array': {
        const out: unknown[] = []
        for (const item of expr.items) {
          const v = evalExprSync(env, item.expr)
          if (item.spread) out.push(...(v as Iterable<unknown>))
          else out.push(v)
        }
        return out
      }
      case 'object': {
        const out: Record<string, unknown> = {}
        for (const p of expr.props) {
          if (p.kind === 'spread') Object.assign(out, evalExprSync(env, p.expr))
          else {
            const key = p.computed ? String(evalExprSync(env, p.key as Expr)) : String(p.key)
            const val = evalExprSync(env, p.value)
            if (p.accessor) {
              const prev = Object.getOwnPropertyDescriptor(out, key) ?? {
                configurable: true,
                enumerable: true,
              }
              Object.defineProperty(out, key, {
                ...prev,
                ...(p.accessor === 'get'
                  ? { get: val as () => unknown }
                  : { set: val as (v: unknown) => void }),
              })
            } else out[key] = val
          }
        }
        return out
      }
      case 'fn':
        return makeFn(env, expr)
      case 'class':
        return evalClassSync(env, expr)
      case 'chain':
        return evalChainSync(env, expr.base, expr.ops)
      case 'member': {
        if (expr.object.kind === 'super') {
          const proto = envSuper(env).proto as Record<string, unknown> | undefined
          if (!proto) return undefined
          const key = expr.computed
            ? String(evalExprSync(env, expr.property as Expr))
            : String(expr.property)
          return Reflect.get(proto, key, envThis(env))
        }
        const obj = evalExprSync(env, expr.object)
        if (obj === null || obj === undefined) {
          if (expr.optional) return undefined
          throw new TypeError('cannot read property of ' + String(obj))
        }
        const key = expr.computed
          ? String(evalExprSync(env, expr.property as Expr))
          : String(expr.property)
        return (obj as Record<string, unknown>)[key]
      }
      case 'call': {
        let thisArg: unknown = undefined
        let fn: unknown
        if (expr.callee.kind === 'super') {
          fn = envSuper(env).ctor
        } else if (expr.callee.kind === 'member' && expr.callee.object.kind === 'super') {
          const proto = envSuper(env).proto as Record<string, unknown> | undefined
          const key = expr.callee.computed
            ? String(evalExprSync(env, expr.callee.property as Expr))
            : String(expr.callee.property)
          thisArg = envThis(env)
          fn = proto ? Reflect.get(proto, key, thisArg) : undefined
        } else if (expr.callee.kind === 'member') {
          const obj = evalExprSync(env, expr.callee.object)
          if (obj === null || obj === undefined) {
            if (expr.callee.optional || expr.optional) return undefined
            throw new TypeError('cannot call method on ' + String(obj))
          }
          const key = expr.callee.computed
            ? String(evalExprSync(env, expr.callee.property as Expr))
            : String(expr.callee.property)
          thisArg = obj
          fn = (obj as Record<string, unknown>)[key]
        } else fn = evalExprSync(env, expr.callee)
        if ((fn === null || fn === undefined) && expr.optional) return undefined
        if (typeof fn !== 'function') throw new TypeError(String(fn) + ' is not a function')
        const args: unknown[] = []
        for (const a of expr.args) {
          const v = evalExprSync(env, a.expr)
          if (a.spread) args.push(...(v as Iterable<unknown>))
          else args.push(v)
        }
        return (fn as (...a: unknown[]) => unknown).apply(thisArg, args)
      }
      case 'new': {
        const ctor = evalExprSync(env, expr.callee) as new (...a: unknown[]) => unknown
        const args: unknown[] = []
        for (const a of expr.args) {
          const v = evalExprSync(env, a.expr)
          if (a.spread) args.push(...(v as Iterable<unknown>))
          else args.push(v)
        }
        return new ctor(...args)
      }
      case 'yield': {
        if (!syncYieldSink) throw new RuntimeError('yield outside generator function')
        const v = expr.arg ? evalExprSync(env, expr.arg) : undefined
        if (expr.delegate) {
          for (const item of v as Iterable<unknown>) syncYieldSink.push(item)
        } else syncYieldSink.push(v)
        return undefined
      }
      case 'unary': {
        if (expr.op === 'typeof') {
          if (expr.arg.kind === 'ident') {
            const found = envGet(env, expr.arg.name)
            if (!found.found) {
              const g = options.globals?.['window'] as Record<string, unknown> | undefined
              return g && expr.arg.name in g ? typeof g[expr.arg.name] : 'undefined'
            }
            return typeof found.value
          }
          return typeof evalExprSync(env, expr.arg)
        }
        if (expr.op === 'delete' && expr.arg.kind === 'member') {
          const obj = evalExprSync(env, expr.arg.object) as Record<string, unknown>
          const key = expr.arg.computed
            ? String(evalExprSync(env, expr.arg.property as Expr))
            : String(expr.arg.property)
          return delete obj[key]
        }
        const v = evalExprSync(env, expr.arg)
        if (expr.op === '!') return !v
        if (expr.op === '-') return typeof v === 'bigint' ? -v : -(v as number)
        if (expr.op === '+') return +(v as number)
        if (expr.op === '~') return typeof v === 'bigint' ? ~v : ~(v as number)
        if (expr.op === 'void') return undefined
        return v
      }
      case 'update': {
        const delta = expr.op === '++' ? 1 : -1
        if (expr.arg.kind === 'ident') {
          const raw = envGet(env, expr.arg.name).value
          const cur = typeof raw === 'bigint' ? raw : Number(raw)
          const next = typeof cur === 'bigint' ? cur + BigInt(delta) : cur + delta
          envSet(env, expr.arg.name, next)
          return expr.prefix ? next : cur
        }
        if (expr.arg.kind === 'member') {
          const obj = evalExprSync(env, expr.arg.object) as Record<string, unknown>
          const key = expr.arg.computed
            ? String(evalExprSync(env, expr.arg.property as Expr))
            : String(expr.arg.property)
          const raw = obj[key]
          const cur = typeof raw === 'bigint' ? raw : Number(raw)
          const next = typeof cur === 'bigint' ? cur + BigInt(delta) : cur + delta
          obj[key] = next
          return expr.prefix ? next : cur
        }
        throw new RuntimeError('invalid update target')
      }
      case 'binary':
        return applyBinary(expr.op, evalExprSync(env, expr.left), evalExprSync(env, expr.right))
      case 'logical': {
        const l = evalExprSync(env, expr.left)
        if (expr.op === '&&') return l ? evalExprSync(env, expr.right) : l
        if (expr.op === '||') return l ? l : evalExprSync(env, expr.right)
        return l !== null && l !== undefined ? l : evalExprSync(env, expr.right)
      }
      case 'cond':
        return evalExprSync(env, expr.test)
          ? evalExprSync(env, expr.consequent)
          : evalExprSync(env, expr.alternate)
      case 'assign':
        return assignToSync(env, expr.left, expr.op, expr.right)
      case 'seq': {
        let last: unknown
        for (const e of expr.exprs) last = evalExprSync(env, e)
        return last
      }
      default:
        throw new RuntimeError('await/import inside synchronous function')
    }
  }

  const bindPattern = async (
    env: Env,
    pattern: Pattern,
    value: unknown,
    varKind: 'const' | 'let' | 'var' | null,
  ): Promise<void> => {
    if (pattern.kind === 'ident') {
      if (varKind === 'var') envFnScope(env).vars.set(pattern.name, { const: false, value })
      else if (varKind) env.vars.set(pattern.name, { const: varKind === 'const', value })
      else envSet(env, pattern.name, value)
      return
    }
    if (pattern.kind === 'array') {
      const arr = Array.isArray(value) ? value : [...(value as Iterable<unknown>)]
      for (let i = 0; i < pattern.items.length; i++) {
        const item = pattern.items[i]!
        if (item.rest) {
          await bindPattern(env, item.pattern, arr.slice(i), varKind)
          break
        }
        let v = arr[i]
        if (v === undefined && item.default) v = await evalExpr(env, item.default)
        await bindPattern(env, item.pattern, v, varKind)
      }
      return
    }
    const obj = (value ?? {}) as Record<string, unknown>
    const used = new Set<string>()
    for (const prop of pattern.props) {
      const key = prop.computed ? String(await evalExpr(env, prop.key as Expr)) : String(prop.key)
      used.add(key)
      let v = obj[key]
      if (v === undefined && prop.default) v = await evalExpr(env, prop.default)
      await bindPattern(env, prop.pattern, v, varKind)
    }
    if (pattern.rest) {
      const restObj: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(obj)) if (!used.has(k)) restObj[k] = v
      if (varKind === 'var')
        envFnScope(env).vars.set(pattern.rest, { const: false, value: restObj })
      else if (varKind) env.vars.set(pattern.rest, { const: varKind === 'const', value: restObj })
      else envSet(env, pattern.rest, restObj)
    }
  }

  const evalClass = async (
    env: Env,
    spec: { members: ClassMember[]; name?: string | undefined; superClass?: Expr | undefined },
  ): Promise<unknown> => {
    const superCtor = spec.superClass
      ? ((await evalExpr(env, spec.superClass)) as (new (...a: unknown[]) => object) | undefined)
      : undefined
    const superProto = superCtor ? (superCtor.prototype as object) : undefined
    const ctorMethod = spec.members.find(
      (m): m is Extract<ClassMember, { kind: 'method' }> =>
        m.kind === 'method' && !m.static && !m.computed && m.key === 'constructor',
    )
    const instanceFields = spec.members.filter(
      (m): m is Extract<ClassMember, { kind: 'field' }> => m.kind === 'field' && !m.static,
    )
    const runCtor = (
      initial: Record<string, unknown>,
      target: (new (...args: unknown[]) => unknown) | undefined,
      args: unknown[],
    ): unknown => {
      let instance: Record<string, unknown> = initial
      const initFields = (obj: Record<string, unknown>) => {
        for (const field of instanceFields) {
          const key = field.computed
            ? String(evalExprSync(env, field.key as Expr))
            : String(field.key)
          const fEnv: Env = { parent: env, superProto, thisVal: obj, vars: new Map() }
          obj[key] = field.init ? evalExprSync(fEnv, field.init) : undefined
        }
      }
      if (ctorMethod) {
        let calledSuper = !superCtor
        const superFn = (...sArgs: unknown[]) => {
          calledSuper = true
          if (superCtor) {
            const created = Reflect.construct(superCtor, sArgs, target ?? ctor) as Record<
              string,
              unknown
            >
            instance = created
            local.thisVal = instance
          }
          initFields(instance)
          return instance
        }
        const local: Env = {
          fnScope: true,
          newTarget: target,
          parent: env,
          superCtor: superFn,
          superProto,
          thisVal: instance,
          vars: new Map(),
        }
        local.vars.set('arguments', { const: false, value: args })
        const vars = new Set<string>()
        collectVarNames(ctorMethod.body, vars)
        for (const v of vars) local.vars.set(v, { const: false, value: undefined })
        for (let i = 0; i < ctorMethod.params.length; i++) {
          const param = ctorMethod.params[i]!
          if (param.rest) {
            bindPatternSync(local, param.pattern, args.slice(i), 'let')
            break
          }
          let val = args[i]
          if (val === undefined && param.default) val = evalExprSync(local, param.default)
          bindPatternSync(local, param.pattern, val, 'let')
        }
        if (calledSuper) initFields(instance)
        const sig = evalBlockSync(local, ctorMethod.body)
        if (sig?.kind === 'return' && sig.value && typeof sig.value === 'object') return sig.value
        return instance
      }
      if (superCtor) {
        instance = Reflect.construct(superCtor, args, target ?? ctor) as Record<string, unknown>
      }
      initFields(instance)
      return instance
    }
    const ctor = function (this: Record<string, unknown>, ...args: unknown[]): unknown {
      return runCtor(
        this,
        new.target as unknown as (new (...args: unknown[]) => unknown) | undefined,
        args,
      )
    }
    if (superCtor) {
      Object.setPrototypeOf(ctor.prototype, superCtor.prototype)
      Object.setPrototypeOf(ctor, superCtor)
    }
    if (spec.name) Object.defineProperty(ctor, 'name', { configurable: true, value: spec.name })
    for (const member of spec.members) {
      if (
        member.kind === 'method' &&
        !member.static &&
        !member.computed &&
        member.key === 'constructor'
      )
        continue
      const targetObj = (member.static ? ctor : ctor.prototype) as Record<string, unknown>
      const key = member.computed
        ? String(await evalExpr(env, member.key as Expr))
        : String(member.key)
      if (member.kind === 'field') {
        if (member.static) {
          const fEnv: Env = { parent: env, superProto: superCtor, thisVal: ctor, vars: new Map() }
          targetObj[key] = member.init ? await evalExpr(fEnv, member.init) : undefined
        }
        continue
      }
      const methodEnv: Env = {
        parent: env,
        superProto: member.static ? (superCtor as object | undefined) : superProto,
        vars: new Map(),
      }
      const fn = makeFn(methodEnv, {
        async: member.async,
        body: member.body,
        ...(member.generator ? { generator: true } : {}),
        params: member.params,
      })
      if (member.accessor) {
        const prev = Object.getOwnPropertyDescriptor(targetObj, key) ?? {
          configurable: true,
          enumerable: false,
        }
        Object.defineProperty(targetObj, key, {
          ...prev,
          ...(member.accessor === 'get'
            ? { get: fn as () => unknown }
            : { set: fn as (v: unknown) => void }),
        })
      } else targetObj[key] = fn
    }
    return ctor
  }

  const makeFn = (
    closure: Env,
    spec: {
      arrow?: boolean | undefined
      async: boolean
      body: Expr | Stmt[]
      generator?: boolean | undefined
      name?: string | undefined
      params: ParamSpec[]
    },
  ): ((...args: unknown[]) => unknown) => {
    if (spec.generator && !spec.async) {
      function* runGen(self: unknown, args: unknown[]): Generator<unknown> {
        const local: Env = {
          fnScope: true,
          parent: closure,
          thisVal: self,
          vars: new Map(),
        }
        local.vars.set('arguments', { const: false, value: args })
        if (spec.name) local.vars.set(spec.name, { const: true, value: genFn })
        if (Array.isArray(spec.body)) {
          const vars = new Set<string>()
          collectVarNames(spec.body, vars)
          for (const v of vars) local.vars.set(v, { const: false, value: undefined })
        }
        for (let i = 0; i < spec.params.length; i++) {
          const param = spec.params[i]!
          if (param.rest) {
            bindPatternSync(local, param.pattern, args.slice(i), 'let')
            break
          }
          let val = args[i]
          if (val === undefined && param.default) val = evalExprSync(local, param.default)
          bindPatternSync(local, param.pattern, val, 'let')
        }
        const collected: unknown[] = []
        const prevSink = syncYieldSink
        syncYieldSink = collected
        let retVal: unknown
        try {
          if (Array.isArray(spec.body)) {
            const sig = evalBlockSync(local, spec.body)
            retVal = sig?.kind === 'return' ? sig.value : undefined
          }
        } finally {
          syncYieldSink = prevSink
        }
        for (const item of collected) yield item
        return retVal
      }
      const genFn = function (this: unknown, ...args: unknown[]): Generator<unknown> {
        return runGen(this, args)
      }
      return genFn
    }

    if (spec.async) {
      const run = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
        const local: Env = {
          fnScope: true,
          parent: closure,
          ...(spec.arrow ? {} : { thisVal: this }),
          vars: new Map(),
        }
        if (!spec.arrow) local.vars.set('arguments', { const: false, value: args })
        if (spec.name) local.vars.set(spec.name, { const: true, value: run })
        if (Array.isArray(spec.body)) {
          const vars = new Set<string>()
          collectVarNames(spec.body, vars)
          for (const v of vars) local.vars.set(v, { const: false, value: undefined })
        }
        for (let i = 0; i < spec.params.length; i++) {
          const param = spec.params[i]!
          if (param.rest) {
            await bindPattern(local, param.pattern, args.slice(i), 'let')
            break
          }
          let val = args[i]
          if (val === undefined && param.default) val = await evalExpr(local, param.default)
          await bindPattern(local, param.pattern, val, 'let')
        }
        if (spec.name) callFrames.push(spec.name)
        try {
          if (!Array.isArray(spec.body)) return await evalExpr(local, spec.body)
          const sig = await evalBlock(local, spec.body)
          return sig?.kind === 'return' ? sig.value : undefined
        } finally {
          if (spec.name) callFrames.pop()
        }
      }
      return run
    }

    const runSync = function (this: unknown, ...args: unknown[]): unknown {
      const local: Env = {
        fnScope: true,
        ...(spec.arrow ? {} : { newTarget: new.target, thisVal: this }),
        parent: closure,
        vars: new Map(),
      }
      if (!spec.arrow) local.vars.set('arguments', { const: false, value: args })
      if (spec.name) local.vars.set(spec.name, { const: true, value: runSync })
      if (Array.isArray(spec.body)) {
        const vars = new Set<string>()
        collectVarNames(spec.body, vars)
        for (const v of vars) local.vars.set(v, { const: false, value: undefined })
      }
      for (let i = 0; i < spec.params.length; i++) {
        const param = spec.params[i]!
        if (param.rest) {
          bindPatternSync(local, param.pattern, args.slice(i), 'let')
          break
        }
        let val = args[i]
        if (val === undefined && param.default) val = evalExprSync(local, param.default)
        bindPatternSync(local, param.pattern, val, 'let')
      }
      if (spec.name) callFrames.push(spec.name)
      try {
        if (!Array.isArray(spec.body)) return evalExprSync(local, spec.body)
        const sig = evalBlockSync(local, spec.body)
        return sig?.kind === 'return' ? sig.value : undefined
      } finally {
        if (spec.name) callFrames.pop()
      }
    }
    return runSync
  }

  let lastValue: unknown

  const evalBlock = async (env: Env, stmts: readonly Stmt[]): Promise<Signal | undefined> => {
    for (const stmt of stmts)
      if (stmt.kind === 'fn') env.vars.set(stmt.name, { const: false, value: makeFn(env, stmt) })
    for (const stmt of stmts) {
      const sig = await evalStmt(env, stmt)
      if (sig) return sig
    }
    return undefined
  }

  const evalStmt = async (env: Env, stmt: Stmt, label?: string): Promise<Signal | undefined> => {
    tick()
    switch (stmt.kind) {
      case 'empty':
        return undefined
      case 'block': {
        const sig = await evalBlock({ parent: env, vars: new Map() }, stmt.body)
        if (sig?.kind === 'break' && label && sig.label === label) return undefined
        return sig
      }
      case 'labeled':
        return evalStmt(env, stmt.body, stmt.label)
      case 'expr':
        lastValue = await evalExpr(env, stmt.expr)
        return undefined
      case 'var':
        for (const d of stmt.decls)
          await bindPattern(
            env,
            d.pattern,
            d.init ? await evalExpr(env, d.init) : undefined,
            stmt.varKind,
          )
        return undefined
      case 'fn':
        env.vars.set(stmt.name, { const: false, value: makeFn(env, stmt) })
        return undefined
      case 'class':
        env.vars.set(stmt.name, { const: false, value: await evalClass(env, stmt) })
        return undefined
      case 'if':
        if (await evalExpr(env, stmt.test)) return evalStmt(env, stmt.consequent)
        if (stmt.alternate) return evalStmt(env, stmt.alternate)
        return undefined
      case 'while':
        while (await evalExpr(env, stmt.test)) {
          tick()
          const sig = await evalStmt(env, stmt.body)
          if (sig?.kind === 'break') {
            if (!sig.label || sig.label === label) break
            return sig
          }
          if (sig?.kind === 'continue') {
            if (!sig.label || sig.label === label) continue
            return sig
          }
          if (sig?.kind === 'return') return sig
        }
        return undefined
      case 'doWhile':
        do {
          tick()
          const sig = await evalStmt(env, stmt.body)
          if (sig?.kind === 'break') {
            if (!sig.label || sig.label === label) break
            return sig
          }
          if (sig?.kind === 'continue') {
            if (!sig.label || sig.label === label) continue
            return sig
          }
          if (sig?.kind === 'return') return sig
        } while (await evalExpr(env, stmt.test))
        return undefined
      case 'for': {
        const loopEnv: Env = { parent: env, vars: new Map() }
        if (stmt.init) {
          if ('varKind' in stmt.init) await evalStmt(loopEnv, stmt.init)
          else await evalExpr(loopEnv, stmt.init as Expr)
        }
        for (;;) {
          tick()
          if (stmt.test && !(await evalExpr(loopEnv, stmt.test))) break
          const sig = await evalStmt(loopEnv, stmt.body)
          if (sig?.kind === 'break') {
            if (!sig.label || sig.label === label) break
            return sig
          }
          if (sig?.kind === 'continue') {
            if (sig.label && sig.label !== label) return sig
          } else if (sig?.kind === 'return') return sig
          if (stmt.update) await evalExpr(loopEnv, stmt.update)
        }
        return undefined
      }
      case 'forOf': {
        const target = await evalExpr(env, stmt.right)
        if (stmt.await) {
          for await (const item of target as AsyncIterable<unknown>) {
            tick()
            const iterEnv: Env = { parent: env, vars: new Map() }
            if (stmt.varKind) await bindPattern(iterEnv, stmt.left as Pattern, item, stmt.varKind)
            else await assignValue(iterEnv, stmt.left as Expr, item)
            const sig = await evalStmt(iterEnv, stmt.body)
            if (sig?.kind === 'break') {
              if (!sig.label || sig.label === label) break
              return sig
            }
            if (sig?.kind === 'continue') {
              if (!sig.label || sig.label === label) continue
              return sig
            }
            if (sig?.kind === 'return') return sig
          }
          return undefined
        }
        const items: unknown[] =
          stmt.mode === 'in'
            ? (() => {
                const keys: string[] = []
                for (const k in (target ?? {}) as Record<string, unknown>) keys.push(k)
                return keys
              })()
            : [...(target as Iterable<unknown>)]
        for (const item of items) {
          tick()
          const iterEnv: Env = { parent: env, vars: new Map() }
          if (stmt.varKind) await bindPattern(iterEnv, stmt.left as Pattern, item, stmt.varKind)
          else await assignValue(iterEnv, stmt.left as Expr, item)
          const sig = await evalStmt(iterEnv, stmt.body)
          if (sig?.kind === 'break') {
            if (!sig.label || sig.label === label) break
            return sig
          }
          if (sig?.kind === 'continue') {
            if (!sig.label || sig.label === label) continue
            return sig
          }
          if (sig?.kind === 'return') return sig
        }
        return undefined
      }
      case 'switch': {
        const val = await evalExpr(env, stmt.discriminant)
        let matched = false
        for (const c of stmt.cases) {
          if (!matched) {
            if (!c.test) matched = true
            else if ((await evalExpr(env, c.test)) === val) matched = true
          }
          if (matched) {
            const sig = await evalBlock({ parent: env, vars: new Map() }, c.body)
            if (sig?.kind === 'break') {
              if (!sig.label || sig.label === label) break
              return sig
            }
            if (sig) return sig
          }
        }
        return undefined
      }
      case 'try': {
        let sig: Signal | undefined
        try {
          sig = await evalBlock({ parent: env, vars: new Map() }, stmt.block)
        } catch (err) {
          if (stmt.catchBody) {
            const catchEnv: Env = { parent: env, vars: new Map() }
            if (stmt.catchParam) await bindPattern(catchEnv, stmt.catchParam, err, 'let')
            sig = await evalBlock(catchEnv, stmt.catchBody)
          } else {
            if (stmt.finallyBody)
              await evalBlock({ parent: env, vars: new Map() }, stmt.finallyBody)
            throw err
          }
        }
        if (stmt.finallyBody) {
          const finSig = await evalBlock({ parent: env, vars: new Map() }, stmt.finallyBody)
          if (finSig) return finSig
        }
        return sig
      }
      case 'return':
        return { kind: 'return', value: stmt.arg ? await evalExpr(env, stmt.arg) : undefined }
      case 'throw':
        throw attachStack(await evalExpr(env, stmt.arg), stmt.line, stmt.col)
      case 'break':
        return { kind: 'break', ...(stmt.label ? { label: stmt.label } : {}) }
      case 'continue':
        return { kind: 'continue', ...(stmt.label ? { label: stmt.label } : {}) }
      case 'import': {
        if (!options.loadModule) throw new RuntimeError('import statement is not supported here')
        const mod = await options.loadModule(stmt.source, filename)
        if (stmt.defaultName)
          env.vars.set(stmt.defaultName, { const: true, value: mod['default'] ?? mod })
        if (stmt.namespace) env.vars.set(stmt.namespace, { const: true, value: mod })
        for (const item of stmt.named)
          env.vars.set(item.local, { const: true, value: mod[item.imported] })
        return undefined
      }
      case 'exportDefault':
        exportsObj['default'] = await evalExpr(env, stmt.expr)
        return undefined
      case 'export': {
        if (stmt.all && stmt.source) {
          if (!options.loadModule) throw new RuntimeError('re-export is not supported here')
          const mod = await options.loadModule(stmt.source, filename)
          if (stmt.asName) exportsObj[stmt.asName] = mod
          else for (const [k, v] of Object.entries(mod)) if (k !== 'default') exportsObj[k] = v
          return undefined
        }
        if (stmt.source && stmt.named) {
          if (!options.loadModule) throw new RuntimeError('re-export is not supported here')
          const mod = await options.loadModule(stmt.source, filename)
          for (const item of stmt.named) exportsObj[item.exported] = mod[item.local]
          return undefined
        }
        if (stmt.named) {
          for (const item of stmt.named) exportsObj[item.exported] = envGet(env, item.local).value
          return undefined
        }
        if (stmt.decl) {
          await evalStmt(env, stmt.decl)
          if (stmt.decl.kind === 'var') {
            for (const d of stmt.decl.decls)
              if (d.pattern.kind === 'ident')
                exportsObj[d.pattern.name] = envGet(env, d.pattern.name).value
          } else if (stmt.decl.kind === 'fn' || stmt.decl.kind === 'class')
            exportsObj[stmt.decl.name] = envGet(env, stmt.decl.name).value
        }
        return undefined
      }
    }
  }

  const assignValue = async (env: Env, left: Expr, value: unknown): Promise<unknown> => {
    if (left.kind === 'ident') {
      envSet(env, left.name, value)
      return value
    }
    if (left.kind === 'member') {
      const obj = (await evalExpr(env, left.object)) as Record<string, unknown>
      const key = left.computed
        ? String(await evalExpr(env, left.property as Expr))
        : String(left.property)
      obj[key] = value
      return value
    }
    if (left.kind === 'array' || left.kind === 'object') {
      const pat = exprToPattern(left)
      if (!pat) throw new RuntimeError('invalid destructuring assignment target')
      await bindPattern(env, pat, value, null)
      return value
    }
    throw new RuntimeError('invalid assignment target')
  }

  const assignTo = async (env: Env, left: Expr, op: string, right: Expr): Promise<unknown> => {
    if (op === '=') return assignValue(env, left, await evalExpr(env, right))
    if (left.kind === 'ident') {
      const cur = envGet(env, left.name).value
      if (op === '&&=') return cur ? assignTo(env, left, '=', right) : cur
      if (op === '||=') return cur ? cur : assignTo(env, left, '=', right)
      if (op === '??=') return cur ?? assignTo(env, left, '=', right)
      const next = applyBinary(op.slice(0, -1), cur, await evalExpr(env, right))
      envSet(env, left.name, next)
      return next
    }
    if (left.kind === 'member') {
      const obj = (await evalExpr(env, left.object)) as Record<string, unknown>
      const key = left.computed
        ? String(await evalExpr(env, left.property as Expr))
        : String(left.property)
      const cur = obj[key]
      if (op === '&&=') {
        if (!cur) return cur
        const v = await evalExpr(env, right)
        obj[key] = v
        return v
      }
      if (op === '||=') {
        if (cur) return cur
        const v = await evalExpr(env, right)
        obj[key] = v
        return v
      }
      if (op === '??=') {
        if (cur !== null && cur !== undefined) return cur
        const v = await evalExpr(env, right)
        obj[key] = v
        return v
      }
      const next = applyBinary(op.slice(0, -1), cur, await evalExpr(env, right))
      obj[key] = next
      return next
    }
    throw new RuntimeError('invalid assignment target')
  }

  const evalChain = async (env: Env, base: Expr, ops: readonly ChainOp[]): Promise<unknown> => {
    let cur = await evalExpr(env, base)
    let thisArg: unknown = undefined
    for (const op of ops) {
      if (op.kind === 'member') {
        if (cur === null || cur === undefined) return undefined
        const key = op.computed
          ? String(await evalExpr(env, op.property as Expr))
          : String(op.property)
        thisArg = cur
        cur = (cur as Record<string, unknown>)[key]
      } else {
        if (cur === null || cur === undefined) {
          if (op.optional) return undefined
          throw new TypeError(String(cur) + ' is not a function')
        }
        if (typeof cur !== 'function') throw new TypeError(String(cur) + ' is not a function')
        const args: unknown[] = []
        for (const a of op.args) {
          const v = await evalExpr(env, a.expr)
          if (a.spread) args.push(...(v as Iterable<unknown>))
          else args.push(v)
        }
        cur = (cur as (...a: unknown[]) => unknown).apply(thisArg, args)
        thisArg = undefined
      }
    }
    return cur
  }

  const evalExpr = async (env: Env, expr: Expr): Promise<unknown> => {
    tick()
    switch (expr.kind) {
      case 'literal':
        return expr.value
      case 'regex':
        return new RegExp(expr.pattern, expr.flags)
      case 'template': {
        let out = expr.quasis[0] ?? ''
        for (let i = 0; i < expr.exprs.length; i++)
          out += String(await evalExpr(env, expr.exprs[i]!)) + (expr.quasis[i + 1] ?? '')
        return out
      }
      case 'taggedTemplate': {
        const tag = await evalExpr(env, expr.tag)
        if (typeof tag !== 'function') throw new TypeError(String(tag) + ' is not a function')
        const strings = Object.assign(expr.quasis.slice(), { raw: expr.raw.slice() })
        const vals: unknown[] = []
        for (const e of expr.exprs) vals.push(await evalExpr(env, e))
        return (tag as (...a: unknown[]) => unknown)(strings, ...vals)
      }
      case 'this':
        return envThis(env)
      case 'super':
        return envSuper(env).ctor
      case 'newTarget':
        return envNewTarget(env)
      case 'importMeta':
        return importMeta
      case 'ident': {
        const found = envGet(env, expr.name)
        if (found.found) return found.value
        const g = options.globals?.['window'] as Record<string, unknown> | undefined
        if (g && expr.name in g) return g[expr.name]
        throw new ReferenceError(expr.name + ' is not defined')
      }
      case 'array': {
        const out: unknown[] = []
        for (const item of expr.items) {
          const v = await evalExpr(env, item.expr)
          if (item.spread) out.push(...(v as Iterable<unknown>))
          else out.push(v)
        }
        return out
      }
      case 'object': {
        const out: Record<string, unknown> = {}
        for (const p of expr.props) {
          if (p.kind === 'spread') Object.assign(out, await evalExpr(env, p.expr))
          else {
            const key = p.computed ? String(await evalExpr(env, p.key as Expr)) : String(p.key)
            const val = await evalExpr(env, p.value)
            if (p.accessor) {
              const prev = Object.getOwnPropertyDescriptor(out, key) ?? {
                configurable: true,
                enumerable: true,
              }
              Object.defineProperty(out, key, {
                ...prev,
                ...(p.accessor === 'get'
                  ? { get: val as () => unknown }
                  : { set: val as (v: unknown) => void }),
              })
            } else out[key] = val
          }
        }
        return out
      }
      case 'fn':
        return makeFn(env, expr)
      case 'class':
        return evalClass(env, expr)
      case 'chain':
        return evalChain(env, expr.base, expr.ops)
      case 'member': {
        if (expr.object.kind === 'super') {
          const proto = envSuper(env).proto as Record<string, unknown> | undefined
          if (!proto) return undefined
          const key = expr.computed
            ? String(await evalExpr(env, expr.property as Expr))
            : String(expr.property)
          return Reflect.get(proto, key, envThis(env))
        }
        const obj = await evalExpr(env, expr.object)
        if (obj === null || obj === undefined) {
          if (expr.optional) return undefined
          throw new TypeError('cannot read property of ' + String(obj))
        }
        const key = expr.computed
          ? String(await evalExpr(env, expr.property as Expr))
          : String(expr.property)
        return (obj as Record<string, unknown>)[key]
      }
      case 'call': {
        let thisArg: unknown = undefined
        let fn: unknown
        if (expr.callee.kind === 'super') {
          fn = envSuper(env).ctor
        } else if (expr.callee.kind === 'member' && expr.callee.object.kind === 'super') {
          const proto = envSuper(env).proto as Record<string, unknown> | undefined
          const key = expr.callee.computed
            ? String(await evalExpr(env, expr.callee.property as Expr))
            : String(expr.callee.property)
          thisArg = envThis(env)
          fn = proto ? Reflect.get(proto, key, thisArg) : undefined
        } else if (expr.callee.kind === 'member') {
          const obj = await evalExpr(env, expr.callee.object)
          if (obj === null || obj === undefined) {
            if (expr.callee.optional || expr.optional) return undefined
            throw new TypeError('cannot call method on ' + String(obj))
          }
          const key = expr.callee.computed
            ? String(await evalExpr(env, expr.callee.property as Expr))
            : String(expr.callee.property)
          thisArg = obj
          fn = (obj as Record<string, unknown>)[key]
        } else fn = await evalExpr(env, expr.callee)
        if ((fn === null || fn === undefined) && expr.optional) return undefined
        if (typeof fn !== 'function') throw new TypeError(String(fn) + ' is not a function')
        const args: unknown[] = []
        for (const a of expr.args) {
          const v = await evalExpr(env, a.expr)
          if (a.spread) args.push(...(v as Iterable<unknown>))
          else args.push(v)
        }
        return (fn as (...a: unknown[]) => unknown).apply(thisArg, args)
      }
      case 'new': {
        const ctor = (await evalExpr(env, expr.callee)) as new (...a: unknown[]) => unknown
        const args: unknown[] = []
        for (const a of expr.args) {
          const v = await evalExpr(env, a.expr)
          if (a.spread) args.push(...(v as Iterable<unknown>))
          else args.push(v)
        }
        return new ctor(...args)
      }
      case 'await':
        return await evalExpr(env, expr.arg)
      case 'import': {
        if (!options.loadModule) throw new RuntimeError('dynamic import is not supported here')
        const spec = String(await evalExpr(env, expr.arg))
        return options.loadModule(spec, filename)
      }
      case 'yield':
        throw new RuntimeError('yield outside generator function')
      case 'unary': {
        if (expr.op === 'typeof') {
          if (expr.arg.kind === 'ident') {
            const found = envGet(env, expr.arg.name)
            if (!found.found) {
              const g = options.globals?.['window'] as Record<string, unknown> | undefined
              return g && expr.arg.name in g ? typeof g[expr.arg.name] : 'undefined'
            }
            return typeof found.value
          }
          return typeof (await evalExpr(env, expr.arg))
        }
        if (expr.op === 'delete' && expr.arg.kind === 'member') {
          const obj = (await evalExpr(env, expr.arg.object)) as Record<string, unknown>
          const key = expr.arg.computed
            ? String(await evalExpr(env, expr.arg.property as Expr))
            : String(expr.arg.property)
          return delete obj[key]
        }
        const v = await evalExpr(env, expr.arg)
        if (expr.op === '!') return !v
        if (expr.op === '-') return typeof v === 'bigint' ? -v : -(v as number)
        if (expr.op === '+') return +(v as number)
        if (expr.op === '~') return typeof v === 'bigint' ? ~v : ~(v as number)
        if (expr.op === 'void') return undefined
        return v
      }
      case 'update': {
        const delta = expr.op === '++' ? 1 : -1
        if (expr.arg.kind === 'ident') {
          const raw = envGet(env, expr.arg.name).value
          const cur = typeof raw === 'bigint' ? raw : Number(raw)
          const next = typeof cur === 'bigint' ? cur + BigInt(delta) : cur + delta
          envSet(env, expr.arg.name, next)
          return expr.prefix ? next : cur
        }
        if (expr.arg.kind === 'member') {
          const obj = (await evalExpr(env, expr.arg.object)) as Record<string, unknown>
          const key = expr.arg.computed
            ? String(await evalExpr(env, expr.arg.property as Expr))
            : String(expr.arg.property)
          const raw = obj[key]
          const cur = typeof raw === 'bigint' ? raw : Number(raw)
          const next = typeof cur === 'bigint' ? cur + BigInt(delta) : cur + delta
          obj[key] = next
          return expr.prefix ? next : cur
        }
        throw new RuntimeError('invalid update target')
      }
      case 'binary':
        return applyBinary(expr.op, await evalExpr(env, expr.left), await evalExpr(env, expr.right))
      case 'logical': {
        const l = await evalExpr(env, expr.left)
        if (expr.op === '&&') return l ? evalExpr(env, expr.right) : l
        if (expr.op === '||') return l ? l : evalExpr(env, expr.right)
        return l !== null && l !== undefined ? l : evalExpr(env, expr.right)
      }
      case 'cond':
        return (await evalExpr(env, expr.test))
          ? evalExpr(env, expr.consequent)
          : evalExpr(env, expr.alternate)
      case 'assign':
        return assignTo(env, expr.left, expr.op, expr.right)
      case 'seq': {
        let last: unknown
        for (const e of expr.exprs) last = await evalExpr(env, e)
        return last
      }
    }
  }

  return {
    exportsObj,
    program,
    rootEnv,
    runAsync: async (): Promise<ExecuteResult> => {
      await evalBlock(rootEnv, program)
      return { exports: exportsObj, value: lastValue }
    },
    runSync: (): ExecuteResult => {
      let last: unknown
      for (const stmt of program)
        if (stmt.kind === 'fn')
          rootEnv.vars.set(stmt.name, { const: false, value: makeFn(rootEnv, stmt) })
      for (const stmt of program) {
        if (stmt.kind === 'expr') last = evalExprSync(rootEnv, stmt.expr)
        else evalStmtSync(rootEnv, stmt)
      }
      return { exports: exportsObj, value: last }
    },
  }
}

export function checkSyntax(source: string): void {
  createParser(source).parseProgram()
}

export async function execute(
  source: string,
  options: ExecuteOptions = {},
): Promise<ExecuteResult> {
  return createRuntime(source, options).runAsync()
}

export function executeSync(source: string, options: ExecuteOptions = {}): ExecuteResult {
  return createRuntime(source, options).runSync()
}
