import type { Contracts } from 'nanocode-ts'
import { WorkerRunner } from 'nanocode-ts/cloudflare'
import wasm from 'nanocode-ts/nanocode_wasm.wasm'

type Env = WorkerRunner.Env & {
  MOCK_CLAUDE: Fetcher
}

const hostTools: readonly Contracts.HostTool[] = [
  {
    name: 'ledger_scan',
    description: 'Scan a ledger entry by argument',
    parameters: {
      type: 'object',
      properties: {
        ledger_scan_arg: { type: 'string' },
      },
      required: ['ledger_scan_arg'],
    },
  },
]

function createRunner(options: { logQuery: boolean; maxWarmSessions: number }) {
  return WorkerRunner.create<Env>({
    wasm,
    logQuery: options.logQuery,
    maxWarmSessions: options.maxWarmSessions,
    authenticate: () => 'test-account',
    egress: (env) => ({
      fetch: async (request) => {
        const body = await request.arrayBuffer()
        const headers = new Headers(request.headers)
        return env.MOCK_CLAUDE.fetch(
          new Request('http://mock-claude/model', {
            method: 'POST',
            headers,
            body,
          }),
        )
      },
    }),
    tools: {
      definitions: [...hostTools],
      call: async (call) => {
        if (call.name !== 'ledger_scan') {
          throw new Error('unexpected host tool: ' + call.name)
        }
        const record =
          typeof call.input === 'object' && call.input !== null
            ? (call.input as Record<string, unknown>)
            : {}
        const arg = typeof record.ledger_scan_arg === 'string' ? record.ledger_scan_arg : ''
        return { scanned: arg, ok: true }
      },
    },
  })
}

const warm = createRunner({ logQuery: true, maxWarmSessions: 1 })
const cold = createRunner({ logQuery: true, maxWarmSessions: 0 })
const disabled = createRunner({ logQuery: false, maxWarmSessions: 0 })

export const { GateStore } = warm

function stripPrefix(request: Request, prefix: string): Request {
  const url = new URL(request.url)
  url.pathname = url.pathname.slice(prefix.length) || '/'
  return new Request(url.toString(), request)
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const pathname = new URL(request.url).pathname
    if (pathname.startsWith('/warm/')) return warm.fetch(stripPrefix(request, '/warm'), env)
    if (pathname.startsWith('/cold/')) return cold.fetch(stripPrefix(request, '/cold'), env)
    if (pathname.startsWith('/disabled/'))
      return disabled.fetch(stripPrefix(request, '/disabled'), env)
    return warm.fetch(request, env)
  },
}
