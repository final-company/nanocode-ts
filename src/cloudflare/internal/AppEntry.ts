import { WorkerEntrypoint } from 'cloudflare:workers'
import * as App from '../App.ts'
import type * as Objects from '../Objects.ts'
import * as AppRunner from './AppRunner.ts'

export * from '../App.ts'

// The Worker side of App: the session object class and routes from App.compose around the Worker
// runner, plus SessionRunner, the entrypoint a script holding only the objects (Objects.create)
// calls over a service binding to resume, run, cancel and warm turns.
export function create<E extends App.Env>(options: create.Options<E>): create.ReturnType<E> {
  let runner!: AppRunner.create.ReturnType<E>
  const composed = App.compose(
    options,
    (inner) => (runner = AppRunner.create<E>({ ...inner, app: options })),
  )

  class SessionRunner extends WorkerEntrypoint<E> implements Objects.Runner {
    cancel(call: Objects.Call, requestId: string): Promise<Response> {
      return runner.handleCancel(requestId, this.env, params(this.env, call))
    }

    // Evicts here, as the object's own recovery does when the runner shares its script.
    async resume(call: Objects.Call): Promise<'busy' | 'done'> {
      let state: 'busy' | 'done' = 'done'
      try {
        state = await runner.resumeSession(this.env, params(this.env, call))
      } finally {
        if (state !== 'busy') await runner.evict(call.account, call.name)
      }
      return state
    }

    turn(call: Objects.Call, request: Request): Promise<Response> {
      return runner.handleTurn(request, this.env, undefined, params(this.env, call))
    }

    warm(call: Objects.Call, request: Request): Promise<Response> {
      return runner.handleWarm(request, this.env, params(this.env, call))
    }
  }

  return { ...composed, SessionRunner }
}

function params(env: App.Env, call: Objects.Call): AppRunner.SessionParams {
  const stub = env.SESSIONS.get(env.SESSIONS.idFromString(call.object), {
    locationHint: env.SESSION_LOCATION_HINT,
  }) as unknown as AppRunner.AgentSessionStub
  return {
    account: call.account,
    descriptor: call.descriptor,
    name: call.name,
    scope: call.scope,
    stub,
  }
}

export declare namespace create {
  type Limits = App.create.Limits
  type Options<E extends App.Env> = App.create.Options<E>
  type ReturnType<E extends App.Env> = App.create.ReturnType<E> & {
    SessionRunner: new (ctx: ExecutionContext, env: E) => WorkerEntrypoint<E> & Objects.Runner
  }
  type Session = App.create.Session
}
