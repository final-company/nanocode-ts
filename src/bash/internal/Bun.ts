import * as FileSystem from '../FileSystem.ts'
import { decode, encode } from './Fs.ts'

type SpanKind =
  | 'comment'
  | 'ident'
  | 'nl'
  | 'number'
  | 'punct'
  | 'regex'
  | 'string'
  | 'template'
  | 'ws'

type Span = {
  end: number
  kind: SpanKind
  start: number
  text: string
}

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
  '!',
  '!=',
  '!==',
  '%',
  '&',
  '&&',
  '(',
  '*',
  '+',
  ',',
  '-',
  '/',
  ':',
  ';',
  '<',
  '<=',
  '=',
  '==',
  '===',
  '=>',
  '>',
  '>=',
  '?',
  '??',
  '[',
  '^',
  '{',
  '|',
  '||',
  '~',
])

const paramModifiers = new Set(['override', 'private', 'protected', 'public', 'readonly'])

const declareTargets = new Set([
  'abstract',
  'async',
  'class',
  'const',
  'enum',
  'function',
  'global',
  'interface',
  'let',
  'module',
  'namespace',
  'type',
  'var',
])

const vlqAlphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function encodeVlq(value: number): string {
  let vlq = value < 0 ? (-value << 1) | 1 : value << 1
  let out = ''
  do {
    let digit = vlq & 31
    vlq >>>= 5
    if (vlq > 0) digit |= 32
    out += vlqAlphabet[digit]!
  } while (vlq > 0)
  return out
}

function scanSpans(source: string): Span[] {
  const spans: Span[] = []
  const n = source.length
  let i = 0
  let lastSig: Span | undefined

  const push = (kind: SpanKind, start: number, end: number) => {
    const span: Span = { end, kind, start, text: source.slice(start, end) }
    spans.push(span)
    if (kind !== 'ws' && kind !== 'nl' && kind !== 'comment') lastSig = span
  }

  const canRegex = (): boolean => {
    if (!lastSig) return true
    if (lastSig.kind === 'punct') return regexPrevPunct.has(lastSig.text)
    if (lastSig.kind === 'ident') return regexPrevKeywords.has(lastSig.text)
    return false
  }

  if (source.startsWith('#!')) {
    const nl = source.indexOf('\n')
    const end = nl < 0 ? n : nl
    push('comment', 0, end)
    i = end
  }

  while (i < n) {
    const ch = source[i]!
    if (ch === '\n') {
      push('nl', i, i + 1)
      i++
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      let j = i + 1
      while (j < n && (source[j] === ' ' || source[j] === '\t' || source[j] === '\r')) j++
      push('ws', i, j)
      i = j
      continue
    }
    if (ch === '/' && source[i + 1] === '/') {
      let j = i + 2
      while (j < n && source[j] !== '\n') j++
      push('comment', i, j)
      i = j
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      let j = i + 2
      while (j < n && !(source[j] === '*' && source[j + 1] === '/')) j++
      j = Math.min(n, j + 2)
      push('comment', i, j)
      i = j
      continue
    }
    if (ch === '/' && canRegex()) {
      let j = i + 1
      let inClass = false
      while (j < n) {
        const c = source[j]!
        if (c === '\\') {
          j += 2
          continue
        }
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) {
          j++
          break
        }
        j++
      }
      while (j < n && /[a-z]/i.test(source[j]!)) j++
      push('regex', i, j)
      i = j
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      let j = i + 1
      while (j < n && source[j] !== quote) {
        if (source[j] === '\\') j += 2
        else j++
      }
      j = Math.min(n, j + 1)
      push('string', i, j)
      i = j
      continue
    }
    if (ch === '`') {
      let j = i + 1
      while (j < n && source[j] !== '`') {
        if (source[j] === '\\') {
          j += 2
          continue
        }
        if (source[j] === '$' && source[j + 1] === '{') {
          j += 2
          let depth = 1
          while (j < n && depth > 0) {
            const c = source[j]!
            if (c === '/' && source[j + 1] === '/') {
              j += 2
              while (j < n && source[j] !== '\n') j++
              continue
            }
            if (c === '/' && source[j + 1] === '*') {
              j += 2
              while (j < n && !(source[j] === '*' && source[j + 1] === '/')) j++
              j = Math.min(n, j + 2)
              continue
            }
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
                j++
                let inClass = false
                while (j < n) {
                  const rc = source[j]!
                  if (rc === '\\') {
                    j += 2
                    continue
                  }
                  if (rc === '[') inClass = true
                  else if (rc === ']') inClass = false
                  else if (rc === '/' && !inClass) {
                    j++
                    break
                  }
                  j++
                }
                while (j < n && /[a-z]/i.test(source[j]!)) j++
                continue
              }
            }
            if (c === '"' || c === "'" || c === '`') {
              const q = c
              j++
              while (j < n && source[j] !== q) {
                if (source[j] === '\\') j += 2
                else j++
              }
              j++
              continue
            }
            if (c === '{') depth++
            else if (c === '}') depth--
            j++
          }
          continue
        }
        j++
      }
      j = Math.min(n, j + 1)
      push('template', i, j)
      i = j
      continue
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] ?? ''))) {
      let j = i + 1
      while (j < n && /[0-9a-zA-Z_.]/.test(source[j]!)) j++
      push('number', i, j)
      i = j
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1
      while (j < n && /[A-Za-z0-9_$]/.test(source[j]!)) j++
      push('ident', i, j)
      i = j
      continue
    }
    const matched = multiPunct.find((p) => source.startsWith(p, i))
    if (matched) {
      push('punct', i, i + matched.length)
      i += matched.length
      continue
    }
    push('punct', i, i + 1)
    i++
  }
  return spans
}

export function stripTypeScript(source: string): string {
  const spans = scanSpans(source)
  const sig: number[] = []
  for (let i = 0; i < spans.length; i++) {
    const k = spans[i]!.kind
    if (k !== 'ws' && k !== 'nl' && k !== 'comment') sig.push(i)
  }
  const drop = new Uint8Array(source.length)
  const dropRange = (start: number, end: number) => {
    for (let i = Math.max(0, start); i < Math.min(source.length, end); i++) drop[i] = 1
  }
  const tok = (pos: number): Span | undefined => {
    const idx = sig[pos]
    return idx === undefined ? undefined : spans[idx]
  }
  const hasNewlineBetween = (posA: number, posB: number): boolean => {
    const a = sig[posA]
    const b = sig[posB]
    if (a === undefined || b === undefined) return false
    for (let k = a + 1; k < b; k++) {
      const sp = spans[k]!
      if (sp.kind === 'nl' || sp.text.includes('\n')) return true
    }
    return false
  }
  const isStmtStart = (pos: number): boolean => {
    if (pos === 0) return true
    const prev = tok(pos - 1)
    if (!prev) return true
    if (prev.kind === 'punct' && (prev.text === ';' || prev.text === '{' || prev.text === '}'))
      return true
    if (prev.kind === 'ident' && prev.text === 'export') return true
    return hasNewlineBetween(pos - 1, pos)
  }
  const matchBracket = (pos: number, open: string, close: string): number => {
    if (tok(pos)?.text !== open) return -1
    let depth = 0
    for (let p = pos; p < sig.length; p++) {
      const t = tok(p)!.text
      if (t === open) depth++
      else if (t === close) {
        depth--
        if (depth === 0) return p
      }
    }
    return -1
  }
  const matchAngles = (pos: number): number => {
    if (tok(pos)?.text !== '<') return -1
    let angle = 0
    let paren = 0
    let brace = 0
    let bracket = 0
    for (let p = pos; p < sig.length; p++) {
      const t = tok(p)!
      if (paren === 0 && brace === 0 && bracket === 0) {
        if (
          t.text === ';' ||
          t.text === '&&' ||
          t.text === '||' ||
          t.text === '===' ||
          t.text === '!==' ||
          t.text === '+=' ||
          t.text === '-='
        )
          return -1
      }
      if (t.text === '(') paren++
      else if (t.text === ')') paren--
      else if (t.text === '{') brace++
      else if (t.text === '}') brace--
      else if (t.text === '[') bracket++
      else if (t.text === ']') bracket--
      else if (paren === 0 && brace === 0 && bracket === 0) {
        if (t.text === '<') angle++
        else if (t.text === '>') {
          angle--
          if (angle === 0) return p
        } else if (t.text === '>>') {
          angle -= 2
          if (angle <= 0) return p
        }
      }
      if (paren < 0 || brace < 0 || bracket < 0) return -1
    }
    return -1
  }

  const scanType = (startPos: number, stopSet: ReadonlySet<string>): number => {
    let p = startPos
    let paren = 0
    let brace = 0
    let bracket = 0
    let angle = 0
    while (p < sig.length) {
      const t = tok(p)!
      if (paren === 0 && brace === 0 && bracket === 0 && angle === 0) {
        if (stopSet.has(t.text)) break
        if (p > startPos && hasNewlineBetween(p - 1, p)) {
          const prevText = tok(p - 1)!.text
          if (
            t.text !== '|' &&
            t.text !== '&' &&
            prevText !== '|' &&
            prevText !== '&' &&
            prevText !== '=' &&
            prevText !== ':' &&
            prevText !== '?' &&
            prevText !== 'extends' &&
            prevText !== ','
          )
            break
        }
      }
      if (t.text === '(') paren++
      else if (t.text === ')') {
        if (paren === 0) break
        paren--
      } else if (t.text === '{') brace++
      else if (t.text === '}') {
        if (brace === 0) break
        brace--
      } else if (t.text === '[') bracket++
      else if (t.text === ']') {
        if (bracket === 0) break
        bracket--
      } else if (t.text === '<') angle++
      else if (t.text === '>') {
        if (angle > 0) angle--
        else break
      } else if (t.text === '>>' && angle >= 2) {
        angle -= 2
      }
      p++
    }
    return p
  }

  const stripParams = (openPos: number, closePos: number) => {
    let p = openPos + 1
    let depth = 0
    while (p < closePos) {
      const t = tok(p)!
      if (t.text === '(' || t.text === '[' || t.text === '{') {
        depth++
        p++
        continue
      }
      if (t.text === ')' || t.text === ']' || t.text === '}') {
        depth--
        p++
        continue
      }
      if (depth === 0) {
        if (t.kind === 'ident' && paramModifiers.has(t.text) && tok(p + 1)?.kind === 'ident') {
          dropRange(t.start, t.end)
          p++
          continue
        }
        if (
          t.text === '?' &&
          (tok(p + 1)?.text === ':' || tok(p + 1)?.text === ',' || p + 1 === closePos)
        ) {
          dropRange(t.start, t.end)
          p++
          continue
        }
        if (t.text === ':') {
          const endPos = scanType(p + 1, new Set([',', '=', ')']))
          const lastDropped = tok(endPos - 1) ?? t
          dropRange(t.start, lastDropped.end)
          p = endPos
          continue
        }
        if (t.text === '=') {
          let d = 0
          p++
          while (p < closePos) {
            const x = tok(p)!.text
            if (x === '(' || x === '[' || x === '{') d++
            else if (x === ')' || x === ']' || x === '}') d--
            else if (d === 0 && x === ',') break
            p++
          }
          continue
        }
      }
      p++
    }
  }

  const importRanges: [number, number][] = []
  let pos = 0
  while (pos < sig.length) {
    const t = tok(pos)!
    if (t.kind === 'ident' && t.text === 'import') {
      const next = tok(pos + 1)
      if (next?.kind === 'ident' && next.text === 'type') {
        const after = tok(pos + 2)
        if (after && after.text !== 'from' && after.text !== 'as') {
          let p = pos + 2
          while (p < sig.length) {
            const cur = tok(p)!
            if (cur.text === ';') {
              p++
              break
            }
            if (cur.kind === 'string') {
              p++
              if (tok(p)?.text === ';') p++
              break
            }
            p++
          }
          dropRange(t.start, (tok(p - 1) ?? t).end)
          pos = p
          continue
        }
      }
      let endImp = pos + 1
      while (endImp < sig.length && tok(endImp)!.text !== ';' && tok(endImp)!.kind !== 'string')
        endImp++
      if (tok(endImp)?.kind === 'string') endImp++
      importRanges.push([pos, endImp])
      for (let p = pos + 1; p < endImp; p++) {
        if (tok(p)!.text === '{') {
          const close = matchBracket(p, '{', '}')
          if (close > p && close < endImp) {
            let q = p + 1
            while (q < close) {
              const qt = tok(q)!
              if (
                qt.kind === 'ident' &&
                qt.text === 'type' &&
                tok(q + 1)?.kind === 'ident' &&
                tok(q + 1)!.text !== 'as'
              ) {
                let specEnd = q + 2
                if (tok(specEnd)?.text === 'as' && tok(specEnd + 1)?.kind === 'ident') specEnd += 2
                if (tok(specEnd)?.text === ',') specEnd++
                dropRange(qt.start, tok(specEnd - 1)!.end)
                q = specEnd
                continue
              }
              q++
            }
          }
          break
        }
      }
      pos = endImp
      continue
    }

    if (t.kind === 'ident' && t.text === 'export' && tok(pos + 1)?.kind === 'ident') {
      const nxt = tok(pos + 1)!
      if (nxt.text === 'type') {
        const after = tok(pos + 2)
        if (after?.text === '{') {
          const close = matchBracket(pos + 2, '{', '}')
          let end = close >= 0 ? close + 1 : pos + 3
          if (tok(end)?.text === 'from' && tok(end + 1)?.kind === 'string') end += 2
          if (tok(end)?.text === ';') end++
          dropRange(t.start, (tok(end - 1) ?? t).end)
          pos = end
          continue
        }
        if (after?.kind === 'ident') {
          let eq = pos + 3
          if (tok(eq)?.text === '<') {
            const close = matchAngles(eq)
            if (close > eq) eq = close + 1
          }
          if (tok(eq)?.text === '=') {
            let end = scanType(eq + 1, new Set([';']))
            if (tok(end)?.text === ';') end++
            dropRange(t.start, (tok(end - 1) ?? t).end)
            pos = end
            continue
          }
        }
      }
      if (nxt.text === 'interface' && tok(pos + 2)?.kind === 'ident') {
        let brace = pos + 3
        while (brace < sig.length && tok(brace)!.text !== '{') brace++
        const close = matchBracket(brace, '{', '}')
        if (close > brace) {
          dropRange(t.start, tok(close)!.end)
          pos = close + 1
          continue
        }
      }
      if (
        nxt.text === 'declare' &&
        tok(pos + 2)?.kind === 'ident' &&
        declareTargets.has(tok(pos + 2)!.text)
      ) {
        let p = pos + 2
        while (p < sig.length && tok(p)!.text !== ';' && tok(p)!.text !== '{') p++
        if (tok(p)?.text === '{') {
          const close = matchBracket(p, '{', '}')
          p = close >= 0 ? close + 1 : p + 1
        } else if (tok(p)?.text === ';') p++
        dropRange(t.start, (tok(p - 1) ?? t).end)
        pos = p
        continue
      }
      if (tok(pos + 1)?.text === '{') {
        const close = matchBracket(pos + 1, '{', '}')
        if (close > pos + 1) importRanges.push([pos, close + 1])
      }
    }

    if (
      isStmtStart(pos) &&
      t.kind === 'ident' &&
      t.text === 'type' &&
      tok(pos + 1)?.kind === 'ident'
    ) {
      let eq = pos + 2
      if (tok(eq)?.text === '<') {
        const close = matchAngles(eq)
        if (close > eq) eq = close + 1
      }
      if (tok(eq)?.text === '=') {
        let end = scanType(eq + 1, new Set([';']))
        if (tok(end)?.text === ';') end++
        dropRange(t.start, (tok(end - 1) ?? t).end)
        pos = end
        continue
      }
    }

    if (
      isStmtStart(pos) &&
      t.kind === 'ident' &&
      t.text === 'interface' &&
      tok(pos + 1)?.kind === 'ident'
    ) {
      let brace = pos + 2
      while (brace < sig.length && tok(brace)!.text !== '{') brace++
      const close = matchBracket(brace, '{', '}')
      if (close > brace) {
        dropRange(t.start, tok(close)!.end)
        pos = close + 1
        continue
      }
    }

    if (
      isStmtStart(pos) &&
      t.kind === 'ident' &&
      t.text === 'declare' &&
      tok(pos + 1)?.kind === 'ident' &&
      declareTargets.has(tok(pos + 1)!.text)
    ) {
      let p = pos + 1
      while (p < sig.length && tok(p)!.text !== ';' && tok(p)!.text !== '{') p++
      if (tok(p)?.text === '{') {
        const close = matchBracket(p, '{', '}')
        p = close >= 0 ? close + 1 : p + 1
      } else if (tok(p)?.text === ';') p++
      dropRange(t.start, (tok(p - 1) ?? t).end)
      pos = p
      continue
    }

    if (t.kind === 'ident' && t.text === 'function') {
      let p = pos + 1
      if (tok(p)?.text === '*') p++
      if (tok(p)?.kind === 'ident') p++
      if (tok(p)?.text === '<') {
        const close = matchAngles(p)
        if (close > p && tok(close + 1)?.text === '(') {
          dropRange(tok(p)!.start, tok(close)!.end)
          p = close + 1
        }
      }
      if (tok(p)?.text === '(') {
        const close = matchBracket(p, '(', ')')
        if (close > p) {
          stripParams(p, close)
          if (tok(close + 1)?.text === ':') {
            const retEnd = scanType(close + 2, new Set(['{', ';']))
            if (tok(retEnd)?.text === '{') {
              dropRange(tok(close + 1)!.start, (tok(retEnd - 1) ?? tok(close + 1)!).end)
            }
          }
          pos = close + 1
          continue
        }
      }
    }

    if (t.kind === 'ident' && (t.text === 'const' || t.text === 'let' || t.text === 'var')) {
      let p = pos + 1
      for (;;) {
        const cur = tok(p)
        if (!cur) break
        if (cur.text === '{') {
          const close = matchBracket(p, '{', '}')
          if (close < 0) break
          p = close + 1
        } else if (cur.text === '[') {
          const close = matchBracket(p, '[', ']')
          if (close < 0) break
          p = close + 1
        } else if (cur.kind === 'ident') {
          p++
        } else break
        if (tok(p)?.text === '!' && tok(p + 1)?.text === ':') {
          dropRange(tok(p)!.start, tok(p)!.end)
          p++
        }
        if (tok(p)?.text === ':') {
          const typeEnd = scanType(p + 1, new Set(['=', ';', ',', 'in', 'of']))
          dropRange(tok(p)!.start, (tok(typeEnd - 1) ?? tok(p)!).end)
          p = typeEnd
        }
        if (tok(p)?.text === '=') {
          let d = 0
          p++
          while (p < sig.length) {
            const x = tok(p)!.text
            if (x === '(' || x === '[' || x === '{') d++
            else if (x === ')' || x === ']' || x === '}') {
              if (d === 0) break
              d--
            } else if (d === 0 && (x === ',' || x === ';')) break
            else if (d === 0 && hasNewlineBetween(p - 1, p)) break
            p++
          }
        }
        if (tok(p)?.text === ',') {
          p++
          continue
        }
        break
      }
    }

    if (t.text === '(') {
      const close = matchBracket(pos, '(', ')')
      if (close > pos) {
        const after = tok(close + 1)
        if (after?.text === '=>') {
          stripParams(pos, close)
        } else if (after?.text === ':') {
          const retEnd = scanType(close + 2, new Set(['=>', '{', ';', ',', ')', ']', '}']))
          if (tok(retEnd)?.text === '=>') {
            stripParams(pos, close)
            dropRange(after.start, (tok(retEnd - 1) ?? after).end)
          } else if (
            tok(retEnd)?.text === '{' &&
            pos > 0 &&
            tok(pos - 1)?.kind === 'ident' &&
            tok(pos - 1)!.text !== 'if' &&
            tok(pos - 1)!.text !== 'for' &&
            tok(pos - 1)!.text !== 'while' &&
            tok(pos - 1)!.text !== 'switch' &&
            tok(pos - 1)!.text !== 'catch'
          ) {
            stripParams(pos, close)
            dropRange(after.start, (tok(retEnd - 1) ?? after).end)
          }
        }
      }
    }

    if (t.text === '<' && pos > 0) {
      const prev = tok(pos - 1)!
      if (prev.kind === 'ident' || prev.text === ')' || prev.text === ']') {
        const close = matchAngles(pos)
        if (close > pos && (tok(close + 1)?.text === '(' || tok(close + 1)?.kind === 'template')) {
          dropRange(t.start, tok(close)!.end)
          pos = close + 1
          continue
        }
      }
    }

    if (t.kind === 'ident' && (t.text === 'as' || t.text === 'satisfies')) {
      const inImportExport = importRanges.some((range) => pos >= range[0] && pos <= range[1])
      const prev = tok(pos - 1)
      const next = tok(pos + 1)
      if (
        !inImportExport &&
        prev &&
        prev.text !== '.' &&
        prev.text !== '?.' &&
        prev.text !== '{' &&
        prev.text !== ',' &&
        next &&
        next.text !== ':' &&
        next.text !== '(' &&
        next.text !== '='
      ) {
        const endPos = scanType(
          pos + 1,
          new Set([
            ';',
            ',',
            ')',
            ']',
            '}',
            '=',
            '===',
            '!==',
            '==',
            '!=',
            '&&',
            '||',
            '??',
            '?',
            ':',
            '+',
            '-',
            '*',
            '/',
          ]),
        )
        if (endPos > pos + 1) {
          dropRange(t.start, tok(endPos - 1)!.end)
          pos = endPos
          continue
        }
      }
    }

    if (t.kind === 'punct' && t.text === '!' && pos > 0 && !hasNewlineBetween(pos - 1, pos)) {
      const prev = tok(pos - 1)!
      const next = tok(pos + 1)
      if (
        (prev.kind === 'ident' || prev.text === ')' || prev.text === ']') &&
        (!next ||
          hasNewlineBetween(pos, pos + 1) ||
          new Set([
            '.',
            '?.',
            '[',
            '(',
            ';',
            ',',
            ')',
            ']',
            '}',
            '??',
            '&&',
            '||',
            '===',
            '!==',
            '==',
            '!=',
            '<',
            '<=',
            '>',
            '>=',
            '+',
            '-',
            '*',
            '/',
            '%',
            '=',
            '+=',
            '-=',
            ':',
            '?',
          ]).has(next.text))
      ) {
        dropRange(t.start, t.end)
      }
    }

    pos++
  }

  let out = ''
  for (let i = 0; i < source.length; i++) {
    if (drop[i] && source[i] !== '\n') out += ' '
    else out += source[i]
  }
  return out
}

type ModuleInfo = {
  absPath: string
  original: string
  stripped: string
}

export type Backing = {
  exists(path: string): boolean
  isDir(path: string): boolean
  mkdir(path: string, recursive: boolean): void
  read(path: string): Uint8Array | undefined
  write(path: string, data: Uint8Array, append?: boolean): void
}

function dirname(path: string): string {
  const norm = FileSystem.normalize(path.startsWith('/') ? path : '/' + path)
  const idx = norm.lastIndexOf('/')
  return idx <= 0 ? '/' : norm.slice(0, idx)
}

function basename(path: string): string {
  const norm = FileSystem.normalize(path.startsWith('/') ? path : '/' + path)
  return norm === '/' ? '' : norm.slice(norm.lastIndexOf('/') + 1)
}

function relativePosix(fromDir: string, toFile: string): string {
  const a = FileSystem.normalize(fromDir).split('/').filter(Boolean)
  const b = FileSystem.normalize(toFile).split('/').filter(Boolean)
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  return [...Array.from({ length: a.length - i }, () => '..'), ...b.slice(i)].join('/') || '.'
}

function resolveLocal(backing: Backing, fromFile: string, specifier: string): string | undefined {
  const baseDir = dirname(fromFile)
  const raw = specifier.startsWith('/')
    ? FileSystem.normalize(specifier)
    : FileSystem.normalize(baseDir + '/' + specifier)
  for (const cand of [
    raw,
    raw + '.ts',
    raw + '.tsx',
    raw + '.mts',
    raw + '.cts',
    raw + '.js',
    raw + '.mjs',
    raw + '.cjs',
    raw + '.json',
    raw + '/index.ts',
    raw + '/index.tsx',
    raw + '/index.js',
    raw + '/index.mjs',
  ]) {
    if (backing.read(cand)) return cand
  }
  return undefined
}

function minifyLine(line: string): string {
  const spans = scanSpans(line)
  let out = ''
  let prevKind: SpanKind | undefined
  let prevText = ''
  for (const sp of spans) {
    if (sp.kind === 'comment' || sp.kind === 'ws' || sp.kind === 'nl') continue
    const needsSpace =
      prevKind !== undefined &&
      (((prevKind === 'ident' || prevKind === 'number') &&
        (sp.kind === 'ident' || sp.kind === 'number')) ||
        (prevText === '+' && sp.text.startsWith('+')) ||
        (prevText === '-' && sp.text.startsWith('-')) ||
        (prevText === '/' && sp.text.startsWith('/')))
    if (needsSpace) out += ' '
    out += sp.text
    prevKind = sp.kind
    prevText = sp.text
  }
  return out
}

function blankComments(source: string): string {
  const spans = scanSpans(source)
  let out = ''
  for (const sp of spans) {
    if (sp.kind === 'comment') {
      out += sp.text.replace(/[^\n]/g, ' ')
    } else {
      out += sp.text
    }
  }
  return out
}

function rewriteModuleLines(
  stripped: string,
  isEntry: boolean,
  externalImports: string[],
): { lines: readonly { origCol: number; origLine: number; text: string }[] } {
  const rawLines = blankComments(stripped).split('\n')
  const out: { origCol: number; origLine: number; text: string }[] = []
  let idx = 0
  while (idx < rawLines.length) {
    const line = rawLines[idx]!
    const trimmed = line.trim()
    if (!trimmed) {
      idx++
      continue
    }
    const impMatch = /^import\s+([\s\S]*?)\s+from\s+(['"])([^'"]+)\2\s*;?\s*$/.exec(trimmed)
    if (impMatch) {
      const clause = impMatch[1]!.trim()
      const spec = impMatch[3]!
      if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')) {
        const named = /^\{([\s\S]*)\}$/.exec(clause)
        if (named) {
          const aliases: string[] = []
          for (const part of named[1]!.split(',')) {
            const m = /^(\w+)\s+as\s+(\w+)$/.exec(part.trim())
            if (m && m[1] !== m[2]) aliases.push('const ' + m[2] + ' = ' + m[1] + ';')
          }
          if (aliases.length)
            out.push({ origCol: line.indexOf(trimmed), origLine: idx, text: aliases.join(' ') })
        }
      } else {
        if (!externalImports.includes(trimmed)) externalImports.push(trimmed)
      }
      idx++
      continue
    }
    if (/^import\s+(['"])([^'"]+)\1\s*;?\s*$/.test(trimmed)) {
      const spec = /^import\s+(['"])([^'"]+)\1/.exec(trimmed)![2]!
      if (!spec.startsWith('./') && !spec.startsWith('../') && !spec.startsWith('/')) {
        if (!externalImports.includes(trimmed)) externalImports.push(trimmed)
      }
      idx++
      continue
    }
    if (!isEntry && /^export\s+\{[^}]*\}\s*(?:from\s+(['"])[^'"]+\1)?\s*;?\s*$/.test(trimmed)) {
      idx++
      continue
    }
    let text = line
    let col = line.search(/\S/)
    if (col < 0) col = 0
    if (!isEntry && /^\s*export\s+default\s+/.test(text)) {
      text = text.replace(/^(\s*)export\s+default\s+/, '$1')
    } else if (
      !isEntry &&
      /^\s*export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/.test(text)
    ) {
      text = text.replace(/^(\s*)export\s+/, '$1')
    }
    out.push({ origCol: col, origLine: idx, text })
    idx++
  }
  return { lines: out }
}

function collectDependencies(
  backing: Backing,
  entryAbs: string,
  order: ModuleInfo[],
  visited: Set<string>,
  visiting: Set<string>,
): void {
  if (visited.has(entryAbs) || visiting.has(entryAbs)) return
  visiting.add(entryAbs)
  const bytes = backing.read(entryAbs)
  if (!bytes) throw new Error('ENOENT: ' + entryAbs)
  const original = decode(bytes)
  const stripped = entryAbs.endsWith('.json')
    ? 'export default ' + original + ';\n'
    : stripTypeScript(original)
  const importRe = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?(['"])([^'"]+)\1/g
  let match: RegExpExecArray | null
  while ((match = importRe.exec(stripped)) !== null) {
    const spec = match[2]!
    if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')) {
      const dep = resolveLocal(backing, entryAbs, spec)
      if (dep) collectDependencies(backing, dep, order, visited, visiting)
    }
  }
  visiting.delete(entryAbs)
  visited.add(entryAbs)
  order.push({ absPath: entryAbs, original, stripped })
}

export async function build(options: build.Options, host: build.Host): Promise<build.ReturnType> {
  const outputs: build.Artifact[] = []
  const logs: string[] = []
  const minify = Boolean(options.minify)
  const sourcemap = options.sourcemap ?? 'none'
  const outdir = options.outdir ? FileSystem.resolvePath(host.cwd, options.outdir) : undefined

  if (outdir) host.backing.mkdir(outdir, true)

  for (const rawEntry of options.entrypoints) {
    const entryAbs = FileSystem.resolvePath(host.cwd, rawEntry)
    if (!host.backing.read(entryAbs)) {
      logs.push('Entrypoint not found: ' + rawEntry)
      return { logs, outputs, success: false }
    }
    const order: ModuleInfo[] = []
    collectDependencies(host.backing, entryAbs, order, new Set(), new Set())

    const entryBase = basename(entryAbs).replace(/\.(?:tsx?|mts|cts|mjs|cjs)$/, '.js')
    const outJsPath = outdir
      ? FileSystem.normalize(outdir + '/' + entryBase)
      : FileSystem.normalize(dirname(entryAbs) + '/' + entryBase)
    const mapPath = outJsPath + '.map'
    const mapDir = dirname(mapPath)
    const sources = order.map((mod) => relativePosix(mapDir, mod.absPath))
    const sourcesContent = order.map((mod) => mod.original)
    const namesSet = new Set<string>()
    const externalImports: string[] = []
    const emittedLines: {
      origCol: number
      origLine: number
      sourceIndex: number
      text: string
    }[] = []

    for (let s = 0; s < order.length; s++) {
      const mod = order[s]!
      const isEntry = s === order.length - 1
      const rewritten = rewriteModuleLines(mod.stripped, isEntry, externalImports)
      for (const item of rewritten.lines) {
        const text = minify ? minifyLine(item.text) : item.text
        if (!text.trim()) continue
        const fnMatch = /\bfunction\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(text)
        if (fnMatch) namesSet.add(fnMatch[1]!)
        emittedLines.push({
          origCol: item.origCol,
          origLine: item.origLine,
          sourceIndex: s,
          text,
        })
      }
    }

    const names = [...namesSet]
    const jsLines: string[] = []
    const mappingLines: string[] = []
    let prevSource = 0
    let prevOrigLine = 0
    let prevOrigCol = 0

    for (const ext of externalImports) {
      jsLines.push(ext)
      mappingLines.push('')
    }

    for (const item of emittedLines) {
      jsLines.push(item.text)
      const seg =
        encodeVlq(0) +
        encodeVlq(item.sourceIndex - prevSource) +
        encodeVlq(item.origLine - prevOrigLine) +
        encodeVlq(item.origCol - prevOrigCol)
      prevSource = item.sourceIndex
      prevOrigLine = item.origLine
      prevOrigCol = item.origCol
      mappingLines.push(seg)
    }

    const mapObject = {
      file: basename(outJsPath),
      mappings: mappingLines.join(';'),
      names,
      sources,
      sourcesContent,
      version: 3,
    }

    let jsText = jsLines.join('\n') + '\n'
    const wantExternal = sourcemap === 'external' || sourcemap === 'linked' || sourcemap === true
    if (wantExternal) {
      const mapJson = JSON.stringify(mapObject) + '\n'
      host.backing.write(mapPath, encode(mapJson), false)
      jsText += '//# sourceMappingURL=' + basename(mapPath) + '\n'
      outputs.push({
        kind: 'sourcemap',
        path: mapPath,
        text: async () => mapJson,
      })
    } else if (sourcemap === 'inline') {
      const b64 = btoa(
        Array.from(encode(JSON.stringify(mapObject)), (b) => String.fromCharCode(b)).join(''),
      )
      jsText += '//# sourceMappingURL=data:application/json;base64,' + b64 + '\n'
    }

    host.backing.write(outJsPath, encode(jsText), false)
    outputs.push({
      kind: 'entry-point',
      path: outJsPath,
      text: async () => jsText,
    })
  }

  return { logs, outputs, success: true }
}

export declare namespace build {
  type Artifact = {
    kind: 'entry-point' | 'sourcemap'
    path: string
    text(): Promise<string>
  }

  type Host = {
    backing: Backing
    cwd: string
  }

  type Options = {
    entrypoints: readonly string[]
    format?: string | undefined
    minify?: boolean | undefined
    outdir?: string | undefined
    sourcemap?: 'external' | 'inline' | 'linked' | 'none' | boolean | undefined
    target?: string | undefined
  }

  type ReturnType = {
    logs: readonly string[]
    outputs: readonly Artifact[]
    success: boolean
  }
}
