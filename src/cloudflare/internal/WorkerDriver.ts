import wasm from 'nanocode-ts/nanocode_wasm.wasm'
import * as AgentRuntime from '../../AgentRuntime.ts'
import * as GitHub from '../../bash/GitHub.ts'
import type * as Contracts from '../../Contracts.ts'
import * as EventHub from '../../EventHub.ts'
import * as Egress from '../../internal/Egress.ts'
import type * as App from '../App.ts'
import { headerJson } from './Http.ts'
import type * as Lease from './Lease.ts'
import * as RemoteSql from './RemoteSql.ts'
import * as SessionOptions from './SessionOptions.ts'

export type Driver = {
  turn<E extends App.Env>(stub: Stub, options: turn.Options<E>): Promise<Response | undefined>
}

export type Stub = RemoteSql.Stub & {
  beat(request: { epoch: number }): Promise<Lease.Beat>
  begin(request: Lease.Begin): Promise<Lease.Begun>
  cancelled(request: Lease.Cancelled): Promise<Lease.Beat>
  end(request: Lease.End): Promise<Lease.Ended>
  live(request: Lease.Lived): Promise<Lease.Beat>
  publish(request: Lease.Published): Promise<Lease.Beat>
}

type Held = { last: number; stale: boolean; watchers: boolean }

type Ref = {
  blocked: Set<string>
  descriptor: App.SessionDescriptor
  epoch: number
  finishing(): Record<string, unknown>
  forwarding: Promise<void>
  held: Held
  hub: EventHub.EventHub
  stub: Stub
}

type Warm = {
  busy: boolean
  epoch: number
  opening: string
  ref: Ref
  runtime: AgentRuntime.AgentRuntime
  subscription: boolean
  thinking: Contracts.Thinking | undefined
  used: number
}

const scope = 'owner'

export function create(): Driver {
  const warm = new Map<string, Warm>()

  return {
    turn: (stub, options) => turn(stub, { ...options, warm }),
  }
}

async function turn<E extends App.Env>(
  stub: Stub,
  options: turn.Options<E> & { warm: Map<string, Warm> },
): Promise<Response | undefined> {
  const { app, env, warm } = options
  const input = (() => {
    try {
      return JSON.parse(options.body) as Record<string, unknown> | null
    } catch {
      return null
    }
  })()
  const cursor = cursorOf(options.request, env)
  if (!input || !cursor || typeof input.request_id !== 'string' || typeof input.prompt !== 'string')
    return undefined

  const begun = await stub.begin({ scope, turn: { descriptor: options.descriptor, input } })
  if (begun.kind !== 'leased' || !begun.turn) return undefined

  const started = performance.now()
  const requestId = input.request_id
  const descriptor = begun.turn.descriptor
  const epoch = begun.epoch
  const interval = begun.recovery_ms / 2
  const held: Held = { last: Date.now(), stale: false, watchers: begun.watchers }
  const hub = EventHub.create(
    () => SessionOptions.policy(env.EVENT_PAGE_SIZE, 'EVENT_PAGE_SIZE'),
    () => SessionOptions.policy(env.EVENT_TAIL_BYTES, 'EVENT_TAIL_BYTES'),
  )
  const cancelling = new Set<string>()
  const control = { cancel: (_id: string) => {} }
  const renewed = <T extends { cancels?: string[]; kind: string; watchers?: boolean }>(
    result: T,
  ): T => {
    held.last = Date.now()
    if (result.kind === 'stale') held.stale = true
    if (result.watchers !== undefined) held.watchers = result.watchers
    for (const id of result.cancels ?? []) {
      if (cancelling.has(id)) continue
      cancelling.add(id)
      control.cancel(id)
    }
    return result
  }

  const found = warm.get(options.key)
  const reused =
    found !== undefined &&
    !found.busy &&
    found.runtime.reusable &&
    found.epoch + 1 === epoch &&
    found.opening === begun.turn.opening &&
    found.subscription === descriptor.subscription
      ? found
      : undefined
  if (found && !found.busy && !reused) {
    warm.delete(options.key)
    await found.runtime.dispose().catch(() => {})
  }
  const ref: Ref = reused?.ref ?? {
    blocked: new Set(),
    descriptor,
    epoch,
    finishing: () => ({}),
    forwarding: Promise.resolve(),
    held,
    hub,
    stub,
  }
  Object.assign(ref, {
    blocked: new Set(),
    descriptor,
    epoch,
    forwarding: Promise.resolve(),
    held,
    hub,
    stub,
  })
  const forward = (send: () => Promise<Lease.Beat>) => {
    ref.forwarding = ref.forwarding
      .then(async () => {
        renewed(await send())
      })
      .catch(() => {})
  }

  const runtime =
    reused?.runtime ??
    (await AgentRuntime.instantiate(
      wasm,
      RemoteSql.create(leasedStub(ref, renewed), { epoch, valueLimit: begun.value_limit }),
      {
        blobs: RemoteSql.blobs(leasedStub(ref, renewed), { epoch }),
        gate_log: app.gateLog ?? true,
        live: (events) => {
          ref.hub.live(events)
          if (ref.held.watchers) forward(() => ref.stub.live({ epoch: ref.epoch, events }))
        },
        log_retained_turns: app.retainedTurns,
        memory_budget:
          env.OBJECT_MEMORY_BUDGET_BYTES === undefined
            ? begun.value_limit
            : SessionOptions.policy(env.OBJECT_MEMORY_BUDGET_BYTES, 'OBJECT_MEMORY_BUDGET_BYTES'),
        published: (events, bytes) => {
          ref.hub.publish(events, bytes)
          if (ref.held.watchers)
            forward(() => ref.stub.publish({ bytes, epoch: ref.epoch, events }))
        },
        resume: app.gateLog ?? true,
        wake: () => ref.hub.notify(),
        ...(env.MODEL_WEBSOCKET_MESSAGE_BYTES_MAX === undefined
          ? {}
          : {
              websocket_message_bytes_max: SessionOptions.policy(
                env.MODEL_WEBSOCKET_MESSAGE_BYTES_MAX,
                'MODEL_WEBSOCKET_MESSAGE_BYTES_MAX',
              ),
            }),
      },
    ).catch(() => undefined))
  if (!runtime) {
    await stub.end({ epoch, outcome: 'settled' }).catch(() => undefined)
    return undefined
  }

  const entry: Warm = reused ?? {
    busy: true,
    epoch,
    opening: begun.turn.opening,
    ref,
    runtime,
    subscription: descriptor.subscription,
    thinking: undefined,
    used: Date.now(),
  }
  entry.busy = true
  entry.epoch = epoch
  ref.finishing = () => ({
    timing: {
      driver: 'worker',
      observed_ms: performance.now() - started,
      runtime_id: runtime.metrics.timing.runtime_id,
      runtime_reused: reused !== undefined,
    },
  })
  control.cancel = (id) => {
    ref.forwarding = ref.forwarding
      .then(async () => {
        const cancel = await runtime.cancel(scope, id, {
          cancelled: true,
          error: 'request cancelled',
          timing: { observed_ms: performance.now() - started },
        })
        if (cancel.turn?.report.status === 'running') ref.blocked.add(id)
        renewed(await stub.cancelled({ ...cancel, epoch, request_id: id }))
      })
      .catch(() => {})
  }
  const end = async (outcome: Lease.End['outcome']) => {
    const kept = outcome === 'settled' && !held.stale && keep(entry)
    if (!kept) await runtime.dispose().catch(() => {})
    await ref.forwarding
    if (!held.stale) await stub.end({ epoch, outcome }).catch(() => undefined)
    entry.busy = false
    entry.used = Date.now()
    if (kept) {
      warm.set(options.key, entry)
      await evict(
        warm,
        SessionOptions.policy(env.RUNTIME_MEMORY_BUDGET_BYTES, 'RUNTIME_MEMORY_BUDGET_BYTES'),
      )
    } else if (warm.get(options.key) === entry) warm.delete(options.key)
  }

  const submitted = await (async () => {
    try {
      if (!reused && (await runtime.pending(scope)).length) return 'pending'
      const provider = descriptor.provider ?? 'claude'
      if (await runtime.admit(requestId, provider, provider)) return 'settled'
      const accepted = await runtime.submit(scope, {
        buffered: true,
        ...(Number.isSafeInteger(input.instruction_revision)
          ? { instruction_revision: input.instruction_revision as number }
          : {}),
        metadata: descriptor,
        prompt: input.prompt as string,
        request_id: requestId,
      })
      if (accepted.submitted !== 'accepted') return 'settled'
      if (!reused)
        await runtime.open(
          SessionOptions.config(
            descriptor,
            await configOptions(options, {
              date: begun.turn!.date,
              descriptor,
              sessionId: begun.session_id,
            }),
          ),
          runtimeOptions(options, {
            ref,
            sessionId: begun.session_id,
            valueLimit: begun.value_limit,
          }),
        )
      if (descriptor.thinking && entry.thinking !== descriptor.thinking) {
        await runtime.setThinking(descriptor.thinking)
        entry.thinking = descriptor.thinking
      }
      return accepted.turn
    } catch {
      return held.stale ? 'stale' : 'pending'
    }
  })()
  if (typeof submitted === 'string') {
    await end(submitted === 'pending' ? 'pending' : 'settled')
    return undefined
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  let beating = true
  const beat = () => {
    timer = setTimeout(
      async () => {
        if (!beating) return
        if (Date.now() - held.last >= interval)
          renewed(
            await stub
              .beat({ epoch })
              .catch(() => ({ kind: 'held' as const, watchers: held.watchers })),
          )
        if (held.stale) await runtime.dispose().catch(() => {})
        if (beating) beat()
      },
      Math.max(0, held.last + interval - Date.now()),
    )
  }
  beat()

  const driving = (async (): Promise<'pending' | 'settled' | 'stale'> => {
    try {
      for (;;) {
        const version = hub.version
        const driven = await runtime.drive(requestId)
        if (held.stale) return 'stale'
        if (driven.retry) return 'pending'
        if (driven.finished?.report.request_id === requestId) break
        if (driven.finished) continue
        if (driven.idle) {
          const found = await runtime.turn(scope, requestId)
          if (found && found.report.status !== 'queued' && found.report.status !== 'running') break
          return 'pending'
        }
        if (driven.waiting || driven.busy) await hub.wait(begun.recovery_ms, version)
      }
      return (await runtime.settle()) ? 'settled' : 'pending'
    } catch {
      return held.stale ? 'stale' : 'pending'
    } finally {
      beating = false
      if (timer !== undefined) clearTimeout(timer)
    }
  })()
  const settled = driving.then(async (outcome) => {
    await end(outcome === 'stale' ? 'settled' : outcome)
    return outcome
  })

  const allowed = async () => {
    if (descriptor.expires_at !== undefined && descriptor.expires_at <= Date.now()) return false
    if (!app.active) return true
    try {
      return await app.active(descriptor.account_id, descriptor.grant, env)
    } catch {
      return false
    }
  }
  const floor = submitted.first_seq - 1
  if (cursor.after > floor) cursor.after = floor
  const read = async (after: number): Promise<Contracts.LogPage> => {
    if (!(await allowed())) throw new Error('access token expired or revoked')
    return (
      hub.recent(after, requestId) ??
      (after >= floor
        ? { events: [], has_more: false, next_cursor: after }
        : await runtime.page(scope, after, cursor.limit, requestId))
    )
  }
  const streamed = hub.stream(
    cursor.after,
    SessionOptions.policy(env.EVENT_STREAM_KEEPALIVE_MS, 'EVENT_STREAM_KEEPALIVE_MS'),
    read,
    (event) => {
      const body = event.event as { source?: unknown; type?: unknown } | undefined
      return body?.source === undefined && body?.type === 'result'
    },
    { live: cursor.live, requestId },
  )

  const relay = new TransformStream<Uint8Array, Uint8Array>()
  const writer = relay.writable.getWriter()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let sent = cursor.after
  const pipe = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      for (const found of decoder.decode(value).matchAll(/^id: (\d+)$/gm))
        sent = Math.max(sent, Number(found[1]))
      await writer.write(value)
    }
  }
  void (async () => {
    await writer.write(encoder.encode(': server-timing session_route;desc=worker\n\n'))
    const local = streamed.body!.getReader()
    const piping = pipe(local)
    const outcome = await Promise.race([settled, piping.then(() => undefined)])
    if (outcome === undefined || (await settled) === 'settled') {
      await piping
      await settled
      return await writer.close()
    }
    await local.cancel().catch(() => {})
    await piping.catch(() => {})
    const fallback = await options.fallback(sent)
    if (fallback.body) await pipe(fallback.body.getReader())
    await writer.close()
  })().catch((error: unknown) => writer.abort(error).catch(() => {}))

  return new Response(relay.readable, {
    headers: {
      'cache-control': 'no-store',
      'content-type': 'text/event-stream',
      'server-timing': 'session_route;desc=worker',
    },
  })
}

export declare namespace turn {
  type Options<E extends App.Env> = {
    app: App.create.Options<E>
    body: string
    descriptor: App.SessionDescriptor
    egress: App.PrivateBinding
    env: E
    fallback(after: number): Promise<Response>
    key: string
    request: Request
  }
}

async function configOptions<E extends App.Env>(
  options: turn.Options<E>,
  bound: { date: string | undefined; descriptor: App.SessionDescriptor; sessionId: string },
): Promise<SessionOptions.config.Options<E>> {
  const { app, env } = options
  const descriptor = bound.descriptor
  const authority = authorityOf(descriptor, bound.sessionId)
  const provider = descriptor.provider ?? 'claude'
  const model = descriptor.model ?? (provider === 'claude' ? env.CLAUDE_MODEL : undefined)
  const other = provider === 'codex' ? 'claude' : 'codex'
  const both = app.harnesses === 'both'

  return {
    app,
    attached: [],
    both,
    child: undefined,
    codexEndpoint: codexEndpoint(descriptor),
    date: () => {
      if (bound.date === undefined) throw new Error('the session date is not bound')
      return bound.date
    },
    enabled: false,
    env,
    hands: app.hands === 'always',
    limits: await app.limits?.({ authority, model, provider }, env),
    mcpServers: mcpServers(app, { authority, env }),
    model,
    other,
    otherLimits: both
      ? await app.limits?.({ authority, model: undefined, provider: other }, env)
      : undefined,
    provider,
    scope,
    sessionId: bound.sessionId,
    shell: undefined,
  }
}

function authorityOf(descriptor: App.SessionDescriptor, sessionId: string): App.SessionAuthority {
  return {
    account_id: descriptor.account_id,
    executor_id: descriptor.executor_id,
    session_id: sessionId,
    session_name: descriptor.session_name,
  }
}

function codexEndpoint(descriptor: App.SessionDescriptor): string {
  return descriptor.subscription
    ? 'https://chatgpt.com/backend-api/codex'
    : 'https://api.openai.com/v1'
}

function cursorOf(
  request: Request,
  env: App.Env,
): { after: number; limit: number; live: boolean } | undefined {
  const url = new URL(request.url)
  const after = Math.max(
    Number(url.searchParams.get('after') ?? '0'),
    Number(request.headers.get('last-event-id') ?? '0'),
  )
  const limit = Number(url.searchParams.get('limit') ?? env.EVENT_PAGE_SIZE)
  return Number.isSafeInteger(after) &&
    after >= 0 &&
    Number.isSafeInteger(limit) &&
    limit >= 1 &&
    limit <= SessionOptions.policy(env.EVENT_PAGE_SIZE, 'EVENT_PAGE_SIZE')
    ? { after, limit, live: url.searchParams.get('live') === '1' }
    : undefined
}

function mcpServers<E extends App.Env>(
  app: App.create.Options<E>,
  options: { authority: App.SessionAuthority; env: E },
): Contracts.McpServer[] {
  return typeof app.mcp?.servers === 'function'
    ? app.mcp.servers(options.authority, options.env)
    : (app.mcp?.servers ?? [])
}

function runtimeOptions<E extends App.Env>(
  options: turn.Options<E>,
  bound: { ref: Ref; sessionId: string; valueLimit: number },
): Contracts.RuntimeOptions {
  const { app, egress, env } = options
  const ref = bound.ref
  const descriptor = ref.descriptor
  const authority = authorityOf(descriptor, bound.sessionId)
  const githubToken = app.github?.token
  const github = { token: githubToken ? () => githubToken(env, authority) : undefined }
  const guarded = (subagent?: Contracts.Subagent) => {
    const hostFetch = app.codeMode?.fetch?.(authority, env, subagent)
    return Egress.guard(
      hostFetch ? GitHub.wrap(hostFetch, github) : GitHub.archives(undefined, github),
    )
  }
  const servers = mcpServers(app, { authority, env })
  const mcpFetch = (subagent?: Contracts.Subagent) =>
    app.mcp?.fetch?.(authority, env, subagent) ??
    ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init))
  const model = (dispatch: App.ModelDispatch, body: BodyInit, signal: AbortSignal) =>
    egress.fetch(
      new Request('https://egress.internal/model', {
        body,
        headers: {
          'content-type': 'application/octet-stream',
          'x-nanocode-model': headerJson(dispatch),
        },
        method: 'POST',
        signal,
      }),
    )
  const refused = () => {
    throw new Error('a Worker-driven turn has no remote children, parent or hands')
  }

  return SessionOptions.runtime(descriptor, {
    app,
    authority,
    child: undefined,
    codexEndpoint: codexEndpoint(descriptor),
    env,
    fetch: { cell: guarded(), guarded },
    host: {
      blocked: () => ref.held.stale || ref.blocked.size > 0,
      chaos: () => {},
      children: { close: refused, open: refused, post: refused, run: refused, wait: refused },
      count: () => {},
      diagnostic: () => {},
      dispatched: () => {},
      dispatching: () => {},
      durable: async () => {},
      egress: () => egress,
      finishing: () => ref.finishing(),
      grant: () => ref.descriptor.grant,
      hand: {
        active: () => {},
        allowed: async () => false,
        cancel: () => {},
        executor: () => undefined,
        record: () => {},
        recover: async () => null,
      },
      headed: (dispatch, body, signal) => model(dispatch, body, signal),
      modelStarted: () => {},
      parent: { post: refused, take: () => undefined },
      sleep: undefined,
      spares: {
        adopt: async () => undefined,
        keep: (spare) => {
          try {
            spare.socket.close(1000, 'closed')
          } catch {}
        },
        park: (_request, handshake) => {
          void handshake.then((response) => response.webSocket?.close()).catch(() => {})
        },
        take: () => undefined,
      },
    },
    mcp: {
      fetch: mcpFetch,
      servers,
      session: mcpFetch(),
      store: servers.length ? app.mcp?.store?.(env) : undefined,
    },
    outbound: { cancel: () => {}, connecting: undefined, failed: () => false },
    shell: undefined,
    valueLimit: bound.valueLimit,
  })
}

async function evict(warm: Map<string, Warm>, budget: number): Promise<void> {
  let total = 0
  for (const entry of warm.values()) total += entry.runtime.memoryBytes
  const idle = [...warm].filter(([, entry]) => !entry.busy).sort((a, b) => a[1].used - b[1].used)
  for (const [key, entry] of idle) {
    if (total <= budget) return
    warm.delete(key)
    total -= entry.runtime.memoryBytes
    await entry.runtime.dispose().catch(() => {})
  }
}

function keep(entry: Warm): boolean {
  return entry.runtime.reusable && !entry.runtime.mcpUnavailable.length
}

function leasedStub(
  ref: Ref,
  renewed: <T extends { kind: string; watchers?: boolean }>(result: T) => T,
): RemoteSql.Stub {
  return {
    blobGet: async (request) => renewed(await ref.stub.blobGet({ ...request, epoch: ref.epoch })),
    blobPut: async (request) => renewed(await ref.stub.blobPut({ ...request, epoch: ref.epoch })),
    sqlTransaction: async (request) =>
      renewed(await ref.stub.sqlTransaction({ ...request, epoch: ref.epoch })),
  }
}
