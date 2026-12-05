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
    stormGen++
    return Response.json({
      access_token: fakeJwt('storm-' + stormGen, 3600),
      refresh_token: 'storm-ref-' + stormGen,
      expires_in: 3600,
    })
  }
  const storm1 = ChatGpt.create(stormStore, { key: 'plans:storm:codex', fetch: stormFetch })
  const storm2 = ChatGpt.create(stormStore, { key: 'plans:storm:codex', fetch: stormFetch })

  // 1. Same-instance 5-way 401 refresh storm MUST coalesce to exactly 1 OAuth call via singleFlight
  await Promise.all([
    storm1.recover(1),
    storm1.recover(1),
    storm1.recover(1),
    storm1.recover(1),
    storm1.recover(1),
  ])
  assert.equal(
    stormRefreshes,
    1,
    'singleFlight failed to coalesce 5 concurrent 401 refreshes: calls=' + stormRefreshes,
  )
  const afterFirstStorm = await storm1.credential()
  assert.equal(afterFirstStorm.generation, 2, 'expected exact generation 2 after first storm')
  assert.equal((await stormStore.load('plans:storm:codex')).revision, 2)

  // 2. Stale 401 rejection for already-superseded generation MUST be a no-op (0 OAuth calls)
  await storm1.recover(1)
  assert.equal(stormRefreshes, 1, 'stale generation rejection triggered redundant OAuth refresh')
  assert.equal((await storm1.credential()).generation, 2)

  // 3. Cross-instance concurrent race on shared store: CAS fencing converges to exact generation 3
  await Promise.all([storm1.recover(2), storm2.recover(2)])
  const finalCred1 = await storm1.credential()
  const finalCred2 = await storm2.credential()
  assert.equal(finalCred1.generation, 3, 'cross-instance CAS race failed to converge at gen 3')
  assert.equal(finalCred2.generation, 3)
  assert.equal((await stormStore.load('plans:storm:codex')).revision, 3)
  assert.ok(
    stormRefreshes >= 2 && stormRefreshes <= 3,
    'unexpected refresh count ' + stormRefreshes,
  )
  ops += 8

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
  const origFetch = globalThis.fetch
  let pvDigest = ''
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

    // Seed a Vault-sealed Codex credential into PlanVault SQLite to exercise REAL PlanVault CAS & 401 refresh
    const codexKey = 'plans:owner:codex'
    const sealCodex = (gen: number, tok: string, refTok: string) =>
      vault.seal(
        JSON.stringify({
          credential: {
            access_token: tok,
            refresh_token: refTok,
            account_id: 'pv-acct',
            expires_at: now + 3_600_000,
            generation: gen,
            fedramp: false,
          },
        }),
        { context: codexKey },
      )
    const tokV1 = fakeJwt('pv-v1-' + seed, 3600)
    pvState.sqlStorage.exec(
      'INSERT OR REPLACE INTO plan_records (key, revision, payload) VALUES (?, ?, ?)',
      codexKey,
      1,
      await sealCodex(1, tokV1, 'pv-ref-1'),
    )
    const inj1 = await pv.inject('codex')
    assert.equal(inj1.generation, '1')
    assert.equal(inj1.headers.authorization, 'Bearer ' + tokV1)

    // CAS test A: competing revision bump (gen 1 -> gen 2) mid-refresh MUST fence stale PlanVault.compareAndSwap
    const winnerTokV2 = fakeJwt('pv-winner-v2-' + seed, 3600)
    const staleTokV2 = fakeJwt('pv-stale-v2-' + seed, 3600)
    let pvFetchMode: 'cas-newer-gen' | 'cas-same-gen' | 'storm' = 'cas-newer-gen'
    let pvRefreshCalls = 0
    globalThis.fetch = (async () => {
      pvRefreshCalls++
      await new Promise((resolve) => setImmediate(resolve))
      if (pvFetchMode === 'cas-newer-gen') {
        // Competing writer commits revision=2, generation=2 while pv.rejected(1) is in flight
        pvState.sqlStorage.exec(
          'UPDATE plan_records SET revision = ?, payload = ? WHERE key = ?',
          2,
          await sealCodex(2, winnerTokV2, 'pv-ref-winner-2'),
          codexKey,
        )
        return Response.json({
          access_token: staleTokV2,
          refresh_token: 'pv-ref-stale-2',
          expires_in: 3600,
        })
      }
      if (pvFetchMode === 'cas-same-gen') {
        // Competing writer bumps revision=2 -> 3 with SAME generation=2; stale CAS must fail with ContendedError
        pvState.sqlStorage.exec(
          'UPDATE plan_records SET revision = ?, payload = ? WHERE key = ?',
          3,
          await sealCodex(2, winnerTokV2, 'pv-ref-winner-2b'),
          codexKey,
        )
        return Response.json({
          access_token: fakeJwt('pv-should-not-commit-' + seed, 3600),
          refresh_token: 'pv-ref-nope',
          expires_in: 3600,
        })
      }
      return Response.json({
        access_token: fakeJwt('pv-storm-v3-' + seed, 3600),
        refresh_token: 'pv-ref-3',
        expires_in: 3600,
      })
    }) as typeof fetch

    await pv.rejected('codex', { generation: '1' })
    const afterCasA = await pv.inject('codex')
    assert.equal(
      afterCasA.headers.authorization,
      'Bearer ' + winnerTokV2,
      'PlanVault CAS failed: stale writer overwrote competing revision!',
    )
    assert.equal(afterCasA.generation, '2')
    const rowAfterCasA = pvState.sqlStorage
      .exec<{ revision: number; payload: string }>(
        'SELECT revision, payload FROM plan_records WHERE key = ?',
        codexKey,
      )
      .toArray()[0]!
    assert.equal(rowAfterCasA.revision, 2, 'PlanVault CAS mutated revision despite conflict')
    assert.match(rowAfterCasA.payload, /^v1\./)

    // CAS test B: competing revision bump with same generation MUST reject with ContendedError
    pvFetchMode = 'cas-same-gen'
    await assert.rejects(
      pv.rejected('codex', { generation: '2' }),
      /contended/i,
      'PlanVault CAS silently committed despite revision conflict!',
    )
    const afterCasB = await pv.inject('codex')
    assert.equal(afterCasB.headers.authorization, 'Bearer ' + winnerTokV2)
    assert.equal(afterCasB.generation, '2')

    // Concurrent 5-way 401 refresh storm THROUGH PlanVault: exactly 1 refresh, exact generation 3
    pvFetchMode = 'storm'
    pvRefreshCalls = 0
    await Promise.all([
      pv.rejected('codex', { generation: '2' }),
      pv.rejected('codex', { generation: '2' }),
      pv.rejected('codex', { generation: '2' }),
      pv.rejected('codex', { generation: '2' }),
      pv.rejected('codex', { generation: '2' }),
    ])
    assert.equal(
      pvRefreshCalls,
      1,
      'PlanVault concurrent 401 refresh storm failed to coalesce via singleFlight: calls=' +
        pvRefreshCalls,
    )
    const afterPvStorm = await pv.inject('codex')
    assert.equal(afterPvStorm.generation, '3')
    // Stale generation rejection after commit MUST perform 0 refreshes
    await pv.rejected('codex', { generation: '2' })
    assert.equal(pvRefreshCalls, 1, 'PlanVault stale generation triggered redundant refresh')
    const rowAfterStorm = pvState.sqlStorage
      .exec<{ revision: number; payload: string }>(
        'SELECT revision, payload FROM plan_records WHERE key = ?',
        codexKey,
      )
      .toArray()[0]!
    assert.equal(rowAfterStorm.revision, 4)
    assert.match(rowAfterStorm.payload, /^v1\./)
    pvDigest = 'pvRev=' + rowAfterStorm.revision + ',stormCalls=' + stormRefreshes
    ops += 12
  } finally {
    globalThis.fetch = origFetch
    pvState.close()
  }

  const memAccount = Plans.account(Store.memory(), { account: 'u-' + seed })
  assert.equal(await memAccount.signedIn('claude'), false)
  ops++

  return {
    ops,
    digest: pvDigest,
    invariants: [
      'strict multi-tenant singleFlight isolation across Claude, ChatGPT, and Antigravity',
      'corrupted/extra-segment/wrong-IV/wrong-context vault envelopes fail closed with InvalidEnvelopeError',
      'exact singleFlight coalescing (1 refresh per storm) and stale-generation fencing',
      'PlanVault SQLite CAS fencing against competing writers + restart persistence with sealed v1 envelopes',
    ],
  }
}
