import type * as Contracts from '../Contracts.ts'

export const frameTag = 1

const decoder = new TextDecoder()
const agentPrefix = Array.from('{"source":"agent","event":{"type":"', (char) => char.charCodeAt(0))
const agentTypes = new WeakMap<Contracts.LoggedEvent, string>()
const stubs = new WeakSet<Contracts.LoggedEvent>()

export function decode(frame: Uint8Array): { events: Contracts.LoggedEvent[]; bytes: number[] } {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
  const count = view.getUint32(1, true)
  const events: Contracts.LoggedEvent[] = new Array(count)
  const bytes: number[] = new Array(count)
  let at = 5
  for (let index = 0; index < count; index++) {
    const seq = view.getFloat64(at, true)
    const created_at = view.getFloat64(at + 8, true)
    const idLength = view.getUint32(at + 16, true)
    at += 20
    let request_id: string | null = null
    if (idLength !== 0xffffffff) {
      request_id = decoder.decode(frame.subarray(at, at + idLength))
      at += idLength
    }
    const length = view.getUint32(at, true)
    at += 4
    if (length === 0xffffffff) {
      const typeLength = view.getUint32(at, true)
      at += 4
      const type = decoder.decode(frame.subarray(at, at + typeLength))
      at += typeLength
      const event = { seq, request_id, created_at, event: { source: 'agent', event: { type } } }
      agentTypes.set(event, type)
      stubs.add(event)
      events[index] = event
      bytes[index] = 0
      continue
    }
    const body = frame.slice(at, at + length)
    at += length
    const event = lazy(seq, request_id, created_at, body)
    const type = peek(body)
    if (type !== undefined) agentTypes.set(event, type)
    events[index] = event
    bytes[index] = length
  }
  return { events, bytes }
}

export function agentType(event: Contracts.LoggedEvent): string | undefined {
  return agentTypes.get(event)
}

export function unread(event: Contracts.LoggedEvent): boolean {
  return stubs.has(event)
}

function lazy(
  seq: number,
  request_id: string | null,
  created_at: number,
  body: Uint8Array,
): Contracts.LoggedEvent {
  let raw: Uint8Array | undefined = body
  let value: unknown
  return {
    seq,
    request_id,
    created_at,
    get event(): unknown {
      if (raw !== undefined) {
        value = JSON.parse(decoder.decode(raw))
        raw = undefined
      }
      return value
    },
    set event(next: unknown) {
      raw = undefined
      value = next
    },
  }
}

function peek(body: Uint8Array): string | undefined {
  const start = agentPrefix.length
  if (body.length <= start) return undefined
  for (let index = 0; index < start; index++)
    if (body[index] !== agentPrefix[index]) return undefined
  const end = body.indexOf(0x22, start)
  if (end < 0) return undefined
  return decoder.decode(body.subarray(start, end))
}
