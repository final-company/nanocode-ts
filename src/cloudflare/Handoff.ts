import type * as App from './App.ts'

export type Head = { headers: [string, string][]; status: number; statusText: string }

export type Message = {
  attempt: number
  body: Uint8Array | null
  dispatch: string
  header: string
  object: string
  watched: boolean
}

export type Part = {
  attempt: number
  bytes: Uint8Array
  dispatch: string
  failure: string | null
  final: boolean
  head: Head | null
  offset: number
}

export type Producer = {
  send(message: Message, options?: { contentType?: 'v8' }): Promise<unknown>
}

export type Receipt = 'accepted' | 'applied' | 'dropped' | 'restart'

export type Session = {
  handoffBody(dispatch: string): Promise<Uint8Array | null>
  handoffDeliver(part: Part): Promise<Receipt>
}

export type State =
  | { phase: 'recorded'; attempt: number }
  | { phase: 'sent'; at: number; attempt: number }
  | { phase: 'delivering'; at: number; attempt: number; delivered: number }
  | { phase: 'delivered'; attempt: number }
  | { phase: 'applied' }
  | { phase: 'abandoned' }

export type Admission =
  | { kind: 'append'; bytes: Uint8Array; final: boolean; start: boolean }
  | { kind: 'drop' }
  | { kind: 'duplicate' }
  | { kind: 'restart' }

export type Stored = { at: number; attempt: number; digest: string; id: string }

export const queueMessageBytes = 65_536

export function admit(state: State, options: admit.Options): Admission {
  const part = options.part
  if (state.phase === 'applied' || state.phase === 'abandoned') return { kind: 'drop' }
  if (state.phase === 'delivered')
    return part.attempt === state.attempt ? { kind: 'duplicate' } : { kind: 'drop' }
  if (state.phase === 'recorded' || state.phase === 'sent') {
    if (part.offset !== 0 || (part.head === null && part.failure === null))
      return { kind: 'restart' }
    return { kind: 'append', bytes: part.bytes, final: part.final, start: true }
  }
  if (part.attempt !== state.attempt) return { kind: 'drop' }
  if (part.offset > state.delivered) return { kind: 'restart' }
  const bytes = part.bytes.subarray(state.delivered - part.offset)
  if (!bytes.byteLength && !part.final) return { kind: 'duplicate' }
  return { kind: 'append', bytes, final: part.final, start: false }
}

export declare namespace admit {
  type Options = { part: Part }
}

export function inline(options: inline.Options): boolean {
  return (
    new TextEncoder().encode(options.header).byteLength +
      options.dispatch.length +
      options.object.length +
      options.body.byteLength <=
    queueMessageBytes
  )
}

export declare namespace inline {
  type Options = { body: Uint8Array; dispatch: string; header: string; object: string }
}

export function stored(dispatch: unknown): Stored | undefined {
  const handoff = (dispatch as { handoff?: Partial<Stored> } | null)?.handoff
  if (
    typeof handoff?.at !== 'number' ||
    typeof handoff.attempt !== 'number' ||
    typeof handoff.digest !== 'string' ||
    typeof handoff.id !== 'string'
  )
    return undefined
  return { at: handoff.at, attempt: handoff.attempt, digest: handoff.digest, id: handoff.id }
}

export async function consume(
  message: Message,
  options: consume.Options,
): Promise<consume.ReturnType> {
  const session = options.session
  const body =
    message.body !== null && !options.redelivered
      ? message.body
      : await session.handoffBody(message.dispatch)
  if (body === null) return 'dropped'

  const part = (offset: number, bytes: Uint8Array, final: boolean, head: Head | null): Part => ({
    attempt: message.attempt,
    bytes,
    dispatch: message.dispatch,
    failure: null,
    final,
    head,
    offset,
  })
  const response = await options.egress
    .fetch(
      new Request('https://egress.internal/model', {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-nanocode-model': message.header,
        },
        body: body as Uint8Array<ArrayBuffer>,
      }),
    )
    .catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))))
  if (response instanceof Error) {
    const receipt = await session.handoffDeliver({
      ...part(0, new Uint8Array(0), true, null),
      failure: response.message,
    })
    return receipt === 'applied' ? 'applied' : 'dropped'
  }

  const head: Head = {
    headers: [...response.headers],
    status: response.status,
    statusText: response.statusText,
  }
  const kept: Uint8Array[] = []
  let total = 0
  let sent = 0
  let flushed = Date.now()
  let restart = false
  const reader = response.body?.getReader()
  for (;;) {
    const chunk = reader ? await reader.read() : { done: true as const, value: undefined }
    if (chunk.done) break
    kept.push(chunk.value)
    total += chunk.value.byteLength
    while (
      !restart &&
      total > sent &&
      (total - sent >= options.partBytes ||
        (message.watched && Date.now() - flushed >= options.partMs))
    ) {
      const end = Math.min(total, sent + options.partBytes)
      const receipt = await session
        .handoffDeliver(
          part(sent, join(kept, { end, start: sent }), false, sent === 0 ? head : null),
        )
        .catch(() => 'restart' as const)
      flushed = Date.now()
      if (receipt === 'dropped' || receipt === 'applied') {
        await reader?.cancel().catch(() => {})
        return receipt
      }
      if (receipt === 'restart') restart = true
      else sent = end
    }
  }

  if (restart) sent = 0
  for (;;) {
    const end = Math.min(total, sent + options.partBytes)
    const final = end === total
    const receipt = await session.handoffDeliver(
      part(sent, join(kept, { end, start: sent }), final, sent === 0 ? head : null),
    )
    if (receipt === 'restart') throw new DeliveryError(message.dispatch)
    if (receipt === 'dropped' || receipt === 'applied') return receipt
    if (final) return 'dropped'
    sent = end
  }
}

export declare namespace consume {
  type Options = {
    egress: App.PrivateBinding
    partBytes: number
    partMs: number
    redelivered?: boolean | undefined
    session: Session
  }
  type ReturnType = 'applied' | 'dropped'
}

export function create<E>(options: create.Options<E>): create.ReturnType<E> {
  return {
    async queue(batch, env) {
      const sessions = options.sessions(env)
      const egress = options.egress(env)
      const partBytes = options.partBytes(env)
      const partMs = options.partMs(env)
      await Promise.all(
        batch.messages.map(async (entry) => {
          const message = entry.body
          try {
            await consume(message, {
              egress,
              partBytes,
              partMs,
              redelivered: entry.attempts > 1,
              session: sessions.get(sessions.idFromString(message.object)) as unknown as Session,
            })
            entry.ack()
          } catch (error) {
            console.error('Model handoff delivery failed', {
              attempt: message.attempt,
              dispatch: message.dispatch,
              error: error instanceof Error ? error.message : String(error),
            })
            entry.retry()
          }
        }),
      )
    },
  }
}

export declare namespace create {
  type Options<E> = {
    egress(env: E): App.PrivateBinding
    partBytes(env: E): number
    partMs(env: E): number
    sessions(env: E): DurableObjectNamespace
  }
  type QueueMessage = { ack(): void; attempts: number; body: Message; retry(): void }
  type ReturnType<E> = {
    queue(batch: { messages: readonly QueueMessage[] }, env: E): Promise<void>
  }
}

function join(chunks: readonly Uint8Array[], options: { end: number; start: number }): Uint8Array {
  const end = options.end
  const start = options.start
  const out = new Uint8Array(end - start)
  let at = 0
  let written = 0
  for (const chunk of chunks) {
    const from = Math.max(start - at, 0)
    const to = Math.min(end - at, chunk.byteLength)
    if (to > from) {
      out.set(chunk.subarray(from, to), written)
      written += to - from
    }
    at += chunk.byteLength
    if (at >= end) break
  }
  return out
}

export class DeliveryError extends Error {
  override name = 'Handoff.DeliveryError'

  constructor(dispatch: string) {
    super('model handoff ' + dispatch + ' was asked to restart a delivery that began at its start')
  }
}
