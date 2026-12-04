import type * as Contracts from '../Contracts.ts'

const absent = 0xffffffff
const moduleDecoder = new TextDecoder()
const moduleEncoder = new TextEncoder()

function encodeRows(statements: Contracts.SqlValue[][][], encoder: TextEncoder): Uint8Array {
  const parts: (Uint8Array | null)[] = []
  const shape: number[] = []
  let rows = 0
  let length = 4
  for (const [statement, found] of statements.entries())
    for (const row of found) {
      rows++
      shape.push(statement, row.length)
      length += 8
      for (const cell of row) {
        let bytes: Uint8Array | null
        if (cell === null) bytes = null
        else if (cell instanceof ArrayBuffer) bytes = new Uint8Array(cell)
        else if (ArrayBuffer.isView(cell))
          bytes = new Uint8Array(cell.buffer, cell.byteOffset, cell.byteLength)
        else bytes = encoder.encode(String(cell))
        parts.push(bytes)
        length += 4 + (bytes?.byteLength ?? 0)
      }
    }

  const out = new Uint8Array(length)
  const view = new DataView(out.buffer)
  let offset = 0
  view.setUint32(offset, rows, true)
  offset += 4
  let part = 0
  for (let at = 0; at < shape.length; at += 2) {
    view.setUint32(offset, shape[at]!, true)
    view.setUint32(offset + 4, shape[at + 1]!, true)
    offset += 8
    for (let column = 0; column < shape[at + 1]!; column++) {
      const bytes = parts[part++] ?? null
      view.setUint32(offset, bytes === null ? absent : bytes.byteLength, true)
      offset += 4
      if (bytes === null) continue
      out.set(bytes, offset)
      offset += bytes.byteLength
    }
  }
  return out
}

function decodeStatements(bytes: Uint8Array, decoder: TextDecoder): Contracts.Statement[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 0
  const word = () => {
    const value = view.getUint32(offset, true)
    offset += 4
    return value
  }
  const piece = () => {
    const length = word()
    const slice = bytes.subarray(offset, offset + length)
    offset += length
    return slice
  }

  const statements: Contracts.Statement[] = []
  for (let count = word(); count > 0; count--) {
    const statement: Contracts.Statement = [decoder.decode(piece())]
    for (let params = word(); params > 0; params--) {
      const tag = bytes[offset++]
      const value = piece()
      statement.push(tag === 0 ? decoder.decode(value) : value.slice().buffer)
    }
    statements.push(statement)
  }
  return statements
}

export function render(engine: Contracts.Engine, options: render.Options): render.ReturnType {
  const decoder = moduleDecoder
  const encoder = moduleEncoder
  if (!engine.resume) return { kind: 'declined', reason: 'the engine renders no resumed request' }

  const output = engine.resume(encoder.encode(JSON.stringify(options.request)), (request) => {
    const rows = options.sql.transaction(
      'log',
      'mws_resume',
      decodeStatements(request, decoder),
      'read',
    )
    if (rows instanceof Promise)
      throw new Error('the resume path reads only a synchronous SQL host')
    return encodeRows(rows, encoder)
  })
  const status = output[0]
  if (status === 1) return { kind: 'declined', reason: decoder.decode(output.subarray(1)) }
  if (status !== 0) throw new Error(decoder.decode(output.subarray(1)))

  const view = new DataView(output.buffer, output.byteOffset + 1, 4)
  const headersLength = view.getUint32(0, true)
  return {
    body: output.slice(5 + headersLength),
    headers: JSON.parse(decoder.decode(output.subarray(5, 5 + headersLength))) as [
      string,
      string,
    ][],
    kind: 'rendered',
  }
}

export declare namespace render {
  type Options = {
    request: {
      prompt: string
      request_id: string
      resend_turns: number
      session_id: string
      snapshots?: boolean | undefined
      tools: readonly { effect?: string | undefined; name: string }[]
    }
    sql: Contracts.SqlHost
  }
  type ReturnType =
    | { body: Uint8Array; headers: [string, string][]; kind: 'rendered' }
    | { kind: 'declined'; reason: string }
}
