import * as App from './App.ts'
import type * as AppRunner from './internal/AppRunner.ts'

export { PublicLimit } from './Limit.ts'
export { McpListings } from './Listings.ts'
export { PlanVault, RelayContainer } from './Plans.ts'
export { SessionPool, warm } from './Pool.ts'
export { HandRelay } from './Relay.ts'

// A script that holds only the Durable Objects and none of the runner's wasm. Its AgentSession
// sends what it would run itself (alarm recovery, and turn, cancel and warm messages from watch
// sockets) to the Worker's App.create SessionRunner over a service binding.

export type Call = {
  account: string
  descriptor: App.SessionDescriptor
  name: string
  // The session object's id, which the Worker passes to idFromString to reach it again.
  object: string
  scope: string
}

export type Runner = {
  cancel(call: Call, requestId: string): Promise<Response>
  resume(call: Call): Promise<'busy' | 'done'>
  turn(call: Call, request: Request): Promise<Response>
  warm(call: Call, request: Request): Promise<Response>
}

export type Options<E extends App.Env> = Pick<
  App.create.Options<E>,
  'active' | 'activeCacheMs' | 'chaos' | 'gateSnapshots' | 'hands' | 'valueLimit'
> & {
  runner(env: E): Runner
}

export function create<E extends App.Env>(
  options: Options<E>,
): Pick<App.create.ReturnType<E>, 'AgentSession'> {
  const { AgentSession } = App.compose(
    options as unknown as App.create.Options<E>,
    () => remote(options.runner),
    { remoteRunner: true },
  )
  return { AgentSession }
}

function remote<E extends App.Env>(runner: (env: E) => Runner): AppRunner.create.ReturnType<E> {
  const refuse = async (): Promise<never> => {
    throw new Error('this script holds only the session objects; the Worker serves this route')
  }
  return {
    // SessionRunner.resume evicts on the Worker, where resumeSession warmed the session.
    evict: async () => {},
    handleCancel: (requestId, env, params) => runner(env).cancel(call(params), requestId),
    handleEvents: refuse,
    handleFiles: refuse,
    handleReadTurn: refuse,
    handleSideQuestion: refuse,
    handleSubagents: refuse,
    handleTurn: (request, env, _ctx, params) => runner(env).turn(call(params), request),
    handleWarm: (request, env, params) => runner(env).warm(call(params), request),
    migrateToGateStore: refuse,
    plans: undefined,
    resumeSession: (env, params) => runner(env).resume(call(params)),
    snapshotWarm: async (_account, _name, env) => env.GATE_SNAPSHOT_GATES !== undefined,
    warmCount: () => 0,
  }
}

function call(params: AppRunner.SessionParams): Call {
  // The session object passes itself as the stub.
  const object = (params.stub as unknown as { ctx: DurableObjectState }).ctx.id.toString()
  return {
    account: params.account,
    descriptor: params.descriptor,
    name: params.name,
    object,
    scope: params.scope,
  }
}
