import * as assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type * as http from 'node:http'
import { PassThrough } from 'node:stream'
import { Dispatcher, getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import * as Relay from '../../src/plans/relay/Relay.ts'
import * as RelayContainer from '../../src/plans/cloudflare/RelayContainer.ts'
import { Rng, containerRegistry } from './sim.ts'
import type { SeamResult } from './seam1-lease.ts'

const relaySecret = 'dst-relay-secret-0123456789abcdef0123456789abcdef'
const origin = 'http://sim-upstream.internal'

type FaultMode =
  | 'healthy-sse'
  | 'chunked-sse'
  | 'mid-stream-reset'
  | 'status-429'
  | 'status-500'
  | 'status-502'
  | 'upstream-connect-error'
  | 'client-abort-mid-stream'
  | 'bad-secret'
  | 'bad-path'
  | 'ws-auth-and-early-close'
  | 'container-restart'

type DispatchHandler = {
  onConnect?(abort: (err?: Error) => void): void
  onHeaders?(statusCode: number, headers: Buffer[], resume: () => void, statusText: string): boolean
  onData?(chunk: Buffer): boolean
  onComplete?(trailers: Buffer[]): void
  onError?(err: Error): void
}

type UpstreamAction = (opts: Dispatcher.DispatchOptions, handler: DispatchHandler) => void

class SimUpstreamDispatcher extends Dispatcher {
  nextAction: UpstreamAction = (_opts, handler) => {
    handler.onConnect?.(() => undefined)
    handler.onHeaders?.(
      200,
      [Buffer.from('content-type'), Buffer.from('text/event-stream')],
      () => undefined,
      'OK',
    )
    handler.onData?.(Buffer.from('data: ok\n\n'))
    handler.onComplete?.([])
  }
  private readonly fallback: Dispatcher

  constructor(fallback: Dispatcher) {
    super()
    this.fallback = fallback
  }

  override dispatch(
    opts: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandlers,
  ): boolean {
    const target = String(opts.origin ?? '')
    if (target !== origin) {
      return this.fallback.dispatch(opts, handler)
    }
    this.nextAction(opts, handler as unknown as DispatchHandler)
    return true
  }

  override async close(): Promise<void> {}

  override async destroy(): Promise<void> {}
}

class SimResponse extends PassThrough {
  statusCode = 200
  headersSent = false
  responseHeaders: Record<string, string | string[]> = {}

  writeHead(status: number, headers: Record<string, string | string[]> = {}): this {
    this.statusCode = status
    this.headersSent = true
    this.responseHeaders = { ...headers }
    return this
  }
}

class SimUpgradeSocket extends EventEmitter {
  destroyed = false
  written = ''

  end(data?: string): this {
    if (data) this.written += data
    this.destroyed = true
    this.emit('close')
    return this
  }

  destroy(): this {
    if (this.destroyed) return this
    this.destroyed = true
    this.emit('close')
    return this
  }
}

type SharedFixture = {
  dispatcher: SimUpstreamDispatcher
  prevDispatcher: Dispatcher
  server: http.Server
  abortedCount: number
}

let shared: SharedFixture | undefined

export async function closeSeam4Fixture(): Promise<void> {
  if (!shared) return
  const current = shared
  shared = undefined
  setGlobalDispatcher(current.prevDispatcher)
  current.server.close()
}

function getFixture(): SharedFixture {
  if (shared) return shared
  const prevDispatcher = getGlobalDispatcher()
  const dispatcher = new SimUpstreamDispatcher(prevDispatcher)
  setGlobalDispatcher(dispatcher)
  const server = Relay.create({ secret: relaySecret, upstream: origin })
  shared = { dispatcher, prevDispatcher, server, abortedCount: 0 }
  return shared
}

async function sendRelayRequest(
  server: http.Server,
  opts: {
    method?: string
    path: string
    headers?: Record<string, string>
    body?: string
    abortAfterFirstChunk?: boolean
  },
): Promise<{
  status: number
  body: string
  destroyed: boolean
  headers: Record<string, string | string[]>
}> {
  const req = new PassThrough() as PassThrough & {
    method: string
    url: string
    headers: Record<string, string>
  }
  req.method = opts.method ?? 'POST'
  req.url = opts.path
  req.headers = { ...opts.headers }
  const res = new SimResponse()

  const chunks: Buffer[] = []
  const done = new Promise<{
    status: number
    body: string
    destroyed: boolean
    headers: Record<string, string | string[]>
  }>((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolve({
        status: res.statusCode,
        body: Buffer.concat(chunks).toString('utf8'),
        destroyed: res.destroyed,
        headers: res.responseHeaders,
      })
    }
    res.on('data', (chunk: Buffer) => {
      chunks.push(Buffer.from(chunk))
      if (opts.abortAfterFirstChunk) {
        res.destroy()
      }
    })
    res.on('end', finish)
    res.on('close', () => {
      if (res.destroyed) finish()
    })
    res.on('error', finish)
  })

  server.emit(
    'request',
    req as unknown as http.IncomingMessage,
    res as unknown as http.ServerResponse,
  )
  req.end(opts.body ?? '{}')
  return done
}

export async function runSeam4(seed: number): Promise<SeamResult> {
  const rng = new Rng(seed)
  const fx = getFixture()
  containerRegistry.reset()
  let ops = 0

  const modes: FaultMode[] = [
    'healthy-sse',
    'chunked-sse',
    'mid-stream-reset',
    'status-429',
    'status-500',
    'status-502',
    'upstream-connect-error',
    'client-abort-mid-stream',
    'bad-secret',
    'bad-path',
    'ws-auth-and-early-close',
    'container-restart',
  ]

  const count = rng.int(3, 5)
  for (let i = 0; i < count; i++) {
    const mode = modes[(seed + i) % modes.length]!
    ops++

    if (mode === 'healthy-sse' || mode === 'chunked-sse') {
      const expected = 'data: {"seed":' + seed + ',"n":' + i + '}\n\ndata: [DONE]\n\n'
      let seenHeaders: Record<string, string> = {}
      fx.dispatcher.nextAction = (opts, handler) => {
        const raw = opts.headers as Record<string, string> | string[] | undefined
        if (Array.isArray(raw)) {
          for (let h = 0; h < raw.length; h += 2) seenHeaders[raw[h]!.toLowerCase()] = raw[h + 1]!
        } else if (raw) {
          for (const [k, v] of Object.entries(raw)) seenHeaders[k.toLowerCase()] = String(v)
        }
        handler.onConnect?.(() => undefined)
        handler.onHeaders?.(
          200,
          [Buffer.from('content-type'), Buffer.from('text/event-stream')],
          () => undefined,
          'OK',
        )
        if (mode === 'healthy-sse') {
          handler.onData?.(Buffer.from(expected))
          handler.onComplete?.([])
          return
        }
        let pos = 0
        const pushNext = () => {
          if (pos >= expected.length) {
            handler.onComplete?.([])
            return
          }
          const step = rng.int(1, 7)
          handler.onData?.(Buffer.from(expected.slice(pos, pos + step)))
          pos += step
          setImmediate(pushNext)
        }
        setImmediate(pushNext)
      }

      const res = await sendRelayRequest(fx.server, {
        path: '/backend-api/codex/responses',
        headers: {
          authorization: 'Bearer tok',
          'cf-worker': 'strip.workers.dev',
          'cdn-loop': 'cloudflare',
          [Relay.secretHeader]: relaySecret,
        },
        body: JSON.stringify({ seed, i }),
      })
      assert.equal(res.status, 200)
      assert.equal(res.body, expected)
      assert.equal(res.headers['content-encoding'], undefined)
      assert.equal(seenHeaders['cf-worker'], undefined)
      assert.equal(seenHeaders['cdn-loop'], undefined)
      assert.equal(seenHeaders[Relay.secretHeader], undefined)
    } else if (mode === 'mid-stream-reset') {
      fx.dispatcher.nextAction = (_opts, handler) => {
        handler.onConnect?.(() => undefined)
        handler.onHeaders?.(
          200,
          [Buffer.from('content-type'), Buffer.from('text/event-stream')],
          () => undefined,
          'OK',
        )
        handler.onData?.(Buffer.from('data: {"partial":true}\n\n'))
        setImmediate(() => {
          handler.onError?.(new Error('socket reset mid-stream'))
        })
      }
      const res = await sendRelayRequest(fx.server, {
        path: '/backend-api/codex/responses',
        headers: { [Relay.secretHeader]: relaySecret },
      })
      assert.equal(res.status, 200)
      assert.ok(
        res.destroyed,
        'mid-stream upstream error must destroy response cleanly without crashing relay',
      )
    } else if (mode === 'status-429' || mode === 'status-500' || mode === 'status-502') {
      const code = mode === 'status-429' ? 429 : mode === 'status-500' ? 500 : 502
      fx.dispatcher.nextAction = (_opts, handler) => {
        handler.onConnect?.(() => undefined)
        handler.onHeaders?.(
          code,
          [
            Buffer.from('content-type'),
            Buffer.from('application/json'),
            Buffer.from('retry-after'),
            Buffer.from('1'),
          ],
          () => undefined,
          'Error',
        )
        handler.onData?.(Buffer.from(JSON.stringify({ error: { code } })))
        handler.onComplete?.([])
      }
      const res = await sendRelayRequest(fx.server, {
        path: '/backend-api/codex/responses',
        headers: { [Relay.secretHeader]: relaySecret },
      })
      assert.equal(res.status, code)
      assert.equal(JSON.parse(res.body).error.code, code)
    } else if (mode === 'upstream-connect-error') {
      fx.dispatcher.nextAction = (_opts, handler) => {
        setImmediate(() => {
          handler.onError?.(new Error('ECONNREFUSED upstream down'))
        })
      }
      const res = await sendRelayRequest(fx.server, {
        path: '/backend-api/codex/responses',
        headers: { [Relay.secretHeader]: relaySecret },
      })
      assert.equal(res.status, 502)
      assert.ok(res.body.includes('the relay could not reach'))
    } else if (mode === 'client-abort-mid-stream') {
      const before = fx.abortedCount
      fx.dispatcher.nextAction = (opts, handler) => {
        let stopped = false
        const onAbort = () => {
          if (!stopped) {
            stopped = true
            fx.abortedCount++
          }
        }
        opts.signal?.addEventListener('abort', onAbort, { once: true })
        handler.onConnect?.(onAbort)
        handler.onHeaders?.(
          200,
          [Buffer.from('content-type'), Buffer.from('text/event-stream')],
          () => undefined,
          'OK',
        )
        handler.onData?.(Buffer.from('data: first\n\n'))
        const tick = () => {
          if (stopped) return
          handler.onData?.(Buffer.from('data: tick\n\n'))
          setImmediate(tick)
        }
        setImmediate(tick)
      }
      const res = await sendRelayRequest(fx.server, {
        path: '/backend-api/codex/responses',
        headers: { [Relay.secretHeader]: relaySecret },
        abortAfterFirstChunk: true,
      })
      await new Promise((resolve) => setImmediate(resolve))
      assert.ok(res.destroyed)
      assert.ok(
        fx.abortedCount > before,
        'client disconnect mid-SSE stream must abort upstream connection',
      )
    } else if (mode === 'bad-secret') {
      const res = await sendRelayRequest(fx.server, {
        path: '/backend-api/codex/responses',
        headers: { [Relay.secretHeader]: 'wrong-secret' },
      })
      assert.equal(res.status, 401)
    } else if (mode === 'bad-path') {
      const res = await sendRelayRequest(fx.server, {
        path: '/backend-api/other',
        headers: { [Relay.secretHeader]: relaySecret },
      })
      assert.equal(res.status, 403)
    } else if (mode === 'ws-auth-and-early-close') {
      const unauthSocket = new SimUpgradeSocket()
      fx.server.emit(
        'upgrade',
        {
          url: '/backend-api/codex/responses',
          headers: { [Relay.secretHeader]: 'bad' },
        } as unknown as http.IncomingMessage,
        unauthSocket as never,
        Buffer.alloc(0),
      )
      assert.ok(unauthSocket.written.includes('401'))

      const badPathSocket = new SimUpgradeSocket()
      fx.server.emit(
        'upgrade',
        {
          url: '/other',
          headers: { [Relay.secretHeader]: relaySecret },
        } as unknown as http.IncomingMessage,
        badPathSocket as never,
        Buffer.alloc(0),
      )
      assert.ok(badPathSocket.written.includes('403'))

      const earlySocket = new SimUpgradeSocket()
      fx.dispatcher.nextAction = (_opts, handler) => {
        setImmediate(() => handler.onError?.(new Error('ws upstream unavailable')))
      }
      fx.server.emit(
        'upgrade',
        {
          url: '/backend-api/codex/responses',
          headers: { [Relay.secretHeader]: relaySecret },
        } as unknown as http.IncomingMessage,
        earlySocket as never,
        Buffer.alloc(0),
      )
      earlySocket.destroy()
      await new Promise((resolve) => setImmediate(resolve))
    } else if (mode === 'container-restart') {
      let attempt = 0
      const derived = await RelayContainer.secret(relaySecret)
      assert.equal(derived.length, 43)
      containerRegistry.handlers.set('codex-relay', async (request) => {
        attempt++
        assert.equal(request.headers.get('x-nanocode-relay-secret'), derived)
        if (attempt === 1) throw new Error('container restarted')
        return new Response('data: recovered\n\n', { status: 200 })
      })
      const r = RelayContainer.relay({} as never, {
        secret: relaySecret,
        name: 'codex-relay',
      })
      await assert.rejects(
        r.fetch(
          new Request('https://chatgpt.com/backend-api/codex/responses', {
            method: 'POST',
            body: '{}',
          }),
        ),
        /relay container did not answer/,
      )
      const ok = await r.fetch(
        new Request('https://chatgpt.com/backend-api/codex/responses', {
          method: 'POST',
          body: '{}',
        }),
      )
      assert.equal(ok.status, 200)
      assert.equal(await ok.text(), 'data: recovered\n\n')
    }
  }

  return {
    ops,
    invariants: [
      '0 uncaught exceptions on mid-stream upstream TCP reset',
      'client disconnect mid-SSE aborts upstream connection cleanly',
      'exact SSE byte parity across arbitrary chunk boundaries & cf-* header stripping',
      'WS upgrade rejects unauthorized/disallowed targets & survives early client socket close',
      'RelayContainer deterministic HMAC secret & clean restart error handling',
    ],
  }
}
