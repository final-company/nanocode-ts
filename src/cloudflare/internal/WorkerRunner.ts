import * as AgentRuntime from '../../AgentRuntime.ts'
import type * as Contracts from '../../Contracts.ts'
import type * as App from '../App.ts'
import * as Sql from '../Sql.ts'
import * as GateStore from './GateStore.ts'
import { headerJson, json } from './Http.ts'

const noLocalSql: Contracts.SqlHost = {
  transaction() {
    throw new Error('a Worker-driven GateStore session executes no local SQL')
  },
}

const defaultIdleMs = 5_000

const defaultMaxWarmSessions = 1

const defaultRetireBytes = 64 * 1024 * 1024

const defaultMaxMemoryBytes = 80 * 1024 * 1024

const snapshotPrefix = new TextEncoder().encode('\0nanocode-snapshot\0')

function defaultEndpoint(provider: Contracts.ModelProvider): string {
  return provider === 'codex'
    ? 'https://api.openai.com/v1/responses'
    : 'https://api.anthropic.com/v1/messages'
}

function isSnapshot(digest: Uint8Array, id: string): boolean {
  const name = new TextEncoder().encode(id)
  if (digest.length !== snapshotPrefix.length + name.length) return false
  for (let index = 0; index < snapshotPrefix.length; index++)
    if (digest[index] !== snapshotPrefix[index]) return false
  for (let index = 0; index < name.length; index++)
    if (digest[snapshotPrefix.length + index] !== name[index]) return false
  return true
}

type Prefetched = {
  claimed: boolean
  id: string
  live: Contracts.GateLive | null | undefined
  opened: GateStore.Opened
  snapshot: Uint8Array | null | undefined
}

function cached(store: () => GateStore.Client, options: cached.Options = {}): cached.ReturnType {
  const onHead = options.onHead ?? (() => {})
  let claimedOnce = false
  let opened = false
  let prefetched: Prefetched | undefined

  async function open(session: Contracts.GateSession): Promise<Prefetched> {
    opened = true
    const found = await store().open(session)
    prefetched = {
      claimed: false,
      id: session.id,
      live: found.live,
      opened: found,
      snapshot: found.snapshot,
    }
    return prefetched
  }

  async function opening(session: Contracts.GateSession): Promise<Prefetched | undefined> {
    if (prefetched?.id === session.id) return prefetched
    if (opened) return undefined
    return open(session)
  }

  return {
    async append(request) {
      let result: Contracts.GateAppended
      try {
        result = await store().append(request)
      } catch (error) {
        prefetched = undefined
        throw error
      }
      if (result.status === 'committed') {
        if (prefetched) {
          prefetched.live = undefined
          prefetched.snapshot = undefined
        }
        onHead(result.head, request.session.key)
      } else {
        prefetched = undefined
      }
      return result
    },
    chunks(request) {
      return store().chunks(request)
    },
    async claim(session) {
      const current = prefetched
      if (!claimedOnce && current?.id === session.id && !current.claimed) {
        claimedOnce = true
        const head = current.opened.claimed
        current.claimed = true
        if (current.live !== undefined) current.live = { gates: current.live?.gates ?? [], head }
        onHead(head, session.key)
        return head
      }
      if (!claimedOnce && !opened) {
        claimedOnce = true
        const found = await open(session)
        const head = found.opened.claimed
        found.claimed = true
        if (found.live !== undefined) found.live = { gates: found.live?.gates ?? [], head }
        onHead(head, session.key)
        return head
      }
      claimedOnce = true
      prefetched = undefined
      const head = await store().claim(session)
      onHead(head, session.key)
      return head
    },
    known(_tip) {},
    async live(session) {
      const found = await opening(session)
      if (!found || found.live === undefined) return store().live(session)

      const live = found.live
      found.live = undefined
      if (live === null) return { gates: [], head: found.opened.claimed }
      return live
    },
    async liveAfter(request) {
      const found = await opening(request.session)
      if (!found || found.live === undefined) return store().liveAfter(request)

      const live = found.live
      found.live = undefined
      if (live === null) return { gates: [], head: found.opened.claimed }
      const first = live.head.root === 0 ? 1 : live.head.root
      const start = Math.max(0, request.after + 1 - first)
      const end =
        request.until === undefined ? live.gates.length : Math.max(start, request.until + 1 - first)
      return { gates: live.gates.slice(start, end), head: live.head }
    },
    putTemplate(request) {
      if (prefetched) prefetched.snapshot = undefined
      return store().putTemplate(request)
    },
    template(digest) {
      const current = prefetched
      if (current?.snapshot !== undefined && isSnapshot(digest, current.id)) {
        const snapshot = current.snapshot
        current.snapshot = undefined
        return snapshot
      }
      return store().template(digest)
    },
    async tip(session) {
      if (claimedOnce) {
        return store().tip(session)
      }
      const found = await opening(session)
      if (found) {
        const live = found.opened.live
        return live === null ? null : { check: found.opened.check, head: live.head }
      }
      return store().tip(session)
    },
  }
}

declare namespace cached {
  type Options = {
    onHead?: ((head: Contracts.GateHead, sessionKeyHash?: bigint) => void) | undefined
  }

  type ReturnType = Contracts.GateShard & {
    known(tip: Contracts.GateTip | null | undefined): void
  }
}

export type TurnResult = {
  report: Contracts.TurnReport
  wasm_memory_bytes: number
}

type WarmEntry = {
  active: number
  configKey: string
  epoch: number | undefined
  fresh: number | undefined
  last: number | undefined
  lastUsedAt: number
  live: Contracts.HostOptions['live']
  published: Contracts.HostOptions['published']
  runtime: AgentRuntime.AgentRuntime
  sessionKeyHash: bigint | undefined
}

function grown(entry: WarmEntry, options: grown.Options): boolean {
  if (entry.runtime.memoryBytes >= defaultMaxMemoryBytes) return true
  return entry.fresh !== undefined && entry.runtime.memoryBytes - entry.fresh > options.retireBytes
}

declare namespace grown {
  type Options = { retireBytes: number }
}

type DispatchRef = {
  dispatch: Contracts.RuntimeOptions['dispatch']
  live: Contracts.HostOptions['live']
  published: Contracts.HostOptions['published']
  stub: DurableObjectStub<GateStore.Store>
  toolsCall: NonNullable<Contracts.RuntimeOptions['tools']>['call'] | undefined
}

async function driveTurn(
  runtime: AgentRuntime.AgentRuntime,
  options: {
    metadata?: Record<string, unknown> | undefined
    prompt: string
    requestId: string
    scope: string
  },
): Promise<TurnResult> {
  let wasmMemoryBytes = runtime.memoryBytes
  await runtime.submit(options.scope, {
    metadata: options.metadata ?? {},
    prompt: options.prompt,
    request_id: options.requestId,
  })

  let idleCount = 0
  for (;;) {
    const pending = await runtime.pending(options.scope)
    const next = pending[0]
    if (!next) break
    const driven = await runtime.drive(next.report.request_id)
    wasmMemoryBytes = Math.max(wasmMemoryBytes, runtime.memoryBytes)
    if (driven.retry) throw new Error('worker turn requires retry')
    if (driven.finished) {
      idleCount = 0
      if (driven.finished.report.request_id === options.requestId) break
      continue
    }
    if (driven.waiting) await new Promise((resolve) => setTimeout(resolve, 1))
    else if (driven.idle) {
      idleCount++
      if (idleCount >= 3) break
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
  }

  const found = await runtime.turn(options.scope, options.requestId)
  wasmMemoryBytes = Math.max(wasmMemoryBytes, runtime.memoryBytes)
  if (!found) throw new Error(`turn ${options.requestId} finished without a report`)
  return { report: found.report, wasm_memory_bytes: wasmMemoryBytes }
}

export async function runTurn(options: runTurn.Options): Promise<TurnResult> {
  const memoryBudget = options.memoryBudget ?? Sql.valueLimitBytes
  const runtime = await AgentRuntime.instantiate(options.wasm, noLocalSql, {
    gate_shard: GateStore.shardHost(options.store),
    // A Worker holds no pending turns of its own: write each prompt before reporting it running.
    log_acknowledge_started: true,
    live: options.live ?? (() => {}),
    log_restarts: options.restarts ?? 4,
    log_retained_turns: options.retainedTurns,
    memory_budget: memoryBudget,
    published: options.published ?? (() => {}),
    resume: options.resume ?? true,
    wake() {},
  })

  try {
    const provider = options.provider ?? 'claude'
    await runtime.open(
      {
        ...(options.autoCompactWindowTokens === undefined
          ? {}
          : { auto_compact_window_tokens: options.autoCompactWindowTokens }),
        ...(options.claudeOrchestration === undefined
          ? {}
          : { claude_orchestration: options.claudeOrchestration }),
        code_mode: options.codeMode ?? false,
        endpoint: options.endpoint ?? defaultEndpoint(provider),
        ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
        ...(options.logQuery ? { log_query: true } : {}),
        ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
        model: options.model,
        provider,
        scope: options.scope,
        session_id: options.sessionId,
        subscription: options.subscription ?? false,
        ...(options.thinking === undefined ? {} : { thinking: options.thinking }),
        tools: options.tools?.definitions ?? [],
      },
      {
        dispatch: options.dispatch,
        ...(options.tools ? { tools: { call: options.tools.call } } : {}),
      },
    )

    return await driveTurn(runtime, {
      metadata: options.metadata,
      prompt: options.prompt,
      requestId: options.requestId,
      scope: options.scope,
    })
  } finally {
    await runtime.dispose().catch(() => undefined)
  }
}

export declare namespace runTurn {
  type Options = {
    autoCompactWindowTokens?: number | undefined
    claudeOrchestration?: Contracts.ClaudeOrchestration | undefined
    codeMode?: boolean | undefined
    dispatch: Contracts.RuntimeOptions['dispatch']
    endpoint?: string | undefined
    instructions?: string | undefined
    live?: Contracts.HostOptions['live'] | undefined
    logQuery?: boolean | undefined
    maxTokens?: number | undefined
    memoryBudget?: number | undefined
    metadata?: Record<string, unknown> | undefined
    model: string
    prompt: string
    provider?: Contracts.ModelProvider | undefined
    published?: Contracts.HostOptions['published'] | undefined
    requestId: string
    restarts?: number | undefined
    resume?: boolean | undefined
    retainedTurns?: number | undefined
    scope: string
    sessionId: string
    store: Contracts.GateShard
    subscription?: boolean | undefined
    thinking?: Contracts.Thinking | undefined
    tools?:
      | {
          call: NonNullable<Contracts.RuntimeOptions['tools']>['call']
          definitions: Contracts.HostTool[]
        }
      | undefined
    wasm: WebAssembly.Module
  }
}

export type Env = {
  CLAUDE_MODEL?: string
  GATE_STORE: DurableObjectNamespace<GateStore.Store>
  MEMORY_BUDGET_BYTES?: string
  MODEL_AUTH?: string
}

async function sessionIdentifier(account: string, name: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${account}\0${name}`)),
  )
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = [...bytes.subarray(0, 16)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function create<E extends Env>(options: create.Options<E>): create.ReturnType<E> {
  const { GateStore: StoreClass } = GateStore.create({ valueLimit: options.valueLimit })
  const scope = 'owner'
  const encoder = new TextEncoder()
  const idleMs = options.idleMs ?? defaultIdleMs
  const maxWarmSessions = options.maxWarmSessions ?? defaultMaxWarmSessions
  const retireBytes = options.retireBytes ?? defaultRetireBytes
  const warm = new Map<string, { entry: WarmEntry; ref: DispatchRef; store: cached.ReturnType }>()
  const sessionQueues = new Map<string, Promise<void>>()
  let retiring: Promise<void> = Promise.resolve()

  async function serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = sessionQueues.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    sessionQueues.set(key, tail)
    await previous
    try {
      return await task()
    } finally {
      release()
      if (sessionQueues.get(key) === tail) sessionQueues.delete(key)
    }
  }

  async function evict(key: string): Promise<void> {
    const held = warm.get(key)
    if (!held) return
    if (held.entry.active > 0) return
    warm.delete(key)

    const previous = retiring
    const next = previous
      .catch(() => undefined)
      .then(() => held.entry.runtime.dispose().catch(() => undefined))
    retiring = next
    await next
  }

  async function evictOldest(): Promise<void> {
    while (warm.size >= maxWarmSessions && warm.size > 0) {
      let victim: string | undefined
      for (const [key, held] of warm) {
        if (held.entry.active === 0) {
          victim = key
          break
        }
      }
      if (victim === undefined) break
      await evict(victim)
    }
  }

  async function sweepIdle(): Promise<void> {
    if (idleMs <= 0) return
    const now = Date.now()
    for (const [key, held] of warm) {
      if (held.entry.active > 0) continue
      if (now - held.entry.lastUsedAt > idleMs) await evict(key)
    }
  }

  async function fetch(request: Request, env: E): Promise<Response> {
    const url = new URL(request.url)
    const principal = await options.authenticate(request, env)
    if (!principal) return json({ error: 'unauthorized' }, 401)
    const account = typeof principal === 'string' ? principal : principal.account

    if (url.pathname === '/health')
      return json({
        auth: env.MODEL_AUTH ?? 'api_key',
        mode: 'worker-gate-store',
        model: env.CLAUDE_MODEL ?? 'claude-opus-5-5',
        ok: true,
        warm_sessions: warm.size,
      })

    const match = /^\/sessions\/([^/]+)(?:\/(turns|metrics|delete))?$/.exec(url.pathname)
    if (!match) return json({ error: 'route not found' }, 404)

    let name: string
    try {
      name = decodeURIComponent(match[1]!)
    } catch {
      return json({ error: 'invalid session encoding' }, 400)
    }
    if (!name || name.includes('\0')) return json({ error: 'invalid session name' }, 400)

    const route = match[2] ?? 'metrics'
    const sessionKey = `${account}\0${name}`
    const router = GateStore.connect(env.GATE_STORE, { shards: options.shards })
    const stub = router.get(sessionKey)

    if (route === 'metrics' && request.method === 'GET') {
      const sharded = (options.shards ?? 1) > 1
      const sessionId = await sessionIdentifier(account, name)
      const stats = sharded ? await stub.statsById(sessionId) : await stub.stats()
      return json({
        mode: 'worker-gate-store',
        session: name,
        store: stats,
        warm_sessions: warm.size,
      })
    }

    if (route === 'delete' && request.method === 'POST') {
      const sharded = (options.shards ?? 1) > 1
      const sessionId = await sessionIdentifier(account, name)
      await serialized(sessionKey, async () => {
        await evict(sessionKey)
        if (sharded) await stub.forgetById(sessionId)
        else await stub.destroy()
      })
      return json({ deleted: true })
    }

    if (route !== 'turns' || request.method !== 'POST')
      return json({ error: 'method not allowed' }, 405)

    let input: Record<string, unknown>
    try {
      input = (await request.json()) as Record<string, unknown>
    } catch {
      return json({ error: 'invalid JSON' }, 400)
    }

    const requestId = typeof input.request_id === 'string' ? input.request_id.trim() : ''
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
    if (!requestId || !prompt)
      return json({ error: 'request_id and prompt must be nonempty strings' }, 400)

    const provider: Contracts.ModelProvider =
      input.provider === 'codex' || input.provider === 'antigravity' ? input.provider : 'claude'
    const model =
      typeof input.model === 'string' && input.model
        ? input.model
        : provider === 'codex'
          ? 'gpt-6.1-sol'
          : (env.CLAUDE_MODEL ?? 'claude-opus-5-5')
    const sessionId = await sessionIdentifier(account, name)
    const authority: App.SessionAuthority = {
      account_id: account,
      session_id: sessionId,
      session_name: name,
    }
    const egress = options.egress(env)
    const subscription = env.MODEL_AUTH === 'subscription'
    const dispatch: Contracts.RuntimeOptions['dispatch'] = async (call, signal) => {
      const modelDispatch: App.ModelDispatch = {
        authority,
        endpoint: call.endpoint,
        headers: call.headers,
        length: call.length,
        origin: call.origin,
        ...(call.provider === null ? {} : { provider: call.provider }),
        subagent: call.subagent,
        subscription,
      }
      const body =
        call.body instanceof Uint8Array
          ? (call.body as Uint8Array<ArrayBuffer>)
          : call.body.pipeThrough(new FixedLengthStream(call.length))
      return egress.fetch(
        new Request('https://egress.internal/model', {
          body,
          headers: {
            'content-type': 'application/octet-stream',
            'x-nanocode-model': headerJson(modelDispatch),
          },
          method: 'POST',
          signal,
        }),
      )
    }

    const memoryBudget =
      env.MEMORY_BUDGET_BYTES === undefined
        ? (options.memoryBudget ?? Sql.valueLimitBytes)
        : Number(env.MEMORY_BUDGET_BYTES)

    const toolsCall = options.tools
      ? (
          toolName: string,
          toolInput: unknown,
          signal: AbortSignal,
          context: Contracts.ToolCallContext,
        ) =>
          options.tools!.call({ authority, context, input: toolInput, name: toolName }, env, signal)
      : undefined

    const orchestration =
      input.claude_orchestration === 'direct' || input.claude_orchestration === 'code_mode'
        ? input.claude_orchestration
        : undefined
    const configKey = JSON.stringify([provider, model, orchestration, subscription])

    const run = async (
      published?: Contracts.HostOptions['published'],
      live?: Contracts.HostOptions['live'],
    ): Promise<TurnResult> => {
      if (maxWarmSessions <= 0) {
        await retiring
        return runTurn({
          ...(options.autoCompactWindowTokens === undefined
            ? {}
            : { autoCompactWindowTokens: options.autoCompactWindowTokens }),
          ...(orchestration === undefined ? {} : { claudeOrchestration: orchestration }),
          codeMode: options.codeMode ?? false,
          dispatch,
          ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
          ...(live === undefined ? {} : { live }),
          ...(options.logQuery ? { logQuery: true } : {}),
          memoryBudget,
          model,
          prompt,
          provider,
          ...(published === undefined ? {} : { published }),
          requestId,
          retainedTurns: options.retainedTurns,
          scope,
          sessionId,
          store: cached(() => stub),
          subscription,
          ...(options.tools && toolsCall
            ? { tools: { call: toolsCall, definitions: options.tools.definitions } }
            : {}),
          wasm: options.wasm,
        })
      }

      return serialized(sessionKey, async () => {
        await sweepIdle()
        let emittedSse = false
        for (let attempt = 0; attempt < 2; attempt++) {
          let held = warm.get(sessionKey)
          let ephemeral = false
          if (held) {
            const usable =
              held.entry.runtime.reusable &&
              held.entry.configKey === configKey &&
              !grown(held.entry, { retireBytes }) &&
              (idleMs <= 0 || Date.now() - held.entry.lastUsedAt <= idleMs)
            if (!usable) {
              await evict(sessionKey)
              held = undefined
            } else if (held.entry.epoch !== undefined && held.entry.sessionKeyHash !== undefined) {
              const currentTip = await stub.tip({ id: sessionId, key: held.entry.sessionKeyHash })
              if (
                currentTip === null ||
                currentTip.head.epoch !== held.entry.epoch ||
                currentTip.head.last !== held.entry.last
              ) {
                await evict(sessionKey)
                held = undefined
              } else held.store.known(currentTip)
            }
          }

          if (!held) {
            await evictOldest()
            await retiring
            if (warm.size >= maxWarmSessions) ephemeral = true
            const ref: DispatchRef = {
              dispatch,
              live: live
                ? (events) => {
                    emittedSse = true
                    live(events)
                  }
                : () => {},
              published: published
                ? (events, bytes) => {
                    emittedSse = true
                    published(events, bytes)
                  }
                : () => {},
              stub,
              toolsCall,
            }
            let trackedHead: Contracts.GateHead | undefined
            let trackedKeyHash: bigint | undefined
            const store = cached(() => ref.stub, {
              onHead(head, keyHash) {
                trackedHead = head
                if (keyHash !== undefined) trackedKeyHash = keyHash
                const current = warm.get(sessionKey)
                if (current) {
                  current.entry.epoch = head.epoch
                  current.entry.last = head.last
                  if (keyHash !== undefined) current.entry.sessionKeyHash = keyHash
                }
              },
            })
            const runtime = await AgentRuntime.instantiate(options.wasm, noLocalSql, {
              gate_shard: GateStore.shardHost(store),
              log_acknowledge_started: true,
              live: (events) => ref.live?.(events),
              log_restarts: 4,
              log_retained_turns: options.retainedTurns,
              memory_budget: memoryBudget,
              published: (events, bytes) => ref.published?.(events, bytes),
              resume: true,
              wake() {},
            })
            try {
              await runtime.open(
                {
                  ...(options.autoCompactWindowTokens === undefined
                    ? {}
                    : { auto_compact_window_tokens: options.autoCompactWindowTokens }),
                  ...(orchestration === undefined ? {} : { claude_orchestration: orchestration }),
                  code_mode: options.codeMode ?? false,
                  endpoint: defaultEndpoint(provider),
                  ...(options.instructions === undefined
                    ? {}
                    : { instructions: options.instructions }),
                  ...(options.logQuery ? { log_query: true } : {}),
                  model,
                  provider,
                  scope,
                  session_id: sessionId,
                  subscription,
                  tools: options.tools?.definitions ?? [],
                },
                {
                  dispatch: (call, signal, flush) => ref.dispatch(call, signal, flush),
                  ...(options.tools
                    ? {
                        tools: {
                          call: (toolName, toolInput, signal, context) =>
                            ref.toolsCall!(toolName, toolInput, signal, context),
                        },
                      }
                    : {}),
                },
              )
            } catch (error) {
              await runtime.dispose().catch(() => undefined)
              throw error
            }
            held = {
              entry: {
                active: 0,
                configKey,
                epoch: trackedHead?.epoch,
                fresh: runtime.memoryBytes,
                last: trackedHead?.last,
                lastUsedAt: Date.now(),
                live: ref.live,
                published: ref.published,
                runtime,
                sessionKeyHash: trackedKeyHash,
              },
              ref,
              store,
            }
            if (!ephemeral) warm.set(sessionKey, held)
          } else {
            held.ref.dispatch = dispatch
            held.ref.live = live
              ? (events) => {
                  emittedSse = true
                  live(events)
                }
              : () => {}
            held.ref.published = published
              ? (events, bytes) => {
                  emittedSse = true
                  published(events, bytes)
                }
              : () => {}
            held.ref.stub = stub
            held.ref.toolsCall = toolsCall
          }

          held.entry.active++
          held.entry.lastUsedAt = Date.now()
          try {
            const result = await driveTurn(held.entry.runtime, {
              prompt,
              requestId,
              scope,
            })
            held.entry.lastUsedAt = Date.now()
            held.entry.fresh ??= held.entry.runtime.memoryBytes
            held.entry.active--
            if (ephemeral) await held.entry.runtime.dispose().catch(() => undefined)
            else if (idleMs <= 0 || grown(held.entry, { retireBytes })) await evict(sessionKey)
            return result
          } catch (error) {
            held.entry.active = Math.max(0, held.entry.active - 1)
            const message = error instanceof Error ? error.message : String(error)
            const fenced = /fenced|stale/i.test(message)
            if (ephemeral) await held.entry.runtime.dispose().catch(() => undefined)
            else await evict(sessionKey)
            if (attempt === 1 || emittedSse || fenced) throw error
          }
        }
        throw new Error('worker turn retries exhausted')
      })
    }

    if (!request.headers.get('accept')?.includes('text/event-stream')) {
      const result = await run()
      return json({
        ...result.report,
        wasm_memory_bytes: result.wasm_memory_bytes,
      })
    }

    const stream = new TransformStream<Uint8Array, Uint8Array>()
    const writer = stream.writable.getWriter()
    const write = (chunk: string) => writer.write(encoder.encode(chunk)).catch(() => undefined)
    void run(
      (events) => {
        for (const event of events)
          void write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`)
      },
      (events) => {
        for (const event of events) void write(`event: live\ndata: ${JSON.stringify(event)}\n\n`)
      },
    )
      .then(async (result) => {
        await write(`event: result\ndata: ${JSON.stringify(result.report)}\n\n`)
        await writer.close().catch(() => undefined)
      })
      .catch(async (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        await write(`event: error\ndata: ${JSON.stringify({ error: message })}\n\n`)
        await writer.close().catch(() => undefined)
      })

    return new Response(stream.readable, {
      headers: {
        'cache-control': 'no-store',
        'content-type': 'text/event-stream',
      },
    })
  }

  return { GateStore: StoreClass, fetch }
}

export declare namespace create {
  type Options<E extends Env> = {
    authenticate(
      request: Request,
      env: E,
    ): Promise<string | App.Principal | null> | string | App.Principal | null
    autoCompactWindowTokens?: number | undefined
    codeMode?: boolean | undefined
    egress(env: E): App.PrivateBinding
    idleMs?: number | undefined
    instructions?: string | undefined
    logQuery?: boolean | undefined
    maxWarmSessions?: number | undefined
    memoryBudget?: number | undefined
    retainedTurns?: number | undefined
    retireBytes?: number | undefined
    shards?: number | undefined
    tools?:
      | {
          call(call: App.HostToolCall, env: E, signal: AbortSignal): Promise<unknown>
          definitions: Contracts.HostTool[]
        }
      | undefined
    valueLimit?: number | undefined
    wasm: WebAssembly.Module
  }

  type ReturnType<E extends Env> = {
    GateStore: new (ctx: DurableObjectState, env: unknown) => GateStore.Store
    fetch(request: Request, env: E): Promise<Response>
  }
}
