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

const checkBytes = 8

const defaultIdleMs = 5_000

const defaultMaxWarmSessions = 1

const defaultRetireBytes = 48 * 1024 * 1024

const defaultMaxMemoryBytes = 64 * 1024 * 1024

const snapshotPrefix = new TextEncoder().encode('\0nanocode-snapshot\0')

export function defaultEndpoint(provider: Contracts.ModelProvider, subscription = false): string {
  if (provider === 'codex')
    return subscription ? 'https://chatgpt.com/backend-api/codex' : 'https://api.openai.com/v1'
  if (provider === 'antigravity')
    return subscription
      ? 'https://daily-cloudcode-pa.googleapis.com'
      : 'https://generativelanguage.googleapis.com'
  return subscription
    ? 'https://api.anthropic.com/v1/messages?beta=true'
    : 'https://api.anthropic.com/v1/messages'
}

function gateCheck(gate: Uint8Array): bigint {
  if (gate.length < checkBytes) throw new Error('a gate is shorter than its check')
  const view = new DataView(gate.buffer, gate.byteOffset + gate.length - checkBytes, checkBytes)
  return view.getBigUint64(0, true)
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

function hexDigest(digest: Uint8Array): string {
  let out = ''
  for (let index = 0; index < digest.length; index++) {
    const value = digest[index]!
    out += (value < 16 ? '0' : '') + value.toString(16)
  }
  return out
}

type Prefetched = {
  check: bigint | null
  claimed: boolean
  claimedHead: Contracts.GateHead
  id: string
  live: Contracts.GateLive | null | undefined
  liveAfter: number
  liveHead: Contracts.GateHead | null
  snapshot: Uint8Array | null | undefined
  snapshotRows: GateStore.SnapshotRow[] | undefined
  snapshotRowsMore: boolean
  templates: Map<string, Uint8Array> | undefined
}

function cached(store: () => GateStore.Client, options: cached.Options = {}): cached.ReturnType {
  const onHead = options.onHead ?? (() => {})
  let known: Contracts.GateTip | undefined
  let opened = false
  let prefetched: Prefetched | undefined

  async function open(session: Contracts.GateSession): Promise<Prefetched> {
    opened = true
    const found = await store().open(session)
    let templates: Map<string, Uint8Array> | undefined
    if (found.templates && found.templates.length > 0) {
      templates = new Map()
      for (const entry of found.templates) templates.set(hexDigest(entry.digest), entry.body)
    }
    prefetched = {
      check: found.check,
      claimed: false,
      claimedHead: found.claimed,
      id: session.id,
      live: found.live,
      liveAfter: found.live_after ?? 0,
      liveHead: found.live?.head ?? null,
      snapshot: found.snapshot,
      snapshotRows: found.snapshot_rows,
      snapshotRowsMore: found.snapshot_rows_more ?? false,
      templates,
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
      const result = await store().append(request)
      if (result.status === 'committed') {
        known = { check: gateCheck(request.gate), head: result.head }
        onHead(result.head, request.session.key)
      } else {
        known = undefined
        prefetched = undefined
      }
      return result
    },
    chunks(request) {
      return store().chunks(request)
    },
    async claim(session) {
      const current = prefetched
      const found = current?.id === session.id && !current.claimed ? current : await open(session)
      const head = found.claimedHead
      found.claimed = true
      if (found.live !== undefined) found.live = { gates: found.live?.gates ?? [], head }
      known = { check: found.check, head }
      onHead(head, session.key)
      return head
    },
    clearPrefetched() {
      if (!prefetched) return
      prefetched.live = undefined
      prefetched.snapshot = undefined
      prefetched.snapshotRows = undefined
      prefetched.snapshotRowsMore = false
      prefetched.templates = undefined
    },
    known(tip) {
      known = tip ?? undefined
    },
    async live(session) {
      const found = await opening(session)
      if (!found || found.live === undefined || found.liveAfter > 0) return store().live(session)

      const live = found.live
      found.live = undefined
      if (live === null) throw new Error('the session was never claimed')
      return live
    },
    async liveAfter(request) {
      const found = await opening(request.session)
      if (!found || found.live === undefined || request.after < found.liveAfter)
        return store().liveAfter(request)

      const live = found.live
      found.live = undefined
      if (live === null) throw new Error('the session was never claimed')
      const first = Math.max(live.head.root === 0 ? 1 : live.head.root, found.liveAfter + 1)
      const start = Math.max(0, request.after + 1 - first)
      const end =
        request.until === undefined ? live.gates.length : Math.max(start, request.until + 1 - first)
      return { gates: live.gates.slice(start, end), head: live.head }
    },
    async putSnapshotRows(request) {
      const maxBatchBytes = 12 * 1024 * 1024
      let total = request.head.byteLength
      for (const row of request.rows) total += row.key.byteLength + row.body.byteLength
      if (total <= maxBatchBytes) return store().putSnapshotRows(request)

      let batch: Contracts.GateSnapshotRow[] = []
      let batchBytes = 0
      let cleared = request.cleared
      for (const row of request.rows) {
        const rowBytes = row.key.byteLength + row.body.byteLength
        if (batch.length > 0 && batchBytes + rowBytes > maxBatchBytes) {
          const staged = await store().stageSnapshotRows({
            cleared,
            ...(request.epoch === undefined ? {} : { epoch: request.epoch }),
            rows: batch,
            session: request.session,
          })
          if (!staged) return false
          cleared = false
          batch = []
          batchBytes = 0
        }
        batch.push(row)
        batchBytes += rowBytes
      }
      if (batch.length > 0 && batchBytes + request.head.byteLength > maxBatchBytes) {
        const staged = await store().stageSnapshotRows({
          cleared,
          ...(request.epoch === undefined ? {} : { epoch: request.epoch }),
          rows: batch,
          session: request.session,
        })
        if (!staged) return false
        cleared = false
        batch = []
      }
      return store().putSnapshotRows({ ...request, cleared, rows: batch })
    },
    stageSnapshotRows(request) {
      return store().stageSnapshotRows(request)
    },
    putTemplate(request) {
      return store().putTemplate(request)
    },
    async snapshotRows(session) {
      const found = await opening(session)
      if (found && found.snapshotRows !== undefined) {
        const rows = found.snapshotRows
        const more = found.snapshotRowsMore
        found.snapshotRows = undefined
        found.snapshotRowsMore = false
        found.snapshot = undefined
        if (!more) return rows
        const all = [...rows]
        let after = all[all.length - 1]?.key
        for (;;) {
          const page = await store().snapshotRowsPage({
            after,
            maxBytes: 12 * 1024 * 1024,
            session,
          })
          for (const row of page.rows) all.push(row)
          if (page.done || page.rows.length === 0) break
          after = page.rows[page.rows.length - 1]!.key
        }
        return all
      }
      if (found && found.snapshot !== undefined) {
        const snapshot = found.snapshot
        found.snapshot = undefined
        return snapshot === null ? [] : [{ body: snapshot, key: new Uint8Array(0) }]
      }
      return store().snapshotRows(session)
    },
    async snapshotRowsPage(request) {
      if (request.after === undefined) {
        const found = await opening(request.session)
        if (found && found.snapshotRows !== undefined) {
          const rows = found.snapshotRows
          const done = !found.snapshotRowsMore
          found.snapshotRows = undefined
          found.snapshotRowsMore = false
          found.snapshot = undefined
          return { done, rows }
        }
        if (found && found.snapshot !== undefined) {
          const snapshot = found.snapshot
          found.snapshot = undefined
          return {
            done: true,
            rows: snapshot === null ? [] : [{ body: snapshot, key: new Uint8Array(0) }],
          }
        }
      }
      return store().snapshotRowsPage(request)
    },
    template(digest) {
      const current = prefetched
      if (current) {
        if (current.snapshot !== undefined && isSnapshot(digest, current.id)) {
          const snapshot = current.snapshot
          current.snapshot = undefined
          return snapshot
        }
        if (current.templates && digest.length === 32) {
          const hit = current.templates.get(hexDigest(digest))
          if (hit !== undefined) return hit
        }
      }
      return store().template(digest)
    },
    async tip(session) {
      if (known && prefetched?.id === session.id) return known

      const found = await opening(session)
      if (!found) return store().tip(session)
      if (found.claimed) return known ?? store().tip(session)

      return found.liveHead === null ? null : { check: found.check, head: found.liveHead }
    },
  }
}

declare namespace cached {
  type Options = {
    onHead?: ((head: Contracts.GateHead, sessionKeyHash?: bigint) => void) | undefined
  }

  type ReturnType = Contracts.GateShard & {
    clearPrefetched(): void
    known(tip: Contracts.GateTip | null | undefined): void
  }
}

export type TurnResult = {
  report: Contracts.TurnReport
  wasm_memory_bytes: number
}

type WarmEntry = {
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
  const bytes = entry.runtime.memoryBytes
  if (bytes > defaultMaxMemoryBytes && options.retireBytes <= defaultMaxMemoryBytes) return true
  return entry.fresh !== undefined && bytes - entry.fresh > options.retireBytes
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
  const submitted = await runtime.submit(options.scope, {
    metadata: options.metadata ?? {},
    prompt: options.prompt,
    request_id: options.requestId,
  })

  if (submitted.submitted === 'accepted') {
    const driven = await runtime.drive(options.requestId)
    wasmMemoryBytes = Math.max(wasmMemoryBytes, runtime.memoryBytes)
    if (driven.retry) throw new Error('worker turn requires retry')
    const finReport = (driven.finished as any)?.report ?? driven.finished
    if (finReport && finReport.request_id === options.requestId) {
      return { report: finReport, wasm_memory_bytes: wasmMemoryBytes }
    }
  }

  for (;;) {
    const pending = await runtime.pending(options.scope)
    const next = pending[0]
    if (!next) break
    const driven = await runtime.drive(next.report.request_id)
    wasmMemoryBytes = Math.max(wasmMemoryBytes, runtime.memoryBytes)
    if (driven.retry) throw new Error('worker turn requires retry')
    if (driven.finished) {
      const finReport = (driven.finished as any)?.report ?? driven.finished
      if (finReport && finReport.request_id === options.requestId) {
        return { report: finReport, wasm_memory_bytes: wasmMemoryBytes }
      }
      break
    }
    if (driven.waiting) await new Promise((resolve) => setTimeout(resolve, 1))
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
    ...(options.gateSnapshots ? { gate_snapshots: true } : {}),
    // A Worker holds no pending turns of its own: write each prompt before reporting it running.
    log_acknowledge_started: options.acknowledgeStarted ?? true,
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
        endpoint: options.endpoint ?? defaultEndpoint(provider, options.subscription ?? false),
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
    acknowledgeStarted?: boolean | undefined
    autoCompactWindowTokens?: number | undefined
    claudeOrchestration?: Contracts.ClaudeOrchestration | undefined
    codeMode?: boolean | undefined
    dispatch: Contracts.RuntimeOptions['dispatch']
    endpoint?: string | undefined
    gateSnapshots?: boolean | undefined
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

const sessionIdCache = new Map<string, string>()

async function sessionIdentifier(account: string, name: string): Promise<string> {
  const cacheKey = account + '\0' + name
  const cachedId = sessionIdCache.get(cacheKey)
  if (cachedId !== undefined) return cachedId
  const bytes = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(cacheKey)),
  )
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = [...bytes.subarray(0, 16)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  const id =
    hex.slice(0, 8) +
    '-' +
    hex.slice(8, 12) +
    '-' +
    hex.slice(12, 16) +
    '-' +
    hex.slice(16, 20) +
    '-' +
    hex.slice(20, 32)
  if (sessionIdCache.size >= 4096) sessionIdCache.clear()
  sessionIdCache.set(cacheKey, id)
  return id
}

export function create<E extends Env>(options: create.Options<E>): create.ReturnType<E> {
  const { GateStore: StoreClass } = GateStore.create({ valueLimit: options.valueLimit })
  const scope = 'owner'
  const encoder = new TextEncoder()
  const idleMs = options.idleMs ?? defaultIdleMs
  const maxWarmSessions = options.maxWarmSessions ?? defaultMaxWarmSessions
  const retireBytes = options.retireBytes ?? defaultRetireBytes
  const gateSnapshots = options.gateSnapshots ?? true
  const acknowledgeStarted = options.acknowledgeStarted ?? false
  const staticConfigSuffix = JSON.stringify([
    options.codeMode ?? false,
    options.instructions ?? null,
    options.autoCompactWindowTokens ?? null,
  ])
  const warm = new Map<string, { entry: WarmEntry; ref: DispatchRef; store: cached.ReturnType }>()
  const active = new Map<string, number>()
  const queues = new Map<string, Promise<void>>()
  let retiring: Promise<void> = Promise.resolve()

  function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = queues.get(key) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(fn)
    const done = run.then(
      () => undefined,
      () => undefined,
    )
    queues.set(key, done)
    void done.then(() => {
      if (queues.get(key) === done) queues.delete(key)
    })
    return run
  }

  async function evict(key: string): Promise<void> {
    const held = warm.get(key)
    if (!held) return
    warm.delete(key)

    const previous = retiring
    const next = previous
      .catch(() => undefined)
      .then(() => held.entry.runtime.dispose().catch(() => undefined))
    retiring = next
    await next
  }

  async function evictOldest(limit = Math.max(0, maxWarmSessions - 1), env?: E): Promise<void> {
    while (warm.size > limit && warm.size > 0) {
      let oldest: string | undefined
      for (const key of warm.keys()) {
        if (active.has(key)) continue
        oldest = key
        break
      }
      if (oldest === undefined) break
      if (env !== undefined) {
        const entry = warm.get(oldest)
        if (entry)
          entry.ref.stub = GateStore.connect(env.GATE_STORE, { shards: options.shards }).get(oldest)
      }
      await evict(oldest)
    }
  }

  async function sweepIdle(): Promise<void> {
    if (idleMs <= 0 || warm.size === 0) return
    if (warm.size === 1) {
      const [onlyKey] = warm.keys()
      if (onlyKey !== undefined && active.has(onlyKey)) return
    }
    const now = Date.now()
    const stale: string[] = []
    for (const [key, held] of warm) {
      if (active.has(key)) continue
      if (now - held.entry.lastUsedAt > idleMs) stale.push(key)
    }
    for (const key of stale) await evict(key)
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

    const match = /^\/sessions\/([^/]+)(?:\/(turns|metrics|delete|idle))?$/.exec(url.pathname)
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
      const stats = await stub.stats()
      return json({
        mode: 'worker-gate-store',
        session: name,
        store: stats,
        warm_sessions: warm.size,
      })
    }

    if (route === 'delete' && request.method === 'POST') {
      const current = warm.get(sessionKey)
      if (current) current.ref.stub = stub
      await evict(sessionKey)
      await stub.destroy()
      return json({ deleted: true })
    }

    if (route === 'idle' && request.method === 'POST') {
      const current = warm.get(sessionKey)
      if (current) current.ref.stub = stub
      await evict(sessionKey)
      return json({ idled: true })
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
      const body = call.body as BodyInit
      return egress.fetch(
        new Request('https://egress.internal/model', {
          body,
          headers: {
            'content-length': String(call.length),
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
    const configKey =
      provider +
      '\0' +
      model +
      '\0' +
      (orchestration ?? '') +
      '\0' +
      (subscription ? '1' : '0') +
      '\0' +
      staticConfigSuffix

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
        active.set(sessionKey, (active.get(sessionKey) ?? 0) + 1)
        try {
          await sweepIdle()
          for (let attempt = 0; attempt < 2; attempt++) {
            let held = warm.get(sessionKey)
            if (held) {
              const usable =
                held.entry.runtime.reusable &&
                held.entry.configKey === configKey &&
                !grown(held.entry, { retireBytes }) &&
                (idleMs <= 0 || Date.now() - held.entry.lastUsedAt <= idleMs)
              if (!usable) {
                await evict(sessionKey)
                held = undefined
              }
            }

            if (!held) {
              await evictOldest(Math.max(0, maxWarmSessions - 1), env)
              await retiring
              const ref: DispatchRef = {
                dispatch,
                live: live ?? (() => {}),
                published: published ?? (() => {}),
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
                ...(gateSnapshots ? { gate_snapshots: true } : {}),
                log_acknowledge_started: acknowledgeStarted,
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
                    endpoint: defaultEndpoint(provider, subscription),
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
                store.clearPrefetched()
              } catch (error) {
                await runtime.dispose().catch(() => undefined)
                throw error
              }
              held = {
                entry: {
                  configKey,
                  epoch: trackedHead?.epoch,
                  fresh: undefined,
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
              const prior = warm.get(sessionKey)
              if (prior && prior !== held) await evict(sessionKey)
              warm.set(sessionKey, held)
            } else {
              held.ref.dispatch = dispatch
              held.ref.live = live ?? (() => {})
              held.ref.published = published ?? (() => {})
              held.ref.stub = stub
              held.ref.toolsCall = toolsCall
            }

            try {
              const result = await driveTurn(held.entry.runtime, {
                prompt,
                requestId,
                scope,
              })
              held.entry.lastUsedAt = Date.now()
              held.entry.fresh ??= held.entry.runtime.memoryBytes
              if (idleMs <= 0 || grown(held.entry, { retireBytes })) await evict(sessionKey)
              return result
            } catch (error) {
              await evict(sessionKey)
              if (attempt === 1) throw error
            }
          }
          throw new Error('worker turn retries exhausted')
        } finally {
          const next = (active.get(sessionKey) ?? 1) - 1
          if (next <= 0) active.delete(sessionKey)
          else active.set(sessionKey, next)
          if (warm.size > maxWarmSessions) await evictOldest(maxWarmSessions, env)
        }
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

  async function evictSession(sessionKey?: string): Promise<void> {
    if (sessionKey !== undefined) {
      await evict(sessionKey)
      return
    }
    for (const key of Array.from(warm.keys())) await evict(key)
  }

  return { GateStore: StoreClass, evict: evictSession, fetch }
}

export declare namespace create {
  type Options<E extends Env> = {
    acknowledgeStarted?: boolean | undefined
    authenticate(
      request: Request,
      env: E,
    ): Promise<string | App.Principal | null> | string | App.Principal | null
    autoCompactWindowTokens?: number | undefined
    codeMode?: boolean | undefined
    egress(env: E): App.PrivateBinding
    gateSnapshots?: boolean | undefined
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
    evict(sessionKey?: string): Promise<void>
    fetch(request: Request, env: E): Promise<Response>
  }
}
