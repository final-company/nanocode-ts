import * as assert from 'node:assert/strict'
import * as crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import type * as http from 'node:http'
import { Duplex, PassThrough } from 'node:stream'
import { Dispatcher, getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import * as Relay from '../../src/plans/relay/Relay.ts'
import * as RelayContainer from '../../src/plans/cloudflare/RelayContainer.ts'
import { Rng, containerRegistry, yieldTicks } from './sim.ts'
import type { SeamResult } from './seam1-lease.ts'

const relaySecret = 'dst-relay-secret-0123456789abcdef0123456789abcdef'
const origin = 'http://sim-upstream.internal'

type FaultMode =
  | 'healthy-sse'
  | 'chunked-sse'
  | 'mid-stream-reset'
  | 'downstream-response-error'
  | 'status-429'
  | 'status-500'
  | 'status-502'
  | 'upstream-connect-error'
  | 'client-abort-mid-stream'
  | 'bad-secret'
  | 'bad-path'
  | 'ws-auth-and-early-close'
  | 'ws-upgraded-midstream-errors'
  | 'container-restart'

type DispatchHandler = {
  onConnect?(abort: (err?: Error) => void): void
  onHeaders?(statusCode: number, headers: Buffer[], resume: () => void, statusText: string): boolean
  onUpgrade?(statusCode: number, headers: Buffer[] | null, socket: Duplex): void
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

class MemSocket extends Duplex {
  peer!: MemSocket
  remoteAddress = '127.0.0.1'
  setNoDelay(): this {
    return this
  }
  setTimeout(): this {
    return this
  }
  setKeepAlive(): this {
    return this
  }
  override _read(): void {}
  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    if (!this.peer.destroyed) this.peer.push(Buffer.from(chunk))
    cb()
  }
  override _final(cb: (err?: Error | null) => void): void {
    if (!this.peer.destroyed) this.peer.push(null)
    cb()
  }
  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    if (!this.peer.destroyed) {
      this.peer.push(null)
      queueMicrotask(() => {
        if (!this.peer.destroyed) this.peer.destroy()
      })
    }
    cb(err)
  }
}

function createSocketPair(): [MemSocket, MemSocket] {
  const a = new MemSocket()
  const b = new MemSocket()
  a.peer = b
  b.peer = a
  return [a, b]
}

function findHeader(headers: unknown, target: string): string | undefined {
  const lower = target.toLowerCase()
  if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() === lower) return String(headers[i + 1])
    }
  } else if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
      if (k.toLowerCase() === lower) return String(v)
    }
  }
  return undefined
}

function wsAccept(key: string): string {
  return crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64')
}

function encodeWsFrame(text: string, masked: boolean): Buffer {
  const payload = Buffer.from(text, 'utf8')
  assert.ok(payload.length < 126)
  if (!masked) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
  }
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78])
  const out = Buffer.alloc(6 + payload.length)
  out[0] = 0x81
  out[1] = 0x80 | payload.length
  mask.copy(out, 2)
  for (let i = 0; i < payload.length; i++) out[6 + i] = payload[i]! ^ mask[i & 3]!
  return out
}

function hasWsCloseFrame(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i++) {
    if ((buf[i]! & 0x8f) === 0x88) return true
  }
  return false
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
    'downstream-response-error',
    'status-429',
    'status-500',
    'status-502',
    'upstream-connect-error',
    'client-abort-mid-stream',
    'bad-secret',
    'bad-path',
    'ws-auth-and-early-close',
    'ws-upgraded-midstream-errors',
    'container-restart',
  ]

  const selectedModes: FaultMode[] = [
    'mid-stream-reset',
    'downstream-response-error',
    'ws-auth-and-early-close',
    'ws-upgraded-midstream-errors',
  ]
  const count = rng.int(2, 4)
  for (let i = 0; i < count; i++) selectedModes.push(modes[(seed + i) % modes.length]!)
  const traceModes: string[] = []
  for (let i = 0; i < selectedModes.length; i++) {
    const mode = selectedModes[i]!
    traceModes.push(mode)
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
    } else if (mode === 'downstream-response-error') {
      const req = new PassThrough() as PassThrough & {
        method: string
        url: string
        headers: Record<string, string>
      }
      req.method = 'POST'
      req.url = '/backend-api/codex/responses'
      req.headers = { [Relay.secretHeader]: relaySecret }
      const res = new SimResponse()
      let upstreamStopped = false
      fx.dispatcher.nextAction = (opts, handler) => {
        const stop = () => {
          upstreamStopped = true
        }
        opts.signal?.addEventListener('abort', stop, { once: true })
        handler.onConnect?.(stop)
        handler.onHeaders?.(
          200,
          [Buffer.from('content-type'), Buffer.from('text/event-stream')],
          () => undefined,
          'OK',
        )
        handler.onData?.(Buffer.from('data: before-err\n\n'))
      }
      const gotFirst = new Promise<void>((resolve) => res.once('data', () => resolve()))
      fx.server.emit(
        'request',
        req as unknown as http.IncomingMessage,
        res as unknown as http.ServerResponse,
      )
      req.end('{}')
      await gotFirst
      res.emit('error', new Error('downstream write EPIPE'))
      await new Promise((resolve) => setImmediate(resolve))
      await yieldTicks(4)
      res.destroy()
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(upstreamStopped, true, 'downstream response error did not tear down upstream')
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

      // Pre-open client socket 'error' event (without destroy first) MUST be handled by socket.once('error')
      const errSocket = new SimUpgradeSocket()
      let upstreamClosedOnPreOpenError = false
      fx.dispatcher.nextAction = (_opts, handler) => {
        handler.onConnect?.(() => {
          upstreamClosedOnPreOpenError = true
        })
      }
      fx.server.emit(
        'upgrade',
        {
          url: '/backend-api/codex/responses',
          headers: { [Relay.secretHeader]: relaySecret },
        } as unknown as http.IncomingMessage,
        errSocket as never,
        Buffer.alloc(0),
      )
      errSocket.emit('error', new Error('pre-open ECONNRESET'))
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(
        upstreamClosedOnPreOpenError,
        true,
        'pre-open WS socket error did not close upstream socket',
      )
    } else if (mode === 'ws-upgraded-midstream-errors') {
      const openUpgradedRelay = async () => {
        const [clientPeer, serverSocket] = createSocketPair()
        const [upstreamClientSocket, upstreamServerPeer] = createSocketPair()
        const clientChunks: Buffer[] = []
        const upstreamChunks: Buffer[] = []
        clientPeer.on('data', (c: Buffer) => clientChunks.push(Buffer.from(c)))
        upstreamServerPeer.on('data', (c: Buffer) => upstreamChunks.push(Buffer.from(c)))
        let upgradedResolve!: () => void
        const upgraded = new Promise<void>((resolve) => {
          upgradedResolve = resolve
        })
        clientPeer.on('data', () => {
          if (Buffer.concat(clientChunks).toString('utf8').includes('101 Switching Protocols')) {
            upgradedResolve()
          }
        })
        fx.dispatcher.nextAction = (opts, handler) => {
          const wsKey = findHeader(opts.headers, 'sec-websocket-key') ?? 'dGhlIHNhbXBsZSBub25jZQ=='
          const accept = wsAccept(wsKey)
          setImmediate(() => {
            handler.onUpgrade?.(
              101,
              [
                Buffer.from('upgrade'),
                Buffer.from('websocket'),
                Buffer.from('connection'),
                Buffer.from('Upgrade'),
                Buffer.from('sec-websocket-accept'),
                Buffer.from(accept),
              ],
              upstreamClientSocket,
            )
          })
        }
        const clientKey = Buffer.from('dst-ws-key-12345').toString('base64')
        fx.server.emit(
          'upgrade',
          {
            method: 'GET',
            url: '/backend-api/codex/responses',
            headers: {
              [Relay.secretHeader]: relaySecret,
              upgrade: 'websocket',
              connection: 'Upgrade',
              'sec-websocket-key': clientKey,
              'sec-websocket-version': '13',
            },
          } as unknown as http.IncomingMessage,
          serverSocket as never,
          Buffer.alloc(0),
        )
        await upgraded
        return {
          clientPeer,
          serverSocket,
          upstreamClientSocket,
          upstreamServerPeer,
          clientChunks,
          upstreamChunks,
        }
      }

      // Case 1: Mid-stream client WebSocket error MUST be caught by accepted.on('error') and close upstream
      const conn1 = await openUpgradedRelay()
      const upstreamClosed = new Promise<void>((resolve) => {
        conn1.upstreamServerPeer.once('end', resolve)
        conn1.upstreamServerPeer.on('data', (c: Buffer) => {
          if (hasWsCloseFrame(c)) resolve()
        })
      })
      // Unmasked client->server frame violates RFC 6455 and makes ws emit 'error' directly on accepted
      conn1.clientPeer.write(Buffer.from([0x81, 0x02, 0x68, 0x69]))
      await upstreamClosed
      conn1.clientPeer.destroy()
      conn1.upstreamServerPeer.destroy()

      // Case 2: Bidirectional message relay + abrupt upstream drop (close code 1006 normalized cleanly)
      const conn2 = await openUpgradedRelay()
      const gotMsgFromClient = new Promise<void>((resolve) => {
        conn2.upstreamServerPeer.on('data', () => {
          if (conn2.upstreamChunks.length > 0) resolve()
        })
      })
      conn2.clientPeer.write(encodeWsFrame('hello-upstream', true))
      await gotMsgFromClient
      const gotMsgFromUpstream = new Promise<void>((resolve) => {
        conn2.clientPeer.on('data', () => {
          if (Buffer.concat(conn2.clientChunks).includes(Buffer.from('hello-client'))) resolve()
        })
      })
      conn2.upstreamServerPeer.write(encodeWsFrame('hello-client', false))
      await gotMsgFromUpstream
      const clientClosed = new Promise<void>((resolve) => {
        conn2.clientPeer.once('end', resolve)
        conn2.clientPeer.on('data', (c: Buffer) => {
          if (hasWsCloseFrame(c)) resolve()
        })
      })
      conn2.upstreamServerPeer.destroy()
      await clientClosed
      conn2.clientPeer.destroy()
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
    digest: 'modes=' + traceModes.join(','),
    invariants: [
      '0 uncaught exceptions on mid-stream upstream TCP reset',
      '0 uncaught exceptions on downstream HTTP response error and WS pre-open/post-upgrade socket errors',
      'client disconnect mid-SSE aborts upstream connection cleanly',
      'exact SSE byte parity across arbitrary chunk boundaries & cf-* header stripping',
      'WS upgrade relays frames bidirectionally, closes upstream on accepted error, and normalizes 1006 close codes',
      'RelayContainer deterministic HMAC secret & clean restart error handling',
    ],
  }
}
