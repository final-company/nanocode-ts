import * as assert from 'node:assert/strict'
import * as App from '../../src/cloudflare/internal/AppEntry.ts'
import * as Forward from '../../src/cloudflare/Forward.ts'
import * as CoreEgress from '../../src/plans/Egress.ts'
import type * as Plans from '../../src/plans/Plans.ts'
import * as CfEgress from '../../src/plans/cloudflare/Egress.ts'
import { SimDurableObjectState, createExecutionContext, runtimeRegistry } from './sim.ts'
import { actorContext, runInWorkerActor, wrapDoActor } from './sim.ts'
import type { SeamResult } from './seam1-lease.ts'

function trackedStreamResponse(
  chunks: readonly string[],
  status: number,
  headers: Record<string, string>,
  onCancel: () => void,
): Response {
  let idx = 0
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(encoder.encode(chunks[idx++]!))
      } else {
        controller.close()
      }
    },
    cancel() {
      onCancel()
    },
  })
  return new Response(stream, { status, headers })
}

export async function runSeam3(seed: number): Promise<SeamResult> {
  let ops = 0

  const streamedPayload = JSON.stringify({ model: 'claude-opus-5-5', seed })
  let seenBody = ''
  let seenSignalAborted = false
  const forward = Forward.create({
    async fetch(request) {
      seenSignalAborted = request.signal.aborted
      seenBody = await request.text()
      return Response.json({ forwarded: true, bytes: seenBody.length })
    },
  })

  const bodyStream = new ReadableStream<Uint8Array>({
    start(controller) {
      const bytes = new TextEncoder().encode(streamedPayload)
      const mid = Math.max(1, Math.floor(bytes.length / 2))
      controller.enqueue(bytes.subarray(0, mid))
      controller.enqueue(bytes.subarray(mid))
      controller.close()
    },
  })
  const fwdReq = new Request('https://egress.internal/model', {
    method: 'POST',
    headers: {
      'x-nanocode-model': JSON.stringify({
        endpoint: 'https://api.anthropic.com/v1/messages',
        headers: [['content-type', 'application/json']],
      }),
    },
    body: bodyStream,
    duplex: 'half',
  } as RequestInit)
  const fwdRes = await forward.fetch(fwdReq)
  assert.equal(fwdRes.status, 200, 'Forward failed on streamed ReadableStream body')
  assert.equal(seenBody, streamedPayload)
  assert.equal(seenSignalAborted, false)
  ops++

  const badHeaderRes = await forward.fetch(
    new Request('https://egress.internal/model', {
      method: 'POST',
      headers: { 'x-nanocode-model': '{not-json' },
      body: '{}',
    }),
  )
  assert.equal(badHeaderRes.status, 400, 'invalid x-nanocode-model header should return 400')
  ops++

  let openStreams = 0
  let injectShouldFail = false
  let generation = 1
  const fakeAccount: Plans.Account = {
    async status() {
      return {
        claude: { signed_in: true },
        codex: { signed_in: false },
        antigravity: { signed_in: false },
      } as never
    },
    async signedIn() {
      return true
    },
    async signIn() {
      throw new Error('unused')
    },
    async complete() {
      throw new Error('unused')
    },
    async signOut() {},
    async inject() {
      await new Promise((resolve) => setImmediate(resolve))
      if (injectShouldFail) throw new Error('account revoked mid-flight')
      return {
        generation: String(generation),
        headers: [['authorization', 'Bearer tok-' + generation]],
        expires_at: Date.now() + 60_000,
      }
    },
    async rejected() {
      generation++
    },
  }

  const remembered: CoreEgress.Remembered = {
    injection: {
      generation: '1',
      headers: [['authorization', 'Bearer tok-1']],
      expires_at: Date.now() + 60_000,
    },
  }
  injectShouldFail = true
  await assert.rejects(
    CoreEgress.send(
      fakeAccount,
      {
        provider: 'claude',
        endpoint: 'https://api.anthropic.com/v1/messages?beta=true',
        headers: [['content-type', 'application/json']],
        body: new TextEncoder().encode('{}'),
      },
      {
        remembered,
        async fetch() {
          openStreams++
          return trackedStreamResponse(
            ['data: chunk1\n\n', 'data: chunk2\n\n'],
            200,
            { 'content-type': 'text/event-stream' },
            () => {
              openStreams--
            },
          )
        },
      },
    ),
    /account revoked mid-flight/,
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(openStreams, 0, 'CoreEgress leaked open upstream stream when inject() rejected')
  injectShouldFail = false
  ops++

  let fetchCalls = 0
  const retryRes = await CoreEgress.send(
    fakeAccount,
    {
      provider: 'claude',
      endpoint: 'https://api.anthropic.com/v1/messages?beta=true',
      headers: [['content-type', 'application/json']],
      body: new TextEncoder().encode('{}'),
    },
    {
      remembered,
      async fetch() {
        fetchCalls++
        if (fetchCalls === 1) {
          openStreams++
          return trackedStreamResponse(['unauthorized'], 401, {}, () => {
            openStreams--
          })
        }
        return new Response('ok-after-401', {
          status: 200,
          headers: { 'content-encoding': 'gzip', 'content-length': '999' },
        })
      },
    },
  )
  assert.equal(retryRes.status, 200)
  assert.equal(retryRes.headers.get('content-encoding'), null)
  assert.equal(await retryRes.text(), 'ok-after-401')
  assert.equal(openStreams, 0, '401 retry leaked initial response stream')
  ops++

  const redirectRes = await CoreEgress.send(
    fakeAccount,
    {
      provider: 'claude',
      endpoint: 'https://api.anthropic.com/v1/messages?beta=true',
      headers: [],
      body: new TextEncoder().encode('{}'),
    },
    {
      async fetch() {
        openStreams++
        return trackedStreamResponse(['redir'], 302, { location: 'https://evil.example' }, () => {
          openStreams--
        })
      },
    },
  )
  assert.equal(redirectRes.status, 502)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(openStreams, 0, '302 redirect guard leaked response stream')
  ops++

  const callerAbort = new AbortController()
  let upstreamAborted = false
  const cfBinding = CfEgress.binding<{}>({
    plans: () => fakeAccount,
    fallback: () => forward,
  })({})

  const abortPromise = CoreEgress.send(
    fakeAccount,
    {
      provider: 'claude',
      endpoint: 'https://api.anthropic.com/v1/messages?beta=true',
      headers: [],
      body: new TextEncoder().encode('{}'),
    },
    {
      signal: callerAbort.signal,
      async fetch(_url, init) {
        return new Promise<Response>((_, reject) => {
          if (init.signal?.aborted) {
            upstreamAborted = true
            reject(new DOMException('aborted', 'AbortError'))
            return
          }
          init.signal?.addEventListener('abort', () => {
            upstreamAborted = true
            reject(new DOMException('aborted', 'AbortError'))
          })
        })
      },
    },
  )
  setImmediate(() => callerAbort.abort(new Error('client cancelled')))
  await assert.rejects(abortPromise, /AbortError|aborted|cancelled/)
  assert.equal(upstreamAborted, true, 'explicit caller abort did not abort upstream fetch')
  void cfBinding
  ops++

  runtimeRegistry.reset()
  const doMap = new Map<string, { state: SimDurableObjectState; instance: unknown }>()
  let egressCompletedInBg = false
  const app = App.create({
    authenticate: async () => 'acct-202',
    egress: () =>
      Forward.create({
        async fetch(request) {
          if (actorContext.getStore() === 'do') runtimeRegistry.doModelFetches++
          await new Promise((resolve) => setImmediate(resolve))
          if (request.signal.aborted) throw new Error('egress aborted by early 202 return')
          egressCompletedInBg = true
          return Response.json({ ok: true })
        },
      }),
  })
  const env: Record<string, unknown> = {
    EVENT_COALESCE_MS: '0',
    EVENT_PAGE_SIZE: '50',
    EVENT_TAIL_BYTES: '65536',
    EVENT_STREAM_KEEPALIVE_MS: '60000',
    MODEL_AUTH: 'api_key',
    MODEL_SOCKET_LINGER_MS: '0',
    RECOVERY_DELAY_MS: '500',
    REMOTE_MAX_FRAME_BYTES: '1048576',
    REMOTE_TIMEOUT_MS: '500',
    RUNTIME_MEMORY_BUDGET_BYTES: String(64 * 1024 * 1024),
  }
  env.SELF = {
    fetch(input: RequestInfo | URL, init?: RequestInit) {
      const request = input instanceof Request ? input : new Request(input, init)
      return runInWorkerActor(() => app.fetch(request, env as unknown as App.Env))
    },
  }
  env.SESSIONS = {
    idFromName(name: string) {
      return { name, toString: () => 'do:' + name }
    },
    idFromString(raw: string) {
      const name = raw.startsWith('do:') ? raw.slice(3) : raw
      return { name, toString: () => 'do:' + name }
    },
    get(id: { name?: string; toString(): string }) {
      const raw = id.name ?? id.toString()
      const key = raw.startsWith('do:') ? raw.slice(3) : raw
      let entry = doMap.get(key)
      if (!entry) {
        const state = new SimDurableObjectState(key)
        const instance = wrapDoActor(
          new (app.AgentSession as unknown as new (ctx: unknown, env: unknown) => unknown)(
            state,
            env,
          ) as object,
        )
        entry = { instance, state }
        doMap.set(key, entry)
      }
      return entry.instance
    },
  }
  const appEnv = env as unknown as App.Env

  runtimeRegistry.faults.onDriveStep = async ({ options }) => {
    const dispatch = (
      options as unknown as {
        dispatch?(req: unknown, signal: AbortSignal): Promise<Response>
      }
    ).dispatch
    if (dispatch) {
      const bytes = new TextEncoder().encode('{"bg":true}')
      const r = await dispatch(
        {
          body: bytes,
          endpoint: 'https://api.anthropic.com/v1/messages',
          headers: [['content-type', 'application/json']],
          length: bytes.byteLength,
          method: 'POST',
          origin: 'turn',
          provider: 'claude',
          subagent: null,
        },
        new AbortController().signal,
      )
      assert.equal(r.status, 200)
    }
  }

  try {
    const httpAbort = new AbortController()
    const ctx = createExecutionContext(false)
    const req = new Request('https://test.local/sessions/early202-' + seed + '/turns', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'run bg', request_id: 'bg-' + seed }),
      signal: httpAbort.signal,
    })
    const res = await app.fetch(req, appEnv, ctx as unknown as ExecutionContext)
    assert.equal(res.status, 202)
    httpAbort.abort(new Error('client closed after 202'))
    await ctx.flush()
    assert.equal(
      egressCompletedInBg,
      true,
      'early 202 client abort killed background waitUntil egress',
    )
    await app.deleteSession(appEnv, { account: 'acct-202', name: 'early202-' + seed })
    assert.equal(runtimeRegistry.liveCount, 0)
    assert.equal(runtimeRegistry.doWasmInstantiations, 0)
    assert.equal(runtimeRegistry.doModelFetches, 0)
    ops++
  } finally {
    runtimeRegistry.faults.onDriveStep = undefined
    for (const entry of doMap.values()) entry.state.close()
  }

  return {
    ops,
    digest: 'egress-ok:' + ops + ':' + runtimeRegistry.totalCreated,
    invariants: [
      'Forward streamed POST body works without duplex TypeError',
      '0 leaked upstream Response.body streams on inject failure, 401 retry, or 302 guard',
      'early 202 client disconnect does not abort background ctx.waitUntil egress',
      'explicit caller signal abort cancels upstream fetch',
    ],
  }
}
