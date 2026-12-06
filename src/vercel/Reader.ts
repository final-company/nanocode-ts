import type { DriveContext, SessionState } from 'durable-harness'
import * as AgentRuntime from '../AgentRuntime.ts'
import type * as Contracts from '../Contracts.ts'
import * as Gateway from './Gateway.ts'
import * as Harness from './Harness.ts'
import * as Journal from './Journal.ts'
import * as Wasm from './Wasm.ts'

export type Reader = {
  close(): Promise<void>
  page(
    after: number,
    limit: number,
    options?: string | Contracts.LogPageOptions,
  ): Promise<Contracts.LogPage>
  turn(request_id: string): Promise<Contracts.TurnView | null>
}

export async function open(state: SessionState, options: open.Options = {}): Promise<Reader> {
  const session = Harness.recordedSession(state)
  if (!session?.gates)
    throw new Error('the session is not on the gate log yet, so its next drive migrates it')

  if (options.world) await Journal.load(options.world, state)
  const journal = Journal.read(state, options.replicas)
  const runtime = await AgentRuntime.instantiate(
    await (options.module ?? Wasm.load)(),
    {
      sole_writer: true,
      transaction: (_kind, _operation, statements, access) => journal.sql.run(statements, access),
    },
    {
      log_retained_turns: session.gates.retained_turns,
      published: () => undefined,
    },
  )

  try {
    await runtime.open(
      {
        scope: Harness.scope,
        session_id: session.session_id,
        provider: session.provider,
        model: session.model,
        thinking: session.thinking,
        max_tokens: session.max_tokens,
        service_tier: session.service_tier,
        ...(session.code_mode === false ? { code_mode: false } : {}),
        ...(session.log_query ? { log_query: true } : {}),
        subscription: false,
        endpoint: Gateway.endpoint(session.provider, session.model),
        tools: (session.tools ?? []).map((name) => ({
          description: '',
          name,
          parameters: { properties: {}, type: 'object' },
        })),
        ...(session.web_search === false ? { web_search: false } : {}),
        ...(session.workspace ? { workspace: session.workspace } : {}),
        ...(session.workspace && session.workspace_tools
          ? { workspace_tools: session.workspace_tools }
          : {}),
      },
      {
        dispatch: () => Promise.reject(new Error('a session reader sends no model requests')),
        tools: {
          call: () => Promise.reject(new Error('a session reader runs no host tools')),
        },
      },
    )
  } catch (error) {
    await runtime.dispose().catch(() => undefined)
    journal.close()
    throw error
  }

  return {
    async close() {
      await runtime.dispose()
      journal.close()
    },
    page: (after, limit, pageOptions) => runtime.page(Harness.scope, after, limit, pageOptions),
    async turn(request_id) {
      const view = await runtime.turn(Harness.scope, request_id)
      if (!view || view.report.status !== 'completed' || view.report.ok !== undefined) return view

      let message: string | undefined
      for (let after = 0; ; ) {
        const chunk = await runtime.page(Harness.scope, after, 1000, request_id)
        for (const entry of chunk.events) {
          const inner = (
            entry.event as { event?: { payload?: { text?: unknown }; type?: unknown } }
          ).event
          if (inner?.type === 'assistant.message' && typeof inner.payload?.text === 'string')
            message = inner.payload.text
        }
        if (!chunk.has_more || chunk.next_cursor <= after) break
        after = chunk.next_cursor
      }
      if (message === undefined) return view
      return { ...view, report: { ...view.report, ok: { message } } }
    },
  }
}

export declare namespace open {
  type Options = {
    module?: (() => Promise<WebAssembly.Module>) | undefined
    replicas?: Journal.Replicas | undefined
    world?: DriveContext['world'] | undefined
  }
}
