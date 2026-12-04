import type { DriveContext, SessionState } from 'durable-harness'
import * as AgentRuntime from '../AgentRuntime.ts'
import type * as Contracts from '../Contracts.ts'
import * as Gateway from './Gateway.ts'
import * as Harness from './Harness.ts'
import * as Journal from './Journal.ts'
import * as Wasm from './Wasm.ts'

export type Reader = {
  close(): Promise<void>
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
      gate_log: true,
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
        code_mode: false,
        subscription: false,
        endpoint: Gateway.endpoint(session.provider),
        tools: [],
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
    turn: (request_id) => runtime.turn(Harness.scope, request_id),
  }
}

export declare namespace open {
  type Options = {
    module?: (() => Promise<WebAssembly.Module>) | undefined
    replicas?: Journal.Replicas | undefined
    world?: DriveContext['world'] | undefined
  }
}
