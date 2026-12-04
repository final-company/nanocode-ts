import * as assert from 'node:assert/strict'
import * as App from '../../src/cloudflare/App.ts'
import * as GateStore from '../../src/cloudflare/internal/GateStore.ts'
import * as Lease from '../../src/cloudflare/internal/Lease.ts'
import * as WorkerRunner from '../../src/cloudflare/internal/WorkerRunner.ts'
import { Rng, SimDurableObjectState, createExecutionContext, runtimeRegistry } from './sim.ts'

export type SeamResult = { ops: number; invariants: string[] }

function baseEnv(
  doMap: Map<string, { state: SimDurableObjectState; instance: unknown }>,
  AgentSessionClass: new (ctx: unknown, env: unknown) => unknown,
  overrides: Record<string, string> = {},
): App.Env {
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
    ...overrides,
  }
  env.SESSIONS = {
    idFromName(name: string) {
      return { name, toString: () => 'do:' + name }
    },
    get(id: { name?: string; toString(): string }) {
      const key = id.name ?? id.toString()
      let entry = doMap.get(key)
      if (!entry) {
        const state = new SimDurableObjectState(key)
        const instance = new AgentSessionClass(state, env)
        entry = { instance, state }
        doMap.set(key, entry)
      }
      return entry.instance
    },
  }
  return env as unknown as App.Env
}

function restartDO(
  doMap: Map<string, { state: SimDurableObjectState; instance: unknown }>,
  key: string,
  AgentSessionClass: new (ctx: unknown, env: unknown) => unknown,
  env: App.Env,
): unknown {
  const entry = doMap.get(key)
  if (!entry) return undefined
  const fresh = new AgentSessionClass(entry.state, env)
  entry.instance = fresh
  return fresh
}

export async function runSeam1(seed: number): Promise<SeamResult> {
  const rng = new Rng(seed)
  runtimeRegistry.reset()
  const doMap = new Map<string, { state: SimDurableObjectState; instance: unknown }>()
  let ops = 0

  const appA = App.create({
    authenticate: async () => 'acct-1',
    egress: () => ({
      async fetch() {
        return Response.json({ ok: true })
      },
    }),
  })
  const appB = App.create({
    authenticate: async () => 'acct-1',
    egress: () => ({
      async fetch() {
        return Response.json({ ok: true })
      },
    }),
  })

  const envA = baseEnv(
    doMap,
    appA.AgentSession as unknown as new (ctx: unknown, env: unknown) => unknown,
  )
  const envB = { ...envA, SESSIONS: envA.SESSIONS } as App.Env
  const sessionName = 'sess-' + seed
  const doKey = JSON.stringify(['acct-1', sessionName])
  const committedIds: string[] = []
  let maxEpochSeen = 0

  const getStub = () =>
    (envA.SESSIONS as unknown as { idFromName(n: string): unknown; get(id: unknown): App.Env }).get(
      (envA.SESSIONS as unknown as { idFromName(n: string): unknown }).idFromName(doKey),
    ) as unknown as {
      alarm(): Promise<void>
      begin(req: Lease.BeginRequest): Promise<Lease.Begun>
      sqlTransaction(req: Lease.transaction.Request): Promise<Lease.transaction.ReturnType>
    }

  try {
    const turnCount = rng.int(4, 8)
    for (let i = 0; i < turnCount; i++) {
      const reqId = 'req-' + seed + '-' + i
      const mode = rng.pick([
        'sync-202',
        'sync-202-stale',
        'sync-no-ctx',
        'reopen-retry',
        'file-race',
        'alarm-race',
        'do-restart',
      ])
      ops++

      if (mode === 'sync-202') {
        const ctx = createExecutionContext(rng.bool(0.25))
        const req = new Request('https://test.local/sessions/' + sessionName + '/turns', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'hello ' + i, request_id: reqId }),
        })
        const res = await appA.fetch(req, envA, ctx as unknown as ExecutionContext)
        assert.ok(res.status === 200 || res.status === 202, 'expected 200/202, got ' + res.status)
        if (ctx.cancelled) {
          const stub = getStub()
          await stub.alarm()
        } else {
          await ctx.flush()
        }
        committedIds.push(reqId)
      } else if (mode === 'sync-202-stale') {
        const stub = getStub()
        const bumped = await stub.begin({ scope: 'owner' })
        assert.equal(bumped.kind, 'leased')
        assert.ok(bumped.epoch >= maxEpochSeen, 'lease epoch regressed')
        maxEpochSeen = Math.max(maxEpochSeen, bumped.epoch)

        const staleTx = await stub.sqlTransaction({
          access: 'write',
          database: 'store',
          epoch: bumped.epoch - 1,
          label: 'stale-check',
          statements: [['SELECT 1']],
        })
        assert.equal(staleTx.kind, 'stale', 'stale epoch write must be rejected')

        const ctx = createExecutionContext(false)
        const req = new Request('https://test.local/sessions/' + sessionName + '/turns', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'after stale ' + i, request_id: reqId }),
        })
        const res = await appA.fetch(req, envA, ctx as unknown as ExecutionContext)
        assert.ok(
          res.status === 200 || res.status === 202,
          'stale warm session on 202 path must recover cleanly, got ' + res.status,
        )
        await ctx.flush()
        committedIds.push(reqId)
      } else if (mode === 'reopen-retry') {
        runtimeRegistry.faults.failNextDriveRetry = true
        const req = new Request('https://test.local/sessions/' + sessionName + '/turns', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'reopen ' + i, request_id: reqId }),
        })
        const res = await appA.fetch(req, envA)
        assert.equal(res.status, 200, 'driven.retry (turn requires reopen) must recover cleanly')
        committedIds.push(reqId)
      } else if (mode === 'file-race') {
        const epochBefore = await getStub().begin({
          reuse_epoch: maxEpochSeen || undefined,
          scope: 'owner',
        })
        if (epochBefore.kind === 'leased') maxEpochSeen = Math.max(maxEpochSeen, epochBefore.epoch)

        const upload = new Request(
          'https://test.local/sessions/' + sessionName + '/files?name=note-' + i + '.txt&replace=1',
          {
            method: 'POST',
            body: 'file-payload-' + i,
          },
        )
        const upRes = await appA.fetch(upload, envA)
        assert.equal(upRes.status, 200, 'file upload failed with ' + upRes.status)

        const ctx = createExecutionContext(false)
        const turnReq = new Request('https://test.local/sessions/' + sessionName + '/turns', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'after file ' + i, request_id: reqId }),
        })
        const turnRes = await appA.fetch(turnReq, envA, ctx as unknown as ExecutionContext)
        assert.ok(turnRes.status === 200 || turnRes.status === 202)
        await ctx.flush()
        committedIds.push(reqId)
      } else if (mode === 'alarm-race') {
        const stub = getStub()
        let alarmFired = false
        runtimeRegistry.faults.onBeforeTurnComplete = async () => {
          if (!alarmFired) {
            alarmFired = true
            await stub.alarm()
          }
        }
        try {
          const req = new Request('https://test.local/sessions/' + sessionName + '/turns', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ prompt: 'alarm race ' + i, request_id: reqId }),
          })
          const res = await appB.fetch(req, envB)
          assert.equal(res.status, 200, 'alarm-raced turn should recover via retry')
          committedIds.push(reqId)
        } finally {
          runtimeRegistry.faults.onBeforeTurnComplete = undefined
        }
      } else if (mode === 'do-restart') {
        restartDO(
          doMap,
          doKey,
          appA.AgentSession as unknown as new (ctx: unknown, env: unknown) => unknown,
          envA,
        )
        const req = new Request('https://test.local/sessions/' + sessionName + '/turns', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'post restart ' + i, request_id: reqId }),
        })
        const res = await appA.fetch(req, envA)
        assert.equal(res.status, 200)
        committedIds.push(reqId)
      } else {
        const req = new Request('https://test.local/sessions/' + sessionName + '/turns', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'plain ' + i, request_id: reqId }),
        })
        const res = await appA.fetch(req, envA)
        assert.equal(res.status, 200)
        committedIds.push(reqId)
      }
    }

    assert.ok(doMap.has(doKey), 'expected session DO in doMap for ' + doKey)
    restartDO(
      doMap,
      doKey,
      appA.AgentSession as unknown as new (ctx: unknown, env: unknown) => unknown,
      envA,
    )
    const doEntry = doMap.get(doKey)
    for (let guard = 0; guard < 10; guard++) {
      await getStub().alarm()
      if (!doEntry || doEntry.state.alarmAt === null) break
      await new Promise((resolve) => setImmediate(resolve))
    }

    for (const id of committedIds) {
      const readRes = await appA.fetch(
        new Request('https://test.local/sessions/' + sessionName + '/turns/' + id, {
          method: 'GET',
        }),
        envA,
      )
      assert.equal(readRes.status, 200, 'committed turn ' + id + ' missing after crash/reopen')
      const body = (await readRes.json()) as { status: string }
      assert.equal(body.status, 'completed', 'turn ' + id + ' status=' + body.status)
      ops++
    }

    const gateState = new SimDurableObjectState('gate-' + seed)
    const { GateStore: GateDO } = GateStore.create()
    const gateInstance = new GateDO(gateState as unknown as DurableObjectState, {})
    const session = { id: 'gs-' + seed, key: BigInt(seed) }
    const opened = await gateInstance.open(session)
    let head = opened.claimed
    const r1 = await gateInstance.append({
      chunks: new Uint8Array(0),
      compaction: false,
      epoch: head.epoch,
      gate: new TextEncoder().encode(JSON.stringify({ kind: 'step', n: 1 })),
      head,
      seq: head.last + 1,
      session,
    })
    assert.equal(r1.status, 'committed')
    if (r1.status === 'committed') head = r1.head
    const staleAppend = await gateInstance.append({
      chunks: new Uint8Array(0),
      compaction: false,
      epoch: head.epoch - 1,
      gate: new TextEncoder().encode(JSON.stringify({ kind: 'stale', n: 2 })),
      head,
      seq: head.last + 1,
      session,
    })
    assert.notEqual(staleAppend.status, 'committed', 'GateStore accepted stale generation')
    ops += 2

    const runner = WorkerRunner.create({
      authenticate: async () => 'acct-1',
      egress: () => ({
        async fetch() {
          return Response.json({ ok: true })
        },
      }),
      idleMs: 0,
      maxWarmSessions: 2,
      wasm: {} as unknown as WebAssembly.Module,
    })
    const gateMap = new Map<string, { state: SimDurableObjectState; inst: GateStore.Store }>()
    const wrEnv = {
      GATE_STORE: {
        idFromName(n: string) {
          return { name: n, toString: () => n }
        },
        get(id: { name?: string; toString(): string }) {
          const k = id.name ?? id.toString()
          let e = gateMap.get(k)
          if (!e) {
            const st = new SimDurableObjectState(k)
            e = { inst: new runner.GateStore(st as unknown as DurableObjectState, {}), state: st }
            gateMap.set(k, e)
          }
          return e.inst
        },
      },
      MODEL_AUTH: 'api_key',
    } as unknown as WorkerRunner.Env
    const wrRes = await runner.fetch(
      new Request('https://wr.local/sessions/wr-' + seed + '/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'worker runner check', request_id: 'wr-' + seed }),
      }),
      wrEnv,
    )
    assert.equal(wrRes.status, 200)
    const wrBody = (await wrRes.json()) as { status: string }
    assert.equal(wrBody.status, 'completed')
    for (const e of gateMap.values()) e.state.close()
    gateState.close()

    await appA.deleteSession(envA, { account: 'acct-1', name: sessionName })
    await appB.deleteSession(envB, { account: 'acct-1', name: sessionName })
    assert.equal(
      runtimeRegistry.liveCount,
      0,
      'leaked runtimes in seam1: ' + runtimeRegistry.liveCount,
    )
    assert.equal(runtimeRegistry.concurrentDrives, 0, 'concurrent drives on same runtime')
    assert.equal(runtimeRegistry.useAfterDisposes, 0, 'use after dispose detected')
    assert.equal(runtimeRegistry.disposedWhileInUse, 0, 'runtime disposed while in use')
  } finally {
    for (const entry of doMap.values()) entry.state.close()
  }

  return {
    ops,
    invariants: [
      'strict lease epoch monotonicity & stale-write rejection',
      'non-streaming 202 StaleLeaseError recovery & driven.retry reopen',
      'exact crash/restart/alarm durability parity',
      'zero leaked runtimes, zero concurrent drives, zero use-after-dispose',
    ],
  }
}
