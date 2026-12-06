import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Cloudflare from '../../src/plans/cloudflare/Egress.ts'
import * as Egress from '../../src/plans/Egress.ts'
import * as Plans from '../../src/plans/Plans.ts'
import * as Store from '../../src/plans/Store.ts'
import * as VercelEgress from '../../src/plans/vercel/Egress.ts'
import * as VercelGateway from '../../src/vercel/Gateway.ts'
import * as Routes from '../../src/plans/Routes.ts'
import { server } from './fixtures.ts'

function account(): Plans.Account & { rejections: string[]; generation: number } {
  const state = { generation: 1, rejections: [] as string[] }
  return {
    ...state,
    get generation() {
      return state.generation
    },
    get rejections() {
      return state.rejections
    },
    async status() {
      return {
        antigravity: { state: 'signed_out' },
        claude: { state: 'signed_out' },
        codex: { state: 'authenticated', account_id: 'acct', expires_at: null },
      }
    },
    async signedIn(provider) {
      return provider === 'codex'
    },
    async signIn(options) {
      return options.provider === 'codex'
        ? { provider: 'codex', status: { state: 'signed_out' } }
        : { provider: 'claude', authorization_url: 'https://claude.com/x', expires_at: 1 }
    },
    async complete() {
      return { state: 'signed_out' }
    },
    async signOut() {},
    async inject(provider) {
      return provider === 'claude'
        ? {
            headers: {
              authorization: `Bearer claude-${state.generation}`,
              'anthropic-beta': 'oauth-2025-04-20',
            },
            generation: `Bearer claude-${state.generation}`,
          }
        : {
            headers: {
              authorization: `Bearer codex-${state.generation}`,
              'chatgpt-account-id': 'acct',
            },
            generation: String(state.generation),
          }
    },
    async rejected(_provider, options) {
      state.rejections.push(options.generation)
      state.generation++
    },
  }
}

test('only the plan endpoints are destinations', () => {
  assert.equal(
    Egress.destination('claude', 'https://api.anthropic.com/v1/messages?beta=true').hostname,
    'api.anthropic.com',
  )
  assert.equal(
    Egress.destination('codex', 'https://chatgpt.com/backend-api/codex/responses').hostname,
    'chatgpt.com',
  )
  for (const [provider, endpoint] of [
    ['claude', 'https://api.anthropic.com/v1/messages'],
    ['claude', 'https://api.anthropic.com/v1/files?beta=true'],
    ['claude', 'https://evil.example/v1/messages?beta=true'],
    ['codex', 'https://chatgpt.com/backend-api/conversation'],
    ['codex', 'https://api.anthropic.com/v1/messages?beta=true'],
  ] as const)
    assert.throws(() => Egress.destination(provider, endpoint), Egress.DestinationError)
})

test('credentials, cookies and hop-by-hop headers are replaced, and betas merge', () => {
  const headers = Egress.headers(
    [
      ['authorization', 'Bearer agent-chose-this'],
      ['x-api-key', 'sk-agent'],
      ['cookie', 'a=b'],
      ['anthropic-beta', 'interleaved-thinking-2025-05-14'],
      ['anthropic-version', '2023-06-01'],
    ],
    {
      headers: { authorization: 'Bearer plan', 'anthropic-beta': 'oauth-2025-04-20' },
      generation: 'g',
    },
  )
  assert.equal(headers.get('authorization'), 'Bearer plan')
  assert.equal(headers.get('x-api-key'), null)
  assert.equal(headers.get('cookie'), null)
  assert.equal(headers.get('anthropic-beta'), 'interleaved-thinking-2025-05-14,oauth-2025-04-20')
  assert.equal(headers.get('anthropic-version'), '2023-06-01')
})

test('a 401 refreshes the credential and retries the request once', async () => {
  const plans = account()
  let calls = 0
  const fake = server({
    'POST https://api.anthropic.com/v1/messages': ({ headers }) =>
      ++calls === 1
        ? new Response('expired', { status: 401 })
        : Response.json({ ok: headers.get('authorization') }),
  })

  const response = await Egress.send(
    plans,
    {
      provider: 'claude',
      endpoint: 'https://api.anthropic.com/v1/messages?beta=true',
      headers: [],
      body: new Uint8Array([1]),
    },
    { fetch: fake.fetch },
  )
  assert.deepEqual(await response.json(), { ok: 'Bearer claude-2' })
  assert.deepEqual(plans.rejections, ['Bearer claude-1'])
  assert.equal(calls, 2)
})

test('responses whose body fetch decoded drop their content-encoding', async () => {
  const fake = server({
    'POST https://api.anthropic.com/v1/messages': () =>
      new Response('event: ping\n\n', {
        headers: { 'content-encoding': 'gzip', 'content-type': 'text/event-stream' },
      }),
    'POST https://api.anthropic.com/v1/messages/count_tokens': () =>
      new Response('raw', { headers: { 'content-encoding': 'zstd' } }),
  })
  const send = (endpoint: string) =>
    Egress.send(
      account(),
      {
        provider: 'claude',
        endpoint,
        headers: [['accept-encoding', 'zstd']],
        body: new Uint8Array([1]),
      },
      { fetch: fake.fetch },
    )

  const decoded = await send('https://api.anthropic.com/v1/messages?beta=true')
  assert.equal(decoded.headers.get('content-encoding'), null)
  assert.equal(decoded.headers.get('content-type'), 'text/event-stream')
  assert.equal(await decoded.text(), 'event: ping\n\n')
  assert.equal(fake.requests[0]?.headers.get('accept-encoding'), null)

  const undecoded = await send('https://api.anthropic.com/v1/messages/count_tokens?beta=true')
  assert.equal(undecoded.headers.get('content-encoding'), 'zstd')
})

test('the Cloudflare binding sends plan dispatches with the account credential, ChatGPT plans only through a relay, and the rest to the fallback', async () => {
  const plans = account()
  const seen: string[] = []
  const options = {
    plans: (_env: object, name: string) => {
      assert.equal(name, 'visitor-1')
      return plans
    },
    fallback: () => ({ fetch: async () => Response.json({ fallback: true }) }),
  }
  {
    const egress = Cloudflare.binding<object>({
      ...options,
      relay: () => ({
        fetch: async (request) => {
          seen.push(`${request.url} ${request.headers.get('authorization')}`)
          return Response.json({ upstream: true })
        },
      }),
    })({})
    const dispatch = (subscription: boolean) =>
      new Request('https://egress.internal/model', {
        method: 'POST',
        headers: {
          'x-nanocode-model': JSON.stringify({
            provider: 'codex',
            authority: { account_id: 'visitor-1' },
            endpoint: 'https://chatgpt.com/backend-api/codex/responses',
            headers: [['authorization', 'Bearer ']],
            subscription,
          }),
        },
        body: '{}',
      })

    assert.deepEqual(await (await egress.fetch(dispatch(true))).json(), { upstream: true })
    assert.deepEqual(seen, ['https://chatgpt.com/backend-api/codex/responses Bearer codex-1'])
    assert.deepEqual(await (await egress.fetch(dispatch(false))).json(), { fallback: true })
    assert.equal(
      await Cloudflare.subscription({ plans: () => plans })('visitor-1', {}, 'codex'),
      true,
    )
    assert.equal(
      await Cloudflare.subscription({ plans: () => plans })('visitor-1', {}, 'claude'),
      false,
    )

    const unrelayed = Cloudflare.binding<object>(options)({})
    const refused = await unrelayed.fetch(dispatch(true))
    assert.equal(refused.status, 503)
    assert.match(
      ((await refused.json()) as { error: { message: string } }).error.message,
      /relay container/,
    )
    const socket = await unrelayed.fetch(
      new Request('https://egress.internal/socket', {
        headers: {
          'x-nanocode-socket': JSON.stringify({
            provider: 'codex',
            authority: { account_id: 'visitor-1' },
            headers: [],
          }),
        },
      }),
    )
    assert.equal(socket.status, 503)
    assert.equal(seen.length, 1)
  }
})

test('the sign-in routes serve the signed-in account and refuse anonymous requests', async () => {
  const plans = account()
  const handle = (request: Request) =>
    Routes.handle(request, {
      account: (signed) => (signed.headers.get('x-user') ? plans : undefined),
    })

  assert.equal(await handle(new Request('https://app.example/other')), undefined)
  assert.equal((await handle(new Request('https://app.example/plans')))!.status, 401)
  const status = await handle(
    new Request('https://app.example/plans', { headers: { 'x-user': 'a' } }),
  )
  assert.equal(
    ((await status!.json()) as { codex: { state: string } }).codex.state,
    'authenticated',
  )
  const started = await handle(
    new Request('https://app.example/plans/claude/sign-in', {
      method: 'POST',
      headers: { 'x-user': 'a' },
    }),
  )
  assert.equal(
    ((await started!.json()) as { authorization_url: string }).authorization_url,
    'https://claude.com/x',
  )
  assert.equal(
    (await handle(
      new Request('https://app.example/plans/codex', {
        method: 'DELETE',
        headers: { 'x-user': 'a' },
      }),
    ))!.status,
    200,
  )
  assert.equal(
    (await handle(
      new Request('https://app.example/plans/claude/complete', {
        method: 'POST',
        headers: { 'x-user': 'a' },
      }),
    ))!.status,
    400,
  )
})

test('Plans.inject never puts raw Bearer tokens in generation and populates expires_at', async () => {
  let issued = 0
  const fake = server({
    'POST https://platform.claude.com/v1/oauth/token': () => {
      issued++
      return Response.json({
        access_token: `secret-access-${issued}`,
        refresh_token: `secret-refresh-${issued}`,
        expires_in: 3600,
        scope: 'user:profile user:inference',
        token_type: 'Bearer',
        account: { uuid: 'acct-1' },
        organization: { uuid: 'org-1' },
      })
    },
    'GET https://api.anthropic.com/api/oauth/profile': () =>
      Response.json({ account: { uuid: 'acct-1' }, organization: { uuid: 'org-1' } }),
  })
  const acct = Plans.account(Store.memory(), { account: 'owner', fetch: fake.fetch })
  const started = await acct.signIn({ provider: 'claude' })
  assert.equal(started.provider, 'claude')
  const state = new URL(
    (started as { authorization_url: string }).authorization_url,
  ).searchParams.get('state')!
  await acct.complete({ provider: 'claude', code: `code-1#${state}` })
  const injection = await acct.inject('claude')
  assert.equal(injection.generation, '0')
  assert.ok(!injection.generation.includes('secret-access-'))
  assert.equal(typeof injection.expires_at, 'number')
  await acct.rejected('claude', { generation: injection.generation })
  const refreshed = await acct.inject('claude')
  assert.equal(refreshed.generation, '1')
  assert.equal(refreshed.headers.authorization, 'Bearer secret-access-2')
})

test('Vercel plans caches accounts per owner and resolves pi endpoints by model family', () => {
  const resolver = VercelEgress.plans({
    secret: '0123456789abcdef0123456789abcdef',
    store: Store.memory(),
  })
  assert.equal(resolver('acct-a'), resolver('acct-a'))
  assert.notEqual(resolver('acct-a'), resolver('acct-b'))
  assert.match(VercelGateway.planEndpoint('pi', 'claude-sonnet-5-5'), /api\.anthropic\.com/)
  assert.match(VercelGateway.planEndpoint('pi', 'gpt-6.2-sol'), /chatgpt\.com\/backend-api\/codex/)
  assert.match(VercelGateway.endpoint('pi', 'gpt-6.2-sol'), /\/v1$/)
  assert.match(VercelGateway.endpoint('pi', 'claude-sonnet-5-5'), /\/v1\/messages$/)
})
