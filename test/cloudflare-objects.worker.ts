import * as Objects from '../src/cloudflare/Objects.ts'

type Env = { RUNNER: Objects.Runner }

export const { AgentSession } = Objects.create<Env>({
  hands: 'attached',
  runner: (env) => env.RUNNER,
})

export default {
  fetch: () => new Response('this script holds only the session objects', { status: 404 }),
}
