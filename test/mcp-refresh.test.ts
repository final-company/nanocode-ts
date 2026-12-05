import * as Assert from 'node:assert/strict'
import { test } from 'node:test'

type Store = {
  get(key: string): Promise<string | null>
  put(key: string, value: string): Promise<void>
}

const server = { name: 'probe', url: 'https://mcp.example/mcp' }
const encoder = new TextEncoder()

function call(method: string, id = 1) {
  const body = encoder.encode(JSON.stringify({ jsonrpc: '2.0', id, method, params: {} }))
  return {
    body,
    endpoint: server.url,
    headers: [] as [string, string][],
    length: body.byteLength,
    method: 'POST',
    provider: null,
  }
}

async function reopen(isolate: number, store: Store, sent: string[]) {
  const Mcp = (await import('../src/Mcp.ts?isolate=' + isolate)) as typeof import('../src/Mcp.ts')
  const background: Promise<unknown>[] = []
  const send = async (request: ReturnType<typeof call>) => {
    const method = (JSON.parse(new TextDecoder().decode(request.body)) as { method: string }).method
    sent.push(method)
    if (method === 'initialize') return new Response('bad request', { status: 400 })
    return Response.json({ id: 1, jsonrpc: '2.0', result: { tools: [] } })
  }
  const deferred = Mcp.defer(send, [server], {
    store,
    waitUntil: (promise) => background.push(promise),
  })
  const answered = await deferred(call('initialize'), new AbortController().signal)
  Assert.equal(answered.status, 200)
  Assert.ok(answered.headers.get('x-nanocode-mcp-source')?.startsWith('store'))
  await Promise.all(background)
  return background.length
}

test('A failed MCP listing refresh backs off across isolates and runs under waitUntil', async () => {
  const values = new Map<string, string>()
  const store: Store = {
    get: async (key) => values.get(key) ?? null,
    put: async (key, value) => {
      values.set(key, value)
    },
  }
  const Mcp = (await import('../src/Mcp.ts?isolate=seed')) as typeof import('../src/Mcp.ts')
  const seeded: Promise<unknown>[] = []
  const seed = Mcp.defer(
    async (request) => {
      const method = (
        JSON.parse(new TextDecoder().decode(request.body as Uint8Array)) as {
          method: string
        }
      ).method
      if (method === 'initialize')
        return Response.json({ id: 1, jsonrpc: '2.0', result: { protocolVersion: '2025-06-18' } })
      return Response.json({ id: 1, jsonrpc: '2.0', result: { tools: [{ name: 'echo' }] } })
    },
    [server],
    { store, waitUntil: (promise) => seeded.push(promise) },
  )
  await seed(call('initialize'), new AbortController().signal)
  await seed(call('tools/list', 2), new AbortController().signal)
  for (let tries = 0; tries < 50 && values.size === 0; tries++)
    await new Promise((resolve) => setTimeout(resolve, 10))
  Assert.equal(values.size, 1)
  const [name, raw] = [...values][0]!
  const stored = JSON.parse(raw) as { at: number }
  values.set(name, JSON.stringify({ ...stored, at: stored.at - 2 * 600_000 }))

  const sent: string[] = []
  const refreshes: number[] = []
  for (let isolate = 1; isolate <= 5; isolate++) refreshes.push(await reopen(isolate, store, sent))

  Assert.deepEqual(refreshes, [1, 0, 0, 0, 0])
  Assert.deepEqual(sent, ['initialize'])
  const backedOff = JSON.parse(values.get(name)!) as { at: number; tools: unknown[] }
  Assert.ok(Date.now() - backedOff.at < 60_000)
  Assert.deepEqual(backedOff.tools, [{ name: 'echo' }])
})
