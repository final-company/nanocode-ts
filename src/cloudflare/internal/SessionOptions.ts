import type * as Bash from '../../bash/Bash.ts'
import * as Contracts from '../../Contracts.ts'
import type * as Remote from '../../Remote.ts'
import type * as App from '../App.ts'
import { headerJson } from './Http.ts'

export type Child = { parent: string; parent_session_id: string; spec: Contracts.ChildOpen }

export type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export type HandExecutor = Remote.Executor<WebSocket>

export type Host = {
  blocked(): boolean
  chaos(name: string): void
  children: {
    close(id: string): void
    open(spec: Contracts.ChildOpen): void
    post(id: string, action: string, body: unknown): Promise<Response>
    run(
      id: string,
      requestId: string,
      prompt: string,
      revision: number | null,
    ): Promise<Contracts.ChildStart>
    wait(id: string, requestId: string): Promise<Contracts.ChildTurn>
  }
  count(name: 'host_tool_calls' | 'model_dispatches'): void
  diagnostic(header: string | null, timing: Contracts.RuntimeTiming): void
  dispatched(): void
  dispatching(): void
  durable(): Promise<void>
  egress(): App.PrivateBinding
  finishing(id: string): Record<string, unknown>
  grant(): unknown
  hand: {
    active(change: 1 | -1): void
    allowed(connection: string): Promise<boolean>
    cancel(id: number): void
    executor(connection: string): HandExecutor | undefined
    record(connection: string, request: Contracts.RemoteRequest): void
    recover(request: { call_id?: unknown; session_id?: unknown }): Promise<{ frame: string } | null>
  }
  headed(
    dispatch: App.ModelDispatch,
    body: Uint8Array<ArrayBuffer>,
    signal: AbortSignal,
  ): Promise<Response>
  modelStarted(): void
  parent: {
    post(action: string, body: unknown): Promise<Response>
    take(): Contracts.Subagent | undefined
  }
  sleep: ((milliseconds: number, signal: AbortSignal) => Promise<void>) | undefined
  spares: {
    adopt(
      request: Contracts.SpareSocket['request'],
      signal: AbortSignal,
    ): Promise<Contracts.SpareSocket | undefined>
    keep(spare: Contracts.SpareSocket): void
    park(request: Contracts.SpareSocket['request'], handshake: Promise<Response>): void
    take(request: Contracts.SpareSocket['request']): Contracts.SpareSocket | undefined
  }
}

export const codexSwitches = [
  'compact_instructions',
  'lean_tool_arguments',
  'lenient_patches',
  'verification_requested',
  'single_verification',
] as const

export const finishLevers = [
  'brief_final',
  'brief_finish',
  'clearing_cache_floors',
  'finish_ambiguity',
  'finish_check',
  'fold_finish',
  'lean_cells',
  'low_effort_rounds',
  'omit_media_on_empty_cut',
  'persist_finish',
  'persistence_nudge',
  'skip_finish_check',
  'stop_at_target',
  'tool_repair',
] as const

const cellInterruptChecks = 500

const parentSubmit = 'parent__submit_result'

export function codexOptions(
  descriptor: App.SessionDescriptor,
): Contracts.CodexOptions | undefined {
  const options: Contracts.CodexOptions = {}
  for (const name of codexSwitches) if (descriptor[name] === true) options[name] = true
  if (descriptor.max_output_tokens !== undefined)
    options.max_output_tokens = descriptor.max_output_tokens
  if (descriptor.min_wait_ms !== undefined) options.min_wait_ms = descriptor.min_wait_ms
  return Object.keys(options).length === 0 ? undefined : options
}

export function config<E extends App.Env>(
  descriptor: App.SessionDescriptor,
  options: config.Options<E>,
): Contracts.AgentConfiguration {
  const {
    app,
    attached,
    both,
    child,
    codexEndpoint,
    date,
    enabled,
    env,
    hands,
    limits,
    mcpServers,
    model,
    other,
    otherLimits,
    provider,
    scope,
    sessionId,
    shell,
  } = options

  return {
    scope,
    session_id: sessionId,
    provider,
    model,
    ...limits,
    ...(descriptor.context_window === undefined
      ? {}
      : { auto_compact_window_tokens: descriptor.context_window }),
    ...(codexOptions(descriptor) === undefined ? {} : { codex_options: codexOptions(descriptor) }),
    subscription: descriptor.subscription,
    endpoint:
      descriptor.provider === 'codex'
        ? codexEndpoint
        : descriptor.provider === 'antigravity'
          ? descriptor.subscription
            ? 'https://daily-cloudcode-pa.googleapis.com'
            : 'https://generativelanguage.googleapis.com'
          : `https://api.anthropic.com/v1/messages${descriptor.subscription ? '?beta=true' : ''}`,
    ...(descriptor.provider === 'antigravity' && descriptor.subscription
      ? { google: { auth: 'antigravity' as const } }
      : {}),
    ...(descriptor.provider === 'codex' && workersAiModel(descriptor.model)
      ? {
          gateway: 'workers_ai' as const,
          cloudflare_account_id: env.WORKERS_AI_ACCOUNT_ID,
        }
      : {}),
    ...(both
      ? {
          providers: {
            [other]: {
              endpoint:
                other === 'codex'
                  ? 'https://api.openai.com/v1'
                  : 'https://api.anthropic.com/v1/messages',
              ...(otherLimits?.max_tokens === undefined
                ? {}
                : { max_tokens: otherLimits.max_tokens }),
              ...(app.instructions ? { instructions: app.instructions } : {}),
            },
          },
        }
      : {}),
    remote: enabled,
    executor: descriptor.executor_id,
    ...(child
      ? app.remoteCoordinators
        ? { child_lineage: child.spec.lineage }
        : { subagents: false, child_lineage: child.spec.lineage }
      : (descriptor.subagents ?? app.subagents) === undefined
        ? {}
        : { subagents: descriptor.subagents ?? app.subagents }),
    ...(app.remoteSubagents && !child ? { remote_children: true } : {}),
    ...(app.durableSubagents && !app.remoteSubagents && !child
      ? { subagent_facts: 'resume' as const }
      : {}),
    ...(app.rootRegion ? { root_region: true } : {}),
    ...(app.hedge ? { hedge: app.hedge } : {}),
    ...(app.maxResidentSubagents === undefined
      ? {}
      : { max_resident_subagents: app.maxResidentSubagents }),
    ...(app.maxConcurrentSubagents === undefined
      ? {}
      : { max_concurrent_subagents: app.maxConcurrentSubagents }),
    ...(app.subagentBudgets ? { subagent_budgets: true } : {}),
    cell_interrupt_checks: app.cellInterruptChecks ?? cellInterruptChecks,
    cell_memory_bytes:
      app.cellMemoryBytes ??
      Math.floor(policy(env.RUNTIME_MEMORY_BUDGET_BYTES, 'RUNTIME_MEMORY_BUDGET_BYTES') / 2),
    ...(app.cellYieldMs === undefined ? {} : { cell_yield_ms: app.cellYieldMs }),
    ...(descriptor.claude_orchestration === undefined
      ? {}
      : { claude_orchestration: descriptor.claude_orchestration }),
    ...(descriptor.codex_orchestration === undefined
      ? {}
      : { codex_orchestration: descriptor.codex_orchestration }),
    ...(descriptor.codesign === false ? { codesign: false } : {}),
    ...(descriptor.deadline === undefined ? {} : { deadline: descriptor.deadline }),
    ...(descriptor.escalate === undefined ? {} : { escalate: descriptor.escalate }),
    ...(descriptor.tool_result_clearing === undefined
      ? {}
      : { tool_result_clearing: descriptor.tool_result_clearing }),
    ...(descriptor.tool_result_tokens === undefined
      ? {}
      : { tool_result_tokens: descriptor.tool_result_tokens }),
    ...(descriptor.finish_check_min_requests === undefined
      ? {}
      : { finish_check_min_requests: descriptor.finish_check_min_requests }),
    ...(descriptor.finish_retries === undefined
      ? {}
      : { finish_retries: descriptor.finish_retries }),
    ...(descriptor.late_finish_check_ms === undefined
      ? {}
      : { late_finish_check_ms: descriptor.late_finish_check_ms }),
    ...(descriptor.result_effort === undefined ? {} : { result_effort: descriptor.result_effort }),
    ...(descriptor.yield_floor_ms === undefined
      ? {}
      : { yield_floor_ms: descriptor.yield_floor_ms }),
    ...(descriptor.stall_nudge_ms === undefined
      ? {}
      : { stall_nudge_ms: descriptor.stall_nudge_ms }),
    ...(descriptor.yield_share === undefined ? {} : { yield_share: descriptor.yield_share }),
    ...(descriptor.refusal_fallback === undefined
      ? {}
      : { refusal_fallback: descriptor.refusal_fallback }),
    ...Object.fromEntries(
      finishLevers.filter((lever) => descriptor[lever] === true).map((lever) => [lever, true]),
    ),
    ...withHand(app.instructions, hands ? app.handInstructions : undefined),
    hands,
    attached_hands: attached,
    ...(descriptor.hand === undefined ? {} : { prompt_hand: descriptor.hand }),
    event_coalesce_ms: duration(env.EVENT_COALESCE_MS, 'EVENT_COALESCE_MS'),
    live_deltas: app.liveDeltas ?? true,
    ...(descriptor.web_search === undefined ? {} : { web_search: descriptor.web_search }),
    stream_tool_input: app.streamToolInput ?? true,
    ...(app.headless ? { headless: true } : {}),
    ...(app.logQuery ? { log_query: true } : {}),
    tools: child
      ? [
          ...(app.tools?.definitions ?? []),
          ...(app.remoteCoordinators
            ? child.spec.tools
                .filter((tool) => tool.name === 'submit_result')
                .map((tool) => ({ ...tool, name: parentSubmit }))
            : child.spec.tools),
        ]
      : app.tools?.definitions,
    ...(mcpServers.length ? { mcp_servers: mcpServers } : {}),
    ...(shell ? { workspace: shell.cwd } : {}),
    ...(shell && app.workspaceTools ? { workspace_tools: app.workspaceTools } : {}),
    ...((descriptor.provider === 'codex' || both) && app.workspace !== false
      ? {
          environment: {
            cwd: app.workspace?.cwd ?? '/workspace',
            date: date(),
          },
        }
      : {}),
  }
}

export declare namespace config {
  type Options<E extends App.Env> = {
    app: App.create.Options<E>
    attached: readonly { connection: string; hand: string }[]
    both: boolean
    child: Child | undefined
    codexEndpoint: string
    date(): string
    enabled: boolean
    env: E
    hands: boolean
    limits: App.create.Limits | undefined
    mcpServers: Contracts.McpServer[]
    model: string | undefined
    other: 'claude' | 'codex'
    otherLimits: App.create.Limits | undefined
    provider: Contracts.ModelProvider
    scope: string
    sessionId: string
    shell: Bash.Bash | undefined
  }
}

export function duration(value: string, name: string): number {
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 0)
    throw new Error(`${name} must be a nonnegative integer`)
  return number
}

export function modelBody(request: {
  body: Uint8Array | ReadableStream<Uint8Array>
  length: number
}): Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array> {
  return request.body instanceof Uint8Array
    ? (request.body as Uint8Array<ArrayBuffer>)
    : request.body.pipeThrough(new FixedLengthStream(request.length))
}

export function policy(value: string, name: string): number {
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number <= 0)
    throw new Error(`${name} must be a positive integer`)
  return number
}

export function raced<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort)
        reject(error)
      },
    )
  })
}

export function runtime<E extends App.Env>(
  descriptor: App.SessionDescriptor,
  options: runtime.Options<E>,
): Contracts.RuntimeOptions {
  const { app, authority, child, codexEndpoint, env, host, mcp, outbound, shell } = options
  const owner = {}

  return {
    ...(shell ? { workspace: shell.workspace() } : {}),
    ...(descriptor.project_instructions && !child
      ? { instructions: descriptor.project_instructions }
      : {}),
    ...(mcp.store ? { mcp: { store: mcp.store } } : {}),
    fetch: (input, init, subagent) =>
      subagent ? options.fetch.guarded(subagent)(input, init) : options.fetch.cell(input, init),
    ...(app.remoteSubagents && !child
      ? {
          children: {
            open: async (spec: Contracts.ChildOpen) => {
              host.children.open(spec)
            },
            pending: async (id: string) => {
              const response = await host.children.post(id, 'child_pending', {})
              if (!response.ok) throw new Error(await response.text())
              return (
                (await response.json()) as {
                  pending: {
                    request_id: string
                    prompt: string
                    instruction_revision: number | null
                  } | null
                }
              ).pending
            },
            run: (id: string, requestId: string, prompt: string, revision: number | null) =>
              host.children.run(id, requestId, prompt, revision),
            steer: async (
              id: string,
              requestId: string,
              steerId: string | null,
              prompt: string,
              revision: number | null,
            ) => {
              const response = await host.children.post(id, 'child_steer', {
                request_id: requestId,
                id: steerId,
                prompt,
                instruction_revision: revision,
              })
              return (
                response.ok && ((await response.json()) as { steered?: boolean }).steered === true
              )
            },
            cancel: async (id: string, requestId: string | null) => {
              if (requestId === null)
                throw new Error('a remote child cancels only an identified turn')
              const response = await host.children.post(id, 'child_cancel', {
                request_id: requestId,
              })
              if (!response.ok) throw new Error(await response.text())
            },
            close: async (id: string) => {
              host.children.close(id)
            },
            wait: (id: string, requestId: string) => host.children.wait(id, requestId),
          },
        }
      : {}),
    ...(child
      ? {
          childTool: async (name: string, input: unknown, context: unknown) => {
            if (
              name === parentSubmit &&
              (context as { session_id?: string } | null)?.session_id !== child.spec.session_id
            )
              throw new Error('only the coordinator session reports to its parent')
            const response = await host.parent.post('child_tool', {
              session_id: child.spec.session_id,
              name: name === parentSubmit ? 'submit_result' : name,
              input,
              context,
            })
            const body = (await response.json()) as { output?: unknown; error?: string }
            if (!response.ok) throw new Error(body.error ?? String(response.status))
            return body.output
          },
          childSubagent: async () => {
            const record = host.parent.take()
            if (record) return record
            const response = await host.parent.post('child_subagent', {
              session_id: child.spec.session_id,
            })
            if (!response.ok) throw new Error(await response.text())
            return ((await response.json()) as { subagent: Contracts.Subagent | null }).subagent
          },
        }
      : {}),
    tools: app.tools && {
      call: async (name, input, signal, context) => {
        if (host.blocked()) throw new Error('request authority stopped')
        await host.durable()
        host.count('host_tool_calls')
        host.chaos(name)
        return app.tools!.call(
          {
            authority: {
              account_id: authority.account_id,
              session_id: authority.session_id,
              session_name: authority.session_name,
            },
            name,
            input,
            context,
            grant: host.grant(),
          },
          env,
          signal,
        )
      },
    },
    remote: {
      failed: () => outbound.failed(),
      execute: async (request: any, id: number) => {
        if (request.op === 'remote_recover') return host.hand.recover(request)
        if (request.op === 'remote_record') {
          if (request.connection != null) host.hand.record(request.connection, request)
          return null
        }
        const executor =
          request.connection != null
            ? host.hand.executor(request.connection)
            : await outbound.connecting
        if (!executor)
          throw new Contracts.RemoteRefusalError(
            request.connection != null
              ? 'hand is not connected'
              : 'remote executor is not configured',
          )
        if (request.connection != null && request.op === 'remote_catalog') executor.claim(owner)
        else if (request.connection != null && !executor.owns(owner)) {
          if (request.op === 'remote_send')
            throw new Contracts.RemoteRefusalError('hand connection moved to a newer runtime')
          return request.op === 'remote_poll'
            ? { closed: 'connection moved to a newer runtime' }
            : null
        }
        if (request.op === 'remote_send' && request.durable !== false) {
          try {
            await host.durable()
          } catch (error) {
            throw new Contracts.RemoteRefusalError(
              error instanceof Error ? error.message : String(error),
            )
          }
        }
        if (request.op === 'remote_send' && request.dispatches && host.blocked()) {
          setTimeout(() => void executor.dispose(), 0)
          throw new Contracts.RemoteRefusalError('request authority stopped')
        }
        if (
          request.op === 'remote_send' &&
          request.connection != null &&
          !(await host.hand.allowed(request.connection))
        ) {
          setTimeout(() => void executor.dispose(), 0)
          throw new Contracts.RemoteRefusalError("the hand's access token expired or was revoked")
        }
        if (request.op === 'remote_send' && request.dispatches && request.connection != null)
          host.hand.record(request.connection, request)
        host.hand.active(1)
        try {
          return await executor.execute(
            request.op === 'remote_send' && request.connection != null
              ? attributed(request)
              : request,
            id,
          )
        } finally {
          host.hand.active(-1)
        }
      },
      cancel: (id) => {
        outbound.cancel(id)
        host.hand.cancel(id)
      },
      dispose: async () => {
        await outbound.connecting?.then(
          (value) => value.dispose(),
          () => {},
        )
      },
    },
    dispatch: async (request, signal, timing) => {
      if (host.blocked()) throw new Error('request authority stopped')
      host.dispatched()
      host.count('model_dispatches')
      if (request.provider == null && mcp.servers.length) {
        if (!(request.body instanceof Uint8Array))
          throw new Error('an MCP request body must arrive whole')
        const listing = (request.subagent ? mcp.fetch(request.subagent) : mcp.session)(
          request.endpoint,
          {
            method: request.method,
            headers: request.headers,
            body:
              request.method === 'GET' || request.method === 'HEAD'
                ? undefined
                : (request.body as Uint8Array<ArrayBuffer>),
            signal,
          },
        )
        host.dispatching()
        return listing
      }
      const dispatch: App.ModelDispatch = {
        endpoint: request.endpoint,
        headers: request.headers,
        authority,
        length: request.length,
        origin: request.origin,
        provider: request.provider ?? descriptor.provider ?? 'claude',
        subagent: request.subagent,
        subscription: descriptor.subscription,
        ...(descriptor.payer ? { payer: descriptor.payer } : {}),
      }
      host.modelStarted()
      const headable =
        (request.subagent ?? null) === null &&
        !request.headers.some(([name]) => name.toLowerCase() === 'x-nanocode-hedge')
      const body =
        headable &&
        env.MODEL_HANDOFF !== undefined &&
        dispatch.provider === 'claude' &&
        !(request.body instanceof Uint8Array) &&
        request.length <= options.valueLimit
          ? await collected(request.body, request.length)
          : modelBody(request)
      const responding =
        body instanceof Uint8Array && headable
          ? host.headed(dispatch, body, signal)
          : host.egress().fetch(
              new Request('https://egress.internal/model', {
                method: 'POST',
                signal,
                headers: {
                  'content-type': 'application/octet-stream',
                  'x-nanocode-model': headerJson(dispatch),
                },
                body,
              }),
            )
      host.dispatching()
      const response = await responding
      const diagnostic = response.headers.get('x-nanocode-model-diagnostic')
      if (diagnostic) {
        host.diagnostic(diagnostic, timing)
        const headers = new Headers(response.headers)
        headers.delete('x-nanocode-model-diagnostic')
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        })
      }
      return response
    },
    finishing: (id) => host.finishing(id),
    ...(host.sleep === undefined ? {} : { sleep: host.sleep }),
    socket: {
      open: async (request, signal, timing) => {
        if (host.blocked()) throw new Error('request authority stopped')
        host.dispatched()
        const spare = host.spares.take(request) ?? (await host.spares.adopt(request, signal))
        if (spare) {
          host.dispatching()
          return {
            status: spare.status,
            headers: spare.headers,
            socket: spare.socket,
            ...(spare.idle_ms === undefined ? {} : { idle_ms: spare.idle_ms }),
            text: async () => '',
          }
        }
        const handshake = host.egress().fetch(
          new Request('https://egress.internal/socket', {
            headers: {
              upgrade: 'websocket',
              'x-nanocode-socket': headerJson({
                authority,
                provider: request.provider,
                endpoint: codexEndpoint + '/responses',
                headers: request.headers,
                origin: request.origin,
                subagent: request.subagent,
                subscription: descriptor.subscription,
                ...(descriptor.payer ? { payer: descriptor.payer } : {}),
              } satisfies App.SocketDispatch),
            },
          }),
        )
        host.dispatching()
        let response: Response
        try {
          response = await raced(handshake, signal)
        } catch (error) {
          if (signal.aborted) host.spares.park(request, handshake)
          throw error
        }
        host.diagnostic(response.headers.get('x-nanocode-model-diagnostic'), timing)
        const socket = response.status === 101 ? (response.webSocket ?? undefined) : undefined
        socket?.accept()
        return {
          status: response.status,
          headers: response.headers,
          socket,
          idle_ms: Number(response.headers.get('x-nanocode-stream-idle-ms')),
          text: () => response.text(),
        }
      },
      admit: async () => {
        host.dispatching()
        if (host.blocked()) throw new Error('request authority stopped')
      },
      release: (spare) => host.spares.keep(spare),
    },
  }
}

export declare namespace runtime {
  type Options<E extends App.Env> = {
    app: App.create.Options<E>
    authority: App.SessionAuthority
    child: Child | undefined
    codexEndpoint: string
    env: E
    fetch: { cell: typeof fetch; guarded(subagent: Contracts.Subagent): typeof fetch }
    host: Host
    mcp: {
      fetch(subagent?: Contracts.Subagent): Fetch
      servers: Contracts.McpServer[]
      session: Fetch
      store: Contracts.McpStore | undefined
    }
    outbound: {
      cancel(id: number): void
      connecting: Promise<HandExecutor> | undefined
      failed(): boolean
    }
    shell: Bash.Bash | undefined
    valueLimit: number
  }
}

export const workersAiModel = (model: string | undefined): boolean =>
  model === 'glm-5.3' || (model?.startsWith('@cf/') ?? false)

function attributed(request: Contracts.RemoteRequest): Contracts.RemoteRequest {
  if (!request.frames || !request.origins?.some((entry) => entry.subagent)) return request

  const frames = [...request.frames]
  for (const entry of request.origins) {
    const frame = frames[entry.index]
    if (!entry.subagent || frame === undefined || !frame.endsWith('}')) continue
    frames[entry.index] = `${frame.slice(0, -1)},"subagent":${JSON.stringify(entry.subagent)}}`
  }
  return { ...request, frames }
}

async function collected(
  stream: ReadableStream<Uint8Array>,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const body = new Uint8Array(length)
  let at = 0
  for await (const chunk of stream) {
    if (at + chunk.byteLength > length) throw new Error('a model request body outgrew its length')
    body.set(chunk, at)
    at += chunk.byteLength
  }
  if (at !== length) throw new Error('a model request body ended before its length')
  return body
}

function withHand(
  instructions: string | undefined,
  hand: string | undefined,
): { instructions?: string } {
  const text = [instructions, hand].filter(Boolean).join('\n\n')
  return text ? { instructions: text } : {}
}
