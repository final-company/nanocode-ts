import * as CoreEgress from '../Egress.ts'
import type * as Plans from '../Plans.ts'
import * as Pool from '../Pool.ts'
import * as CfEgress from './Egress.ts'

export function binding<E>(env: E, options: binding.Options<E>): binding.ReturnType {
  const resolvePlan = options.plans
  const relayed = options.relay?.(env)
  const codexFetch: typeof fetch | undefined = relayed
    ? (input, init) => relayed.fetch(new Request(input, init))
    : undefined

  return {
    async fetch(request: Request): Promise<Response> {
      return Pool.route(request, {
        acquire: options.acquire,
        now: options.now,
        policy: options.policy,
        sendCredit: (creditRequest) => options.fallback.fetch(creditRequest),
        sendPlan: async (input) => {
          const account = resolvePlan(env, input.subject)
          return CoreEgress.send(
            account,
            {
              body: input.body,
              endpoint: input.endpoint,
              headers: input.headers.map((entry): [string, string] => [entry[0], entry[1]]),
              method: 'POST',
              provider: input.provider,
            },
            {
              signal: input.signal,
              ...(input.provider === 'codex' && codexFetch ? { fetch: codexFetch } : {}),
            },
          )
        },
        settle: options.settle,
      })
    },
  }
}

export declare namespace binding {
  type Binding = {
    fetch(request: Request): Promise<Response>
  }
  type Options<E> = {
    readonly acquire: Pool.route.Options['acquire']
    readonly fallback: Binding
    readonly now?: (() => number) | undefined
    readonly plans: (env: E, subject: string) => Plans.Account
    readonly policy: Pool.Policy
    readonly relay?: ((env: E) => CfEgress.Relay | undefined) | undefined
    readonly settle: Pool.route.Options['settle']
  }
  type ReturnType = Binding
}
