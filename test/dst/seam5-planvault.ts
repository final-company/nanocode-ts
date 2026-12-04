import * as assert from 'node:assert/strict'
import * as Antigravity from '../../src/plans/Antigravity.ts'
import * as ChatGpt from '../../src/plans/ChatGpt.ts'
import * as Claude from '../../src/plans/Claude.ts'
import * as Plans from '../../src/plans/Plans.ts'
import * as Store from '../../src/plans/Store.ts'
import * as Vault from '../../src/plans/Vault.ts'
import * as PlanVaultMod from '../../src/plans/cloudflare/PlanVault.ts'
import { Rng, SimDurableObjectState } from './sim.ts'
import type { SeamResult } from './seam1-lease.ts'

function fakeJwt(accountId: string, expOffsetSec = 3600): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({
      'https://api.openai.com/auth': { chatgpt_account_id: accountId },
      exp: Math.floor(Date.now() / 1000) + expOffsetSec,
    }),
  ).toString('base64url')
  return header + '.' + payload + '.sig'
}

export async function runSeam5(seed: number): Promise<SeamResult> {
  const rng = new Rng(seed)
  let ops = 0

  const secret = 'plan-vault-dst-secret-' + String(seed).padStart(16, '0')
  const vault = await Vault.create(secret)
  const otherVault = await Vault.create('other-dst-secret-' + String(seed).padStart(20, '0'))

  const plaintext = JSON.stringify({ token: 'tok-' + seed, secret: rng.id('sec') })
  const env1 = await vault.seal(plaintext, { context: 'plans:owner:claude' })
  assert.equal(await vault.open(env1, { context: 'plans:owner:claude' }), plaintext)
  ops++

  const corruptions = [
    env1 + '.trailing',
    env1 + '.a.b',
    'v2.' + env1.slice(3),
    env1.slice(0, env1.lastIndexOf('.')),
    'v1.' + Buffer.from(rng.bytes(8)).toString('base64url') + '.' + env1.split('.')[2]!,
    'v1.' + Buffer.from(rng.bytes(16)).toString('base64url') + '.' + env1.split('.')[2]!,
    env1.slice(0, -2) + (env1.endsWith('AA') ? 'BB' : 'AA'),
    'not-an-envelope',
  ]
  for (const bad of corruptions) {
    await assert.rejects(
      vault.open(bad, { context: 'plans:owner:claude' }),
      Vault.InvalidEnvelopeError,
      'corrupted envelope must fail closed: ' + bad,
    )
    ops++
  }
  await assert.rejects(
    vault.open(env1, { context: 'plans:other:claude' }),
    Vault.InvalidEnvelopeError,
  )
  await assert.rejects(
    otherVault.open(env1, { context: 'plans:owner:claude' }),
    Vault.InvalidEnvelopeError,
  )
  ops += 2

  const storeA = Store.memory()
  const storeB = Store.memory()
  const now = Date.now()
  const makeClaude = (store: Store.Store, tag: string) =>
    Claude.create(store, {
      key: 'plans:owner:claude',
      async fetch(url, init) {
        const u = String(url)
        await new Promise((resolve) => setImmediate(resolve))
        if (u.includes('profile')) {
          return Response.json({
            account: { uuid: 'acct-' + tag, email: tag + '@example.com' },
            organization: { uuid: 'org-' + tag },
          })
        }
        const body = JSON.parse(String(init.body ?? '{}')) as { grant_type?: string }
        if (body.grant_type === 'authorization_code') {
          return Response.json({
            access_token: 'init-' + tag + '-' + seed,
            refresh_token: 'ref-' + tag,
            expires_in: 3600,
            scope: 'user:profile user:inference',
            token_type: 'bearer',
          })
        }
        return Response.json({
          access_token: 'fresh-' + tag + '-' + seed,
          refresh_token: 'ref2-' + tag,
          expires_in: 3600,
          scope: 'user:profile user:inference',
          token_type: 'bearer',
        })
      },
    })
  const claudeA = makeClaude(storeA, 'A')
  const claudeB = makeClaude(storeB, 'B')
  const startA = await claudeA.start()
  const startB = await claudeB.start()
  const stateA = new URL(startA.authorization_url).searchParams.get('state')!
  const stateB = new URL(startB.authorization_url).searchParams.get('state')!
  await claudeA.complete('codeA#' + stateA)
  await claudeB.complete('codeB#' + stateB)
  await claudeA.reject('Bearer init-A-' + seed)
  await claudeB.reject('Bearer init-B-' + seed)

  const [authA, authB] = await Promise.all([claudeA.authorization(), claudeB.authorization()])
  assert.equal(
    authA.headers.authorization,
    'Bearer fresh-A-' + seed,
    'singleFlight isolation failed: store A received ' + authA.headers.authorization,
  )
  assert.equal(
    authB.headers.authorization,
    'Bearer fresh-B-' + seed,
    'singleFlight isolation failed: store B received ' + authB.headers.authorization,
  )
  ops += 2

  const cgStoreA = Store.memory()
  const cgStoreB = Store.memory()
  const initCg = (acct: string) =>
    JSON.stringify({
      credential: {
        access_token: fakeJwt(acct, -10),
        refresh_token: 'cg-ref-' + acct,
        account_id: acct,
        expires_at: now - 1000,
        generation: 1,
      },
      pending: null,
    })
  await cgStoreA.compareAndSwap('plans:owner:codex', { revision: 0, payload: initCg('cg-A') })
  await cgStoreB.compareAndSwap('plans:owner:codex', { revision: 0, payload: initCg('cg-B') })

  let cgRefreshCallsA = 0
  let cgRefreshCallsB = 0
  const makeCgFetch = (acct: string, bump: () => void) => async () => {
    bump()
    await new Promise((resolve) => setImmediate(resolve))
    return Response.json({
      access_token: fakeJwt(acct + '-fresh', 3600),
      refresh_token: 'cg-ref2-' + acct,
      expires_in: 3600,
    })
  }
  const cgA = ChatGpt.create(cgStoreA, {
    key: 'plans:owner:codex',
    fetch: makeCgFetch('cg-A', () => cgRefreshCallsA++),
  })
  const cgB = ChatGpt.create(cgStoreB, {
    key: 'plans:owner:codex',
    fetch: makeCgFetch('cg-B', () => cgRefreshCallsB++),
  })

  const [credA, credB] = await Promise.all([cgA.credential(), cgB.credential()])
  assert.equal(credA.generation, 2, 'ChatGPT tenant A missed refresh due to singleFlight collision')
  assert.equal(credB.generation, 2, 'ChatGPT tenant B missed refresh due to singleFlight collision')
  assert.equal(cgRefreshCallsA, 1)
  assert.equal(cgRefreshCallsB, 1)
  ops += 2

  const stormStore = Store.memory()
  await stormStore.compareAndSwap('plans:storm:codex', {
    revision: 0,
    payload: initCg('storm'),
  })
  let stormRefreshes = 0
  let stormGen = 1
  const stormFetch = async () => {
    stormRefreshes++
    await new Promise((resolve) => setImmediate(resolve))
    if (rng.bool(0.2) && stormRefreshes === 1) {
      return new Response('temporary 502', { status: 502 })
    }
    stormGen++
    return Response.json({
      access_token: fakeJwt('storm-' + stormGen, 3600),
      refresh_token: 'storm-ref-' + stormGen,
      expires_in: 3600,
    })
  }
  const storm1 = ChatGpt.create(stormStore, { key: 'plans:storm:codex', fetch: stormFetch })
  const storm2 = ChatGpt.create(stormStore, { key: 'plans:storm:codex', fetch: stormFetch })

  const results = await Promise.allSettled([
    storm1.recover(1),
    storm1.recover(1),
    storm1.recover(1),
    storm2.recover(1),
    storm2.recover(1),
  ])
  const succeeded = results.filter((r) => r.status === 'fulfilled')
  if (succeeded.length === 0) {
    await storm1.recover(1)
  }
  const finalCred = await storm1.credential()
  assert.ok(finalCred.generation >= 2, 'storm failed to advance generation')
  assert.ok((await stormStore.load('plans:storm:codex')).revision >= 2)
  ops += 5

  const agStoreA = Store.memory()
  const agStoreB = Store.memory()
  const initAg = (tag: string) =>
    JSON.stringify({
      kind: 'Ready',
      generation: 1,
      project: 'proj-' + tag,
      token: { access: 'ag-old-' + tag, refresh: 'ag-ref-' + tag, expires_at: now - 1000 },
    })
  await agStoreA.compareAndSwap('plans:owner:antigravity', { revision: 0, payload: initAg('A') })
  await agStoreB.compareAndSwap('plans:owner:antigravity', { revision: 0, payload: initAg('B') })
  const makeAg = (store: Store.Store, tag: string) =>
    Antigravity.create(store, {
      key: 'plans:owner:antigravity',
      client: { client_id: 'cid', client_secret: 'csec' },
      async fetch() {
        await new Promise((resolve) => setImmediate(resolve))
        return Response.json({
          access_token: 'ag-fresh-' + tag + '-' + seed,
          expires_in: 3600,
        })
      },
    })
  const agA = makeAg(agStoreA, 'A')
  const agB = makeAg(agStoreB, 'B')
  const [agCredA, agCredB] = await Promise.all([agA.credential(), agB.credential()])
  assert.equal(agCredA.access_token, 'ag-fresh-A-' + seed)
  assert.equal(agCredB.access_token, 'ag-fresh-B-' + seed)
  ops += 2

  const pvState = new SimDurableObjectState('pv-' + seed)
  try {
    const pvEnv: PlanVaultMod.Env = { PLAN_SECRET: secret }
    let pv = new PlanVaultMod.PlanVault(pvState as unknown as DurableObjectState, pvEnv)
    const st0 = await pv.status()
    assert.equal(st0.claude.state, 'signed_out')
    const started = await pv.signIn({ provider: 'claude' })
    assert.ok(
      started.authorization_url.includes('claude.ai') ||
        started.authorization_url.includes('claude.com'),
    )

    pv = new PlanVaultMod.PlanVault(pvState as unknown as DurableObjectState, pvEnv)
    const stAfterRestart = await pv.status()
    assert.equal(stAfterRestart.claude.state, 'pending')
    const rawRows = pvState.sqlStorage
      .exec<{ revision: number; payload: string }>('SELECT revision, payload FROM plan_records')
      .toArray()
    assert.ok(rawRows.length >= 1, 'PlanVault did not persist sign-in state to SQLite')
    assert.match(rawRows[0]!.payload, /^v1./, 'PlanVault stored unsealed payload!')
    ops += 3
  } finally {
    pvState.close()
  }

  const memAccount = Plans.account(Store.memory(), { account: 'u-' + seed })
  assert.equal(await memAccount.signedIn('claude'), false)
  ops++

  return {
    ops,
    invariants: [
      'strict multi-tenant singleFlight isolation across Claude, ChatGPT, and Antigravity',
      'corrupted/extra-segment/wrong-IV/wrong-context vault envelopes fail closed with InvalidEnvelopeError',
      'CAS race & concurrent 401 refresh storm monotonicity',
      'PlanVault DO restart persistence with sealed v1 envelopes only',
    ],
  }
}
