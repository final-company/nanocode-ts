import * as assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import * as AgentRuntime from '../src/AgentRuntime.ts'
import { Bash, Node } from '../src/bash/index.ts'
import * as CloudflareGateway from '../src/cloudflare/Gateway.ts'
import * as Files from '../src/internal/Files.ts'
import * as CloudflareMachinesEgress from '../src/machines/cloudflare/Egress.ts'
import * as Antigravity from '../src/plans/Antigravity.ts'
import * as ChatGpt from '../src/plans/ChatGpt.ts'
import * as Claude from '../src/plans/Claude.ts'
import * as CoreEgress from '../src/plans/Egress.ts'
import type * as Plans from '../src/plans/Plans.ts'
import * as VercelPlanEgress from '../src/plans/vercel/Egress.ts'
import * as VercelApp from '../src/vercel/App.ts'
import * as VercelGateway from '../src/vercel/Gateway.ts'

function uleb(value: number): number[] {
  const out: number[] = []
  let remaining = value >>> 0
  do {
    let byte = remaining & 0x7f
    remaining >>>= 7
    if (remaining !== 0) byte |= 0x80
    out.push(byte)
  } while (remaining !== 0)
  return out
}

function sleb(value: number): number[] {
  const out: number[] = []
  let remaining = value | 0
  let more = true
  while (more) {
    let byte = remaining & 0x7f
    remaining >>= 7
    if ((remaining === 0 && (byte & 0x40) === 0) || (remaining === -1 && (byte & 0x40) !== 0))
      more = false
    else byte |= 0x80
    out.push(byte)
  }
  return out
}

function strBytes(value: string): number[] {
  const encoded = [...new TextEncoder().encode(value)]
  return [...uleb(encoded.length), ...encoded]
}

function section(id: number, body: number[]): number[] {
  return [id, ...uleb(body.length), ...body]
}

function vec(items: number[][]): number[] {
  return [...uleb(items.length), ...items.flat()]
}

function buildDispatchTestWasm(): WebAssembly.Module {
  const i32 = 0x7f
  const types = [
    [0x60, 5, i32, i32, i32, i32, i32, 0],
    [0x60, 2, i32, i32, 0],
    [0x60, 3, i32, i32, i32, 0],
    [0x60, 4, i32, i32, i32, i32, 0],
    [0x60, 0, 0],
    [0x60, 1, i32, 1, i32],
  ]
  const imports = [
    [...strBytes('host'), ...strBytes('dispatch_body'), 0x00, 0],
    [...strBytes('host'), ...strBytes('body_begin'), 0x00, 1],
    [...strBytes('host'), ...strBytes('body_push'), 0x00, 2],
    [...strBytes('host'), ...strBytes('dispatch_pushed'), 0x00, 3],
  ]
  const funcs = [[4], [5]]
  const memories = [[0x00, 1]]
  const exports = [
    [...strBytes('memory'), 0x02, 0],
    [...strBytes('poll'), 0x00, 4],
    [...strBytes('allocate'), 0x00, 5],
  ]
  const i32Const = (n: number) => [0x41, ...sleb(n)]
  const i32Store = (offset: number) => [0x36, 0x02, ...uleb(offset)]
  const call = (index: number) => [0x10, ...uleb(index)]
  const pollBody = [
    0,
    ...i32Const(16),
    ...i32Const(0x04030201),
    ...i32Store(0),
    ...i32Const(1),
    ...i32Const(0),
    ...i32Const(0),
    ...i32Const(16),
    ...i32Const(4),
    ...call(0),
    ...i32Const(16),
    ...i32Const(0x06070809),
    ...i32Store(0),
    ...i32Const(2),
    ...i32Const(0),
    ...i32Const(0),
    ...i32Const(16),
    ...i32Const(4),
    ...call(0),
    ...i32Const(32),
    ...i32Const(0x0e0d0c0b),
    ...i32Store(0),
    ...i32Const(1),
    ...i32Const(4),
    ...call(1),
    ...i32Const(1),
    ...i32Const(32),
    ...i32Const(4),
    ...call(2),
    ...i32Const(3),
    ...i32Const(0),
    ...i32Const(0),
    ...i32Const(1),
    ...call(3),
    ...i32Const(32),
    ...i32Const(0x18171615),
    ...i32Store(0),
    ...i32Const(2),
    ...i32Const(4),
    ...call(1),
    ...i32Const(2),
    ...i32Const(32),
    ...i32Const(4),
    ...call(2),
    ...i32Const(4),
    ...i32Const(0),
    ...i32Const(0),
    ...i32Const(2),
    ...call(3),
    0x0b,
  ]
  const allocateBody = [0, ...i32Const(0), 0x0b]
  const codes = [
    [...uleb(pollBody.length), ...pollBody],
    [...uleb(allocateBody.length), ...allocateBody],
  ]
  const bytes = new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...section(1, vec(types)),
    ...section(2, vec(imports)),
    ...section(3, vec(funcs)),
    ...section(5, vec(memories)),
    ...section(7, vec(exports)),
    ...section(10, vec(codes)),
  ])
  return new WebAssembly.Module(bytes)
}

describe('NANOCODE-TS-001: localEngine buffer isolation', () => {
  test('dispatch_body and dispatch_pushed return independent copies across back-to-back calls', async () => {
    const received = new Map<number, Uint8Array>()
    const engine = await AgentRuntime.localEngine(buildDispatchTestWasm(), {
      cancel() {},
      dispatch(id, _envelope, body) {
        if (body) received.set(id, body)
      },
      panicked() {},
      reply() {},
    })
    engine.enter()
    assert.deepEqual([...(received.get(1) ?? [])], [1, 2, 3, 4])
    assert.deepEqual([...(received.get(2) ?? [])], [9, 8, 7, 6])
    assert.deepEqual([...(received.get(3) ?? [])], [11, 12, 13, 14])
    assert.deepEqual([...(received.get(4) ?? [])], [21, 22, 23, 24])
    engine.close()
  })
})

describe('NC-TS-05: bash playwright stubs exit non-zero for unsupported subcommands', () => {
  test('npx playwright and playwright allow version/install and fail on other subcommands', async () => {
    const bash = await Bash.create({ commands: Node.commands() })
    for (const okCmd of [
      'npx playwright --version',
      'npx playwright -V',
      'npx playwright install',
      'playwright --version',
      'playwright -V',
      'playwright install',
    ]) {
      const res = await bash.exec(okCmd)
      assert.equal(res.exitCode, 0, `${okCmd}: ${res.stderr}`)
    }
    for (const badCmd of ['npx playwright test', 'playwright test', 'playwright codegen']) {
      const res = await bash.exec(badCmd)
      assert.equal(res.exitCode, 1, `${badCmd} should fail`)
      assert.match(res.stderr, /playwright/i)
    }
  })
})

describe('NANOCODE-TS-009: Gateway provider routing and Claude count_tokens', () => {
  test('Cloudflare Gateway rejects antigravity on /model, /warm, and /prime and routes unstreamed count_tokens via gateway.run', async () => {
    const aiRunCalls: unknown[] = []
    const gatewayRunCalls: unknown[] = []
    const mockAi = {
      async run(model: string, input: unknown, options: unknown) {
        aiRunCalls.push({ model, input, options })
        return Response.json({ ok: true })
      },
      gateway() {
        return {
          async run(request: unknown) {
            gatewayRunCalls.push(request)
            return Response.json({ input_tokens: 42 })
          },
        }
      },
    } as unknown as Parameters<typeof CloudflareGateway.create>[0]

    const gw = CloudflareGateway.create(mockAi, { gateway: 'test-gw' })

    const agModel = await gw.fetch(
      new Request('https://egress.internal/model', {
        method: 'POST',
        headers: {
          'x-nanocode-model': JSON.stringify({
            provider: 'antigravity',
            endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon',
            headers: [['content-type', 'application/json']],
          }),
        },
        body: JSON.stringify({ model: 'gemini-4-neon' }),
      }),
    )
    assert.equal(agModel.status, 400)
    assert.match(await agModel.text(), /antigravity/i)

    const agWarm = await gw.fetch(
      new Request('https://egress.internal/warm', {
        method: 'POST',
        headers: {
          'x-nanocode-model': JSON.stringify({
            provider: 'antigravity',
            model: 'gemini-4-neon',
          }),
        },
      }),
    )
    assert.equal(agWarm.status, 400)

    const agPrime = await gw.fetch(
      new Request('https://egress.internal/prime', {
        method: 'POST',
        headers: {
          'x-nanocode-model': JSON.stringify({
            provider: 'antigravity',
            model: 'gemini-4-neon',
          }),
        },
      }),
    )
    assert.equal(agPrime.status, 400)
    assert.equal(aiRunCalls.length, 0)
    assert.equal(gatewayRunCalls.length, 0)

    const countTokens = await gw.fetch(
      new Request('https://egress.internal/model', {
        method: 'POST',
        headers: {
          'x-nanocode-model': JSON.stringify({
            provider: 'claude',
            endpoint: 'https://api.anthropic.com/v1/messages/count_tokens',
            headers: [
              ['content-type', 'application/json'],
              ['anthropic-version', '2023-06-01'],
            ],
          }),
        },
        body: JSON.stringify({ model: 'claude-opus-5-5', messages: [] }),
      }),
    )
    assert.equal(countTokens.status, 200)
    assert.deepEqual(await countTokens.json(), { input_tokens: 42 })
    assert.equal(aiRunCalls.length, 0)
    assert.equal(gatewayRunCalls.length, 1)
    assert.equal(
      (gatewayRunCalls[0] as { provider?: string; endpoint?: string }).provider,
      'anthropic',
    )
    assert.equal(
      (gatewayRunCalls[0] as { provider?: string; endpoint?: string }).endpoint,
      'v1/messages/count_tokens',
    )
    const diag = JSON.parse(countTokens.headers.get('x-nanocode-model-diagnostic') ?? '{}') as {
      transport?: string
    }
    assert.equal(diag.transport, 'gateway')
  })

  test('Vercel Gateway does not misroute antigravity to Anthropic endpoints', async () => {
    const endpoint = VercelGateway.endpoint('antigravity')
    assert.equal(endpoint, 'https://generativelanguage.googleapis.com')
    assert.throws(
      () => VercelGateway.walletEndpoint('antigravity'),
      /does not support the antigravity provider/i,
    )
    const dispatch = VercelGateway.dispatch({ key: 'test-key' })
    await assert.rejects(
      dispatch(
        {
          provider: 'antigravity',
          endpoint,
          headers: [],
          body: new Uint8Array(),
        },
        new AbortController().signal,
      ),
      /not for the AI Gateway/i,
    )
  })
})

describe('NANOCODE-TS-010: Vercel App defaultSelection and effort preservation', () => {
  test('defaultSelection includes maxTokens/serviceTier and POST preserves body.effort without harness/model', async () => {
    const app = VercelApp.create({
      warmDriveMs: 0,
      harnesses: [
        {
          id: 'codex',
          label: 'Codex',
          models: [
            {
              id: 'gpt-6.1-sol',
              label: 'GPT 6.1 Sol',
              effort: 'medium',
              efforts: ['low', 'medium', 'high'],
              maxTokens: 32_768,
              serviceTier: 'priority',
            },
          ],
        },
      ],
    })
    assert.equal(app.defaultSelection.max_tokens, 32_768)
    assert.equal(app.defaultSelection.service_tier, 'priority')

    const startedConfigs: unknown[] = []
    const stop = new Error('captured-config')
    app.agent.sessions.start = (async (arg: { config?: unknown }) => {
      startedConfigs.push(arg.config)
      throw stop
    }) as typeof app.agent.sessions.start

    await assert.rejects(
      app.POST(
        new Request('https://app.example/api/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'hello', effort: 'high' }),
        }),
      ),
      (err) => err === stop,
    )
    const cfg = (startedConfigs[0] as { nanocode?: Record<string, unknown> }).nanocode
    assert.equal(cfg?.thinking, 'high')
    assert.equal(cfg?.max_tokens, 32_768)
    assert.equal(cfg?.service_tier, 'priority')

    const postBad = await app.POST(
      new Request('https://app.example/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hello', effort: 'max' }),
      }),
    )
    assert.equal(postBad.status, 400)
  })
})

describe('NC-TS-02: Cloudflare machines Egress forwards x-codex-exclude headers', () => {
  test('x-codex-exclude and x-codex-exclude-stream-fields are forwarded to wallet', async () => {
    let seenHeaders: [string, string][] = []
    const env = {
      WALLETS: {
        idFromName(name: string) {
          return { name }
        },
        get() {
          return {
            async fetch(request: Request) {
              seenHeaders = JSON.parse(request.headers.get('x-headers') ?? '[]') as [
                string,
                string,
              ][]
              return Response.json({ ok: true })
            },
          }
        },
      },
    } as unknown as Parameters<typeof CloudflareMachinesEgress.create>[0]

    const egress = CloudflareMachinesEgress.create(env)
    const res = await egress.fetch(
      new Request('https://egress.internal/model', {
        method: 'POST',
        headers: {
          'x-nanocode-model': JSON.stringify({
            provider: 'codex',
            authority: { account_id: 'acct-1', session_id: 'sid-1' },
            endpoint: 'https://api.openai.com/v1/responses',
            headers: [
              ['content-type', 'application/json'],
              ['x-codex-exclude', 'reasoning'],
              ['x-codex-exclude-stream-fields', 'usage'],
              ['x-session-affinity', 'aff-1'],
              ['x-codex-turn-state', 'state-1'],
              ['authorization', 'Bearer secret'],
            ],
            subscription: false,
          }),
        },
      }),
    )
    assert.equal(res.status, 200)
    const headerMap = new Map(seenHeaders)
    assert.equal(headerMap.get('x-codex-exclude'), 'reasoning')
    assert.equal(headerMap.get('x-codex-exclude-stream-fields'), 'usage')
    assert.equal(headerMap.get('x-session-affinity'), 'aff-1')
    assert.equal(headerMap.get('x-codex-turn-state'), 'state-1')
    assert.equal(headerMap.has('authorization'), false)
  })
})

describe('NC-TS-03: Vercel plan Egress maps real plan auth errors to HTTP 401', () => {
  test('all plan auth errors return 401 authentication_error and DestinationError returns 403', async () => {
    const authErrors: Error[] = [
      new Claude.LoginRequiredError('claude'),
      new Claude.AccountOnHoldError('claude'),
      new ChatGpt.NotAuthenticatedError('codex'),
      new ChatGpt.LoginRequiredError('codex'),
      new Antigravity.LoginRequiredError('antigravity'),
    ]
    for (const err of authErrors) {
      const fakeAccount = {
        async signedIn() {
          return true
        },
        async inject() {
          throw err
        },
        async rejected() {},
      } as unknown as Plans.Account
      const sub = await VercelPlanEgress.subscription(() => fakeAccount)({
        account: 'acct-1',
        provider: 'claude',
      })
      assert.ok(sub)
      const res = await sub.dispatch(
        {
          provider: 'claude',
          endpoint: 'https://api.anthropic.com/v1/messages?beta=true',
          headers: [],
          body: new Uint8Array([1]),
        },
        new AbortController().signal,
      )
      assert.equal(res.status, 401, `${err.name} returned ${res.status}`)
      const body = (await res.json()) as { error?: { type?: string } }
      assert.equal(body.error?.type, 'authentication_error', err.name)
    }

    const destAccount = {
      async signedIn() {
        return true
      },
      async inject() {
        throw new CoreEgress.DestinationError('https://evil.example')
      },
      async rejected() {},
    } as unknown as Plans.Account
    const destSub = await VercelPlanEgress.subscription(() => destAccount)({
      account: 'acct-1',
      provider: 'claude',
    })
    assert.ok(destSub)
    const forbidden = await destSub.dispatch(
      {
        provider: 'claude',
        endpoint: 'https://api.anthropic.com/v1/messages?beta=true',
        headers: [],
        body: new Uint8Array([1]),
      },
      new AbortController().signal,
    )
    assert.equal(forbidden.status, 403)
    const forbiddenBody = (await forbidden.json()) as { error?: { type?: string } }
    assert.equal(forbiddenBody.error?.type, 'permission_error')
  })
})

describe('NC-TS-10: Files.sniff handles multibyte UTF-8 at 8192-byte boundary', () => {
  test('valid UTF-8 >8192 bytes with multibyte chars straddling 8188 and 8192 sniffs as text/plain', () => {
    for (const char of ['é', '€', '😀']) {
      const charBytes = new TextEncoder().encode(char)
      for (const boundary of [8188, 8192]) {
        const prefixLen = boundary - 1
        const buf = new Uint8Array(prefixLen + charBytes.length + 16)
        buf.fill(0x61)
        buf.set(charBytes, prefixLen)
        assert.equal(
          Files.sniff(buf),
          'text/plain; charset=utf-8',
          `failed for ${char} straddling ${boundary}`,
        )
      }
    }
    const invalid = new Uint8Array(9000)
    invalid.fill(0x61)
    invalid[100] = 0xff
    assert.equal(Files.sniff(invalid), 'application/octet-stream')

    const truncatedExact = new Uint8Array(8192)
    truncatedExact.fill(0x61)
    truncatedExact[8191] = 0xe2
    assert.equal(Files.sniff(truncatedExact), 'application/octet-stream')
  })
})
