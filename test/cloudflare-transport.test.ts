import * as assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import * as Transport from '../src/cloudflare/Transport.ts'

const real = globalThis.fetch

afterEach(() => {
  globalThis.fetch = real
})

type Route = (url: URL, init: RequestInit) => Response

function serve(route: Route) {
  const posts: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    if (init.method === 'POST') posts.push(String(init.body))
    return route(url, init)
  }) as typeof fetch
  return posts
}

function stream(text = '') {
  return new Response(text, { headers: { 'content-type': 'text/event-stream' } })
}

function unknown() {
  return Response.json({ error: 'request not found' }, { status: 404 })
}

function transport(reconnect: { attempts: number; deadlineMs: number }) {
  return Transport.create({
    model: () => ({ model: 'model', provider: 'claude' }),
    reconnect,
    reconnectMs: 1,
    url: 'http://nanocode.test/',
  })
}

async function send(client: Transport.create.ReturnType) {
  const notes: string[] = []
  const error = await client
    .send({ note: (_, text) => notes.push(text), prompt: 'hello', push: () => undefined })
    .then(
      () => undefined,
      (failure: unknown) => failure,
    )
  return { error, notes }
}

test('a turn the server never finds reposts at most the attempt bound, then throws ReconnectExhaustedError', async () => {
  const posts = serve((url, init) => {
    if (init.method === 'POST') return stream()
    if (url.pathname.includes('/turns/')) return unknown()
    return stream()
  })

  const { error } = await send(transport({ attempts: 4, deadlineMs: 10_000 }))

  assert.ok(error instanceof Transport.ReconnectExhaustedError)
  assert.equal(error.name, 'Transport.ReconnectExhaustedError')
  assert.equal(error.reason, 'attempts')
  assert.equal(error.attempts, 4)
  assert.equal(error.reposts, 4)
  assert.equal(error.turnId, (JSON.parse(posts[0]!) as { request_id: string }).request_id)
  assert.ok(error.waitedMs < 10_000)
  assert.equal(posts.length, 1 + 4)
  assert.ok(posts.every((body) => body === posts[0]))
})

test('a turn the server never finds stops at the reconnect deadline', async () => {
  const posts = serve((url, init) => {
    if (init.method === 'POST') return stream()
    if (url.pathname.includes('/turns/')) return unknown()
    return stream()
  })
  const started = performance.now()

  const { error } = await send(transport({ attempts: 1_000_000, deadlineMs: 200 }))

  assert.ok(error instanceof Transport.ReconnectExhaustedError)
  assert.equal(error.reason, 'deadline')
  assert.ok(error.waitedMs >= 200)
  assert.ok(performance.now() - started < 2_000)
  assert.equal(posts.length, 1 + error.reposts)
})

test('a turn the server finds again stops reposting and follows its events', async () => {
  let probes = 0
  let id = ''
  const posts = serve((url, init) => {
    if (init.method === 'POST') {
      id = (JSON.parse(String(init.body)) as { request_id: string }).request_id
      return stream()
    }
    if (url.pathname.includes('/turns/')) {
      probes += 1
      return probes <= 2 ? unknown() : Response.json({ request_id: id })
    }
    const logged = { event: { type: 'result' }, request_id: id }
    return stream(`id: 1\ndata: ${JSON.stringify(logged)}\n\n`)
  })

  const { error } = await send(transport({ attempts: 8, deadlineMs: 10_000 }))

  assert.equal(error, undefined)
  assert.equal(probes, 3)
  assert.equal(posts.length, 1 + 2)
})

test('a 5xx or a route 404 never reposts the turn', async () => {
  for (const answer of [
    () => new Response('unavailable', { status: 503 }),
    () => Response.json({ error: 'route not found' }, { status: 404 }),
  ]) {
    const posts = serve((url, init) => {
      if (init.method === 'POST') return stream()
      if (url.pathname.includes('/turns/')) return answer()
      return new Response('unavailable', { status: 500 })
    })

    const { error } = await send(transport({ attempts: 3, deadlineMs: 10_000 }))

    assert.ok(error instanceof Transport.ReconnectExhaustedError)
    assert.equal(error.reason, 'attempts')
    assert.equal(error.reposts, 0)
    assert.equal(posts.length, 1)
  }
})
