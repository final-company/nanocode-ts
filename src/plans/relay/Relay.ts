/**
 * Node relay of ChatGPT-plan requests, for hosts whose own egress chatgpt.com refuses, such as Cloudflare Workers,
 * whose every subrequest carries a `cf-worker` header that chatgpt.com's edge answers with HTTP 403: it forwards only
 * the Codex Responses endpoints, over HTTPS and WebSocket, for callers that present its secret, without the
 * `cf-*` and `cdn-loop` headers.
 * Run it in a Cloudflare Container or on any Node host, and point the Cloudflare binding's `relay` at it.
 *
 * @module
 */
import * as crypto from 'node:crypto'
import * as http from 'node:http'
import type * as net from 'node:net'
import { Readable } from 'node:stream'
import {
  Dispatcher,
  fetch as undiciFetch,
  getGlobalDispatcher,
  WebSocket as UpstreamSocket,
} from 'undici'
import { WebSocketServer } from 'ws'

/** Header that carries the relay's secret. */
export const secretHeader = 'x-nanocode-relay-secret'

/** Origin that the relay forwards to. */
export const upstream = 'https://chatgpt.com'

const paths = new Set(['/backend-api/codex/responses', '/backend-api/codex/responses/compact'])

const dropped = new Set([
  secretHeader,
  'host',
  'connection',
  'keep-alive',
  'content-length',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-protocol',
])

/** Returns an HTTP server that relays Codex requests of callers that send `options.secret`. */
export function create(options: create.Options): http.Server {
  if (options.secret.length < 32) throw new Error('the relay secret needs at least 32 characters')
  const expected = crypto.createHash('sha256').update(options.secret).digest()
  const origin = options.upstream ?? upstream
  const sockets = new WebSocketServer({ noServer: true })

  const admitted = (request: http.IncomingMessage): string | undefined => {
    const url = new URL(request.url ?? '/', 'http://relay')
    const presented = crypto
      .createHash('sha256')
      .update(String(request.headers[secretHeader] ?? ''))
      .digest()
    if (!crypto.timingSafeEqual(presented, expected)) return 'the relay secret is missing or wrong'
    if (!paths.has(url.pathname) || url.search) return `the relay does not forward ${url.pathname}`
    return undefined
  }

  const forwarded = (request: http.IncomingMessage): Record<string, string> => {
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(request.headers))
      if (
        value !== undefined &&
        !dropped.has(name) &&
        !name.startsWith('cf-') &&
        name !== 'cdn-loop'
      )
        headers[name] = Array.isArray(value) ? value.join(', ') : value
    return headers
  }

  const server = http.createServer(async (request, response) => {
    const refused = admitted(request)
    if (refused || request.method !== 'POST') {
      request.resume()
      response.writeHead(refused?.includes('secret') ? 401 : 403, {
        'content-type': 'application/json',
      })
      response.end(JSON.stringify({ error: refused ?? 'the relay forwards POST requests only' }))
      return
    }
    const upstreamAbort = new AbortController()
    const abortUpstream = () => {
      if (!response.writableEnded) upstreamAbort.abort()
    }
    response.on('close', abortUpstream)

    try {
      const upstreamResponse = await undiciFetch(
        origin + new URL(request.url ?? '/', 'http://relay').pathname,
        {
          method: 'POST',
          headers: forwarded(request),
          body: Readable.toWeb(request) as ReadableStream,
          duplex: 'half',
          redirect: 'manual',
          signal: upstreamAbort.signal,
        },
      )
      const headers: Record<string, string> = {}
      upstreamResponse.headers.forEach((value, name) => {
        if (
          name !== 'content-encoding' &&
          name !== 'content-length' &&
          name !== 'transfer-encoding'
        )
          headers[name] = value
      })
      if (response.destroyed || upstreamAbort.signal.aborted) {
        await upstreamResponse.body?.cancel().catch(() => undefined)
        return
      }
      response.writeHead(upstreamResponse.status, headers)
      if (upstreamResponse.body) {
        const upstreamStream = Readable.fromWeb(upstreamResponse.body as never)
        upstreamStream.on('error', () => {
          if (!response.destroyed) response.destroy()
        })
        response.on('close', () => {
          if (!upstreamStream.destroyed) upstreamStream.destroy()
        })
        response.on('error', () => {
          if (!upstreamStream.destroyed) upstreamStream.destroy()
        })
        upstreamStream.pipe(response)
      } else {
        response.end()
      }
    } catch (error) {
      if (response.destroyed || upstreamAbort.signal.aborted) {
        if (!response.destroyed) response.destroy()
        return
      }
      if (!response.headersSent) {
        const cause = error instanceof Error && error.cause ? ` (${String(error.cause)})` : ''
        response.writeHead(502, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            error: `the relay could not reach ${origin}: ${String(error)}${cause}`,
          }),
        )
      } else {
        response.destroy()
      }
    }
  })

  const upstreamResponseHeaders = new Set([
    'content-type',
    'openai-model',
    'retry-after',
    'x-codex-turn-state',
    'x-codex-websocket-max-message-bytes',
    'x-reasoning-included',
    'x-request-id',
  ])

  const collectAllowedHeaders = (rawHeaders: readonly (Buffer | string)[] | null | undefined) => {
    const out: string[] = []
    if (!rawHeaders) return out
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
      const name = String(rawHeaders[i])
      if (!upstreamResponseHeaders.has(name.toLowerCase())) continue
      out.push(name + ': ' + String(rawHeaders[i + 1]))
    }
    return out
  }

  const closeUpstream = (
    ws: InstanceType<typeof UpstreamSocket>,
    code: number,
    reason?: string,
  ) => {
    if (ws.readyState === UpstreamSocket.CLOSING || ws.readyState === UpstreamSocket.CLOSED) return
    try {
      ws.close(code >= 3000 && code < 5000 ? code : 1000, reason)
    } catch {}
  }

  const closeClient = (ws: import('ws').WebSocket | undefined, code: number, reason?: string) => {
    if (!ws || ws.readyState === ws.CLOSING || ws.readyState === ws.CLOSED) return
    try {
      ws.close(code >= 3000 && code < 5000 ? code : 1000, reason)
    } catch {}
  }

  server.on('upgrade', (request: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    const refused = admitted(request)
    if (refused) {
      socket.end(
        'HTTP/1.1 ' +
          (refused.includes('secret') ? 401 : 403) +
          ' Forbidden\r\nconnection: close\r\n\r\n',
      )
      return
    }
    const target =
      origin.replace(/^http/, 'ws') + new URL(request.url ?? '/', 'http://relay').pathname
    let upgradeHeaders: string[] = []
    let rejected: { status: number; statusText: string; headers: string[] } | undefined
    const baseDispatcher = getGlobalDispatcher()
    const dispatcher = new (class extends Dispatcher {
      override dispatch(
        opts: Dispatcher.DispatchOptions,
        handler: Dispatcher.DispatchHandler,
      ): boolean {
        let abortConnect: ((err?: Error) => void) | undefined
        const wrapped: Dispatcher.DispatchHandler = Object.assign(Object.create(handler), {
          onConnect(abort: (err?: Error) => void) {
            abortConnect = abort
            handler.onConnect?.(abort)
          },
          onUpgrade(
            statusCode: number,
            rawHeaders: Buffer[] | null,
            upstreamSocket: import('node:stream').Duplex,
          ) {
            upgradeHeaders = collectAllowedHeaders(rawHeaders)
            handler.onUpgrade?.(statusCode, rawHeaders, upstreamSocket)
          },
          onHeaders(
            statusCode: number,
            rawHeaders: Buffer[],
            resume: () => void,
            statusText: string,
          ) {
            if (statusCode !== 101) {
              rejected = {
                headers: collectAllowedHeaders(rawHeaders),
                status: statusCode,
                statusText: statusText || 'Upstream Error',
              }
              writeFailure()
              abortConnect?.(new Error('upstream status ' + statusCode))
              return false
            }
            return handler.onHeaders?.(statusCode, rawHeaders, resume, statusText) ?? true
          },
        })
        return baseDispatcher.dispatch(opts, wrapped)
      }
    })()

    const outbound = new UpstreamSocket(target, {
      dispatcher,
      headers: forwarded(request),
    })
    const pending: (string | Buffer)[] = []
    let client: import('ws').WebSocket | undefined
    let socketClosed = false
    let responded = false

    const writeFailure = () => {
      if (responded || socketClosed || socket.destroyed) return
      responded = true
      if (rejected) {
        const lines = [
          'HTTP/1.1 ' + rejected.status + ' ' + rejected.statusText,
          'connection: close',
          'content-length: 0',
          ...rejected.headers,
        ]
        socket.end(lines.join('\r\n') + '\r\n\r\n')
      } else {
        socket.end('HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n')
      }
    }

    const onSocketGone = () => {
      socketClosed = true
      pending.length = 0
      closeUpstream(outbound, 1000)
    }
    socket.once('close', onSocketGone)
    socket.once('error', onSocketGone)

    outbound.addEventListener('error', () => {
      pending.length = 0
      if (client) closeClient(client, 1011, 'chatgpt.com closed the relay')
      else writeFailure()
    })
    outbound.addEventListener('open', () => {
      if (socketClosed || socket.destroyed) {
        closeUpstream(outbound, 1000)
        return
      }
      const attachHeaders = (headers: string[]) => {
        for (const header of upgradeHeaders) headers.push(header)
      }
      sockets.once('headers', attachHeaders)
      sockets.handleUpgrade(request, socket, head, (accepted) => {
        responded = true
        client = accepted
        accepted.on('message', (data, binary) => {
          const message = binary ? (data as Buffer) : data.toString()
          if (outbound.readyState === UpstreamSocket.OPEN) {
            try {
              outbound.send(message)
            } catch {}
          } else if (outbound.readyState === UpstreamSocket.CONNECTING) {
            pending.push(message)
          }
        })
        accepted.on('error', () => {
          pending.length = 0
          closeUpstream(outbound, 1000)
        })
        accepted.on('close', (code, reason) => {
          pending.length = 0
          closeUpstream(outbound, code, reason.toString())
        })
        for (const message of pending.splice(0)) {
          try {
            outbound.send(message)
          } catch {}
        }
      })
    })
    outbound.addEventListener('message', (event) => {
      if (client && client.readyState === client.OPEN) {
        try {
          client.send(
            typeof event.data === 'string' ? event.data : Buffer.from(event.data as ArrayBuffer),
          )
        } catch {}
      }
    })
    outbound.addEventListener('close', (event) => {
      pending.length = 0
      if (client) closeClient(client, event.code, event.reason)
      else writeFailure()
    })
  })

  server.keepAliveTimeout = 65_000
  server.headersTimeout = 66_000
  return server
}

export declare namespace create {
  type Options = {
    /** Secret of at least 32 characters that callers send in `x-nanocode-relay-secret`. */
    secret: string
    /** Origin to forward to. Defaults to `https://chatgpt.com`; tests replace it. */
    upstream?: string | undefined
  }
}
