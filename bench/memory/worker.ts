import { env as bound } from 'cloudflare:workers'
import { App, Forward } from 'nanocode-ts-bench-app'

type Env = App.Env & { ACCESS_TOKEN: string; MODEL_URL: string }

type Tracked = { bytes: number; memory: WeakRef<WebAssembly.Memory> }

const account = 'memory'
const options = bound as Env
const tracked: Tracked[] = []
const instantiate = WebAssembly.instantiate.bind(WebAssembly)

WebAssembly.instantiate = (async (...args: Parameters<typeof WebAssembly.instantiate>) => {
  const made = await instantiate(...args)
  const instance = made instanceof WebAssembly.Instance ? made : made.instance
  const memory = instance.exports['memory']
  if (memory instanceof WebAssembly.Memory)
    tracked.push({ bytes: memory.buffer.byteLength, memory: new WeakRef(memory) })
  return made
}) as typeof WebAssembly.instantiate

Object.assign(globalThis, {
  nanocodeMemory: () => {
    const live: number[] = []
    let retired = 0
    for (const entry of tracked) {
      const memory = entry.memory.deref()
      if (memory) {
        entry.bytes = memory.buffer.byteLength
        live.push(entry.bytes)
      } else retired++
    }
    return JSON.stringify({ live, retired })
  },
})

export const nanocode = App.create<Env>({
  authenticate: (request, env) =>
    request.headers.get('authorization') === 'Bearer ' + env.ACCESS_TOKEN ? account : null,
  egress: (env) =>
    Forward.create({
      fetch: (request) => {
        const source = new URL(request.url)
        return fetch(
          new Request(env.MODEL_URL + source.pathname + source.search, {
            body: request.body,
            headers: request.headers,
            method: request.method,
            signal: request.signal,
          }),
        )
      },
    }),
  hands: 'attached',
  subagents: false,
  tools: {
    call: async (call) => {
      const input = call.input as { data?: unknown } | null
      return { bytes: typeof input?.data === 'string' ? input.data.length : 0 }
    },
    definitions: [
      {
        description: 'Stores the data it is given and returns its length.',
        name: 'sink',
        parameters: {
          properties: { data: { type: 'string' } },
          required: ['data'],
          type: 'object',
        },
      },
    ],
  },
  workspace: false,
})

export const AgentSession = nanocode.AgentSession

export default {
  fetch: (request, env) => {
    if (new URL(request.url).pathname === '/health') return Response.json({ ok: options.MODEL_URL })
    return nanocode.fetch(request, env)
  },
} satisfies ExportedHandler<Env>
