import * as assert from 'node:assert/strict'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import * as Gateway from '../../src/cloudflare/Gateway.ts'
import * as Relay from '../../src/plans/relay/Relay.ts'
import type { SeamResult } from './seam1-lease.ts'

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export async function runSeam7(seed: number): Promise<SeamResult> {
  const rng = mulberry32(seed ^ 0x57495245)
  let ops = 0

  const capturedUrls: string[] = []
  const capturedHeaders: Record<string, string>[] = []
  const originalFetch = globalThis.fetch

  const mockAi = {
    gateway(_id: string) {
      return {
        async getUrl(provider: string) {
          return 'https://gateway.sim/' + provider
        },
        async run(request: {
          endpoint: string
          headers?: Record<string, string>
          provider: string
          query: Record<string, unknown>
        }) {
          ops++
          capturedUrls.push(request.provider + '/' + request.endpoint)
          capturedHeaders.push(request.headers ?? {})
          assert.equal('service_tier' in request.query, false)
          return new Response(JSON.stringify({ id: 'resp_run', ok: true }), {
            headers: {
              'content-type': 'application/json',
              'x-codex-turn-state': 'ts_' + seed,
              'x-codex-websocket-max-message-bytes': '1048576',
              'x-reasoning-included': 'true',
            },
            status: 200,
          })
        },
      }
    },
    async run(_model: string, _query: unknown, opts: { extraHeaders?: Record<string, string> }) {
      ops++
      capturedHeaders.push(opts.extraHeaders ?? {})
      return new Response(JSON.stringify({ id: 'msg_1' }), {
        headers: { 'content-type': 'application/json', 'request-id': 'req_' + seed },
        status: 200,
      })
    },
  } as unknown as Parameters<typeof Gateway.create>[0]

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    ops++
    capturedUrls.push(String(input))
    const headers: Record<string, string> = {}
    if (init?.headers) {
      for (const [k, v] of new Headers(init.headers)) headers[k.toLowerCase()] = v
    }
    capturedHeaders.push(headers)
    return new Response(JSON.stringify({ ok: true }), {
      headers: {
        'content-type': 'application/json',
        'x-codex-turn-state': 'ts_stream_' + seed,
        'x-codex-websocket-max-message-bytes': '1048576',
        'x-reasoning-included': 'true',
      },
      status: 200,
    })
  }) as typeof fetch

  try {
    const authority = {
      account_id: 'acc_' + seed,
      session_id: 'sess_' + seed,
      session_name: 'name_' + seed,
    }

    const streamedGw = Gateway.create(mockAi, {
      gateway: 'gw',
      token: 'tok_' + seed,
    })

    const codexBody = JSON.stringify({ input: [{ role: 'user', content: 'hi' }], model: 'gpt-5.4' })
    const codexCompactRes = await streamedGw.fetch(
      new Request('https://egress.internal/model', {
        body: codexBody,
        headers: {
          'x-nanocode-model': JSON.stringify({
            authority,
            endpoint: 'https://api.openai.com/v1/responses/compact',
            headers: [
              ['content-type', 'application/json'],
              ['session-id', 'sess_' + seed],
              ['thread-id', 'thr_' + seed],
              ['x-client-request-id', 'req_' + seed],
              ['x-codex-turn-state', 'state_' + seed],
              ['x-session-affinity', 'aff_' + seed],
              ['x-openai-internal-codex-responses-lite', 'true'],
            ],
            length: codexBody.length,
            origin: 'turn',
            provider: 'codex',
            subagent: false,
            subscription: false,
          }),
        },
        method: 'POST',
      }),
    )
    assert.equal(codexCompactRes.status, 200)
    assert.equal(capturedUrls.at(-1), 'https://gateway.sim/openai/responses/compact')
    const codexHdr = capturedHeaders.at(-1)!
    assert.equal(codexHdr['session-id'], 'sess_' + seed)
    assert.equal(codexHdr['thread-id'], 'thr_' + seed)
    assert.equal(codexHdr['x-client-request-id'], 'req_' + seed)
    assert.equal(codexHdr['x-codex-turn-state'], 'state_' + seed)
    assert.equal(codexHdr['x-session-affinity'], 'aff_' + seed)
    assert.equal(codexHdr['x-openai-internal-codex-responses-lite'], 'true')
    assert.equal(codexCompactRes.headers.get('x-codex-turn-state'), 'ts_stream_' + seed)
    assert.equal(codexCompactRes.headers.get('x-reasoning-included'), 'true')
    assert.equal(codexCompactRes.headers.get('x-codex-websocket-max-message-bytes'), '1048576')

    const claudeBody = JSON.stringify({ messages: [], model: 'claude-opus-5-5' })
    const claudeCountRes = await streamedGw.fetch(
      new Request('https://egress.internal/model', {
        body: claudeBody,
        headers: {
          'x-nanocode-model': JSON.stringify({
            authority,
            endpoint: 'https://api.anthropic.com/v1/messages/count_tokens',
            headers: [
              ['content-type', 'application/json'],
              ['anthropic-beta', 'interleaved-thinking-2025-05-14'],
              ['anthropic-beta', 'context-management-2025-06-27'],
            ],
            length: claudeBody.length,
            origin: 'turn',
            provider: 'claude',
            subagent: false,
            subscription: false,
          }),
        },
        method: 'POST',
      }),
    )
    assert.equal(claudeCountRes.status, 200)
    assert.equal(capturedUrls.at(-1), 'https://gateway.sim/anthropic/v1/messages/count_tokens')
    assert.equal(
      capturedHeaders.at(-1)!['anthropic-beta'],
      'interleaved-thinking-2025-05-14, context-management-2025-06-27',
    )

    const fallbackGw = Gateway.create(mockAi, {
      gateway: 'gw',
      serviceTier: 'priority',
    })
    const fallbackRes = await fallbackGw.fetch(
      new Request('https://egress.internal/model', {
        body: codexBody,
        headers: {
          'x-nanocode-model': JSON.stringify({
            authority,
            endpoint: 'https://api.openai.com/v1/responses/compact',
            headers: [
              ['content-type', 'application/json'],
              ['session-id', 'sess_run_' + seed],
            ],
            length: codexBody.length,
            origin: 'turn',
            provider: 'codex',
            subagent: false,
            subscription: false,
          }),
        },
        method: 'POST',
      }),
    )
    assert.equal(fallbackRes.status, 200)
    assert.equal(capturedUrls.at(-1), 'openai/responses/compact')
    assert.equal(fallbackRes.headers.get('x-codex-turn-state'), 'ts_' + seed)
  } finally {
    globalThis.fetch = originalFetch
  }

  if (seed % 32 === 1) {
    const secret = 's'.repeat(32) + seed
    let attempt = 0
    const rejectFirst = rng() >= 0
    const upstream = http.createServer()
    const wss = new WebSocketServer({ noServer: true })
    upstream.on('upgrade', (req, sock, head) => {
      attempt++
      if (rejectFirst && attempt === 1) {
        sock.end(
          'HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\nretry-after: 1\r\ncontent-length: 16\r\nconnection: close\r\n\r\n{"error":"auth"}',
        )
        return
      }
      wss.once('headers', (hdrs) => {
        hdrs.push('x-codex-turn-state: relay_state_' + seed)
        hdrs.push('x-codex-websocket-max-message-bytes: 2097152')
      })
      wss.handleUpgrade(req, sock, head, (ws) => {
        ws.on('message', (msg) => ws.send(msg))
      })
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const upstreamPort = (upstream.address() as AddressInfo).port
    const relay = Relay.create({
      secret,
      upstream: 'http://127.0.0.1:' + upstreamPort,
    })
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve))
    const relayPort = (relay.address() as AddressInfo).port

    try {
      ops++
      const firstStatus = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket('ws://127.0.0.1:' + relayPort + '/backend-api/codex/responses', {
          headers: { 'x-nanocode-relay-secret': secret },
        })
        ws.once('unexpected-response', (_req, res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        ws.once('open', () => {
          ws.close()
          resolve(101)
        })
        ws.once('error', reject)
      })
      assert.equal(firstStatus, 401)

      ops++
      const upgradeInfo = await new Promise<{ maxBytes: string; state: string }>(
        (resolve, reject) => {
          const ws = new WebSocket('ws://127.0.0.1:' + relayPort + '/backend-api/codex/responses', {
            headers: { 'x-nanocode-relay-secret': secret },
          })
          ws.once('upgrade', (res) => {
            const state = String(res.headers['x-codex-turn-state'] ?? '')
            const maxBytes = String(res.headers['x-codex-websocket-max-message-bytes'] ?? '')
            ws.terminate()
            resolve({ maxBytes, state })
          })
          ws.once('error', reject)
        },
      )
      assert.equal(upgradeInfo.state, 'relay_state_' + seed)
      assert.equal(upgradeInfo.maxBytes, '2097152')
    } finally {
      wss.close()
      relay.closeAllConnections()
      upstream.closeAllConnections()
      await new Promise<void>((resolve) => relay.close(() => resolve()))
      await new Promise<void>((resolve) => upstream.close(() => resolve()))
    }
  }

  return {
    invariants: [
      'gateway preserves codex session/thread/turn-state/affinity/lite headers and response metadata',
      'gateway joins repeated anthropic-beta headers and routes count_tokens and responses/compact accurately',
      'relay preserves upstream WS 401 status for OAuth refresh and forwards 101 handshake headers',
    ],
    ops,
  }
}
