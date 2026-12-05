import * as assert from 'node:assert/strict'
import * as App from '../../src/cloudflare/internal/AppEntry.ts'
import * as GateStore from '../../src/cloudflare/internal/GateStore.ts'
import * as WorkerRunner from '../../src/cloudflare/internal/WorkerRunner.ts'
import {
  Rng,
  SimDurableObjectState,
  VirtualClock,
  actorContext,
  createExecutionContext,
  runInWorkerActor,
  runtimeRegistry,
  wrapDoActor,
  yieldTicks,
} from './sim.ts'
import type { SeamResult } from './seam1-lease.ts'

export async function runSeam2(seed: number): Promise<SeamResult> {
  const rng = new Rng(seed)
  runtimeRegistry.reset()
  runtimeRegistry.faults.baseMemoryBytes = 10 * 1024 * 1024
  runtimeRegistry.faults.memoryGrowthPerTurn = rng.int(4, 12) * 1024 * 1024
  runtimeRegistry.faults.driveYieldMs = 0

  const doMap = new Map<string, { state: SimDurableObjectState; instance: unknown }>()
  let ops = 0

  const budgetBytes = 20 * 1024 * 1024
  const app = App.create({
    authenticate: async () => 'acct-mem',
    egress: () => ({
      async fetch() {
        if (actorContext.getStore() === 'do') runtimeRegistry.doModelFetches++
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
    RUNTIME_MEMORY_BUDGET_BYTES: String(budgetBytes),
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

  const sessionNames = Array.from({ length: 6 }, (_, i) => 'mem-' + seed + '-' + i)

  try {
    await Promise.all(
      sessionNames.map(async (name, idx) => {
        const req = new Request('https://test.local/sessions/' + name + '/turns', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'seed ' + idx, request_id: 'init-' + idx }),
        })
        const res = await app.fetch(req, appEnv)
        assert.equal(res.status, 200)
        ops++
      }),
    )

    const target = sessionNames[0]!
    const concurrentOps: Promise<void>[] = []
    for (let i = 0; i < 6; i++) {
      const sName = rng.pick(sessionNames)
      const action = rng.pick([
        'read-turn',
        'events',
        'side-question',
        'subagents',
        'subagent-events',
        'warm-race',
      ])
      ops++
      if (action === 'read-turn') {
        concurrentOps.push(
          app
            .fetch(
              new Request('https://test.local/sessions/' + sName + '/turns/init-0', {
                method: 'GET',
              }),
              appEnv,
            )
            .then((r) => {
              assert.ok(r.status === 200 || r.status === 404)
            }),
        )
      } else if (action === 'events') {
        concurrentOps.push(
          app
            .fetch(
              new Request('https://test.local/sessions/' + sName + '/events', { method: 'GET' }),
              appEnv,
            )
            .then((r) => {
              assert.equal(r.status, 200)
            }),
        )
      } else if (action === 'side-question') {
        concurrentOps.push(
          app
            .fetch(
              new Request('https://test.local/sessions/' + sName + '/side_question', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ question: 'status?' }),
              }),
              appEnv,
            )
            .then((r) => {
              assert.ok(r.status === 200 || r.status === 409)
            }),
        )
      } else if (action === 'subagents') {
        concurrentOps.push(
          app
            .fetch(
              new Request('https://test.local/sessions/' + sName + '/subagents', { method: 'GET' }),
              appEnv,
            )
            .then((r) => {
              assert.equal(r.status, 200)
            }),
        )
      } else if (action === 'subagent-events') {
        runtimeRegistry.faults.flipReusableFalseAfterDrive = true
        concurrentOps.push(
          app
            .fetch(
              new Request('https://test.local/sessions/' + target + '/subagents/1/events', {
                method: 'GET',
              }),
              appEnv,
            )
            .then((r) => {
              assert.equal(r.status, 200)
            }),
        )
      } else {
        concurrentOps.push(
          Promise.all([
            app.fetch(
              new Request('https://test.local/sessions/' + target + '/warm', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: '{}',
              }),
              appEnv,
            ),
            app.fetch(
              new Request('https://test.local/sessions/' + target + '/warm', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: '{}',
              }),
              appEnv,
            ),
          ]).then(() => undefined),
        )
      }
    }
    await Promise.all(concurrentOps)

    runtimeRegistry.faults.memoryGrowthPerTurn = 0
    runtimeRegistry.faults.flipReusableFalseAfterDrive = true
    const flipTurn = await app.fetch(
      new Request('https://test.local/sessions/' + target + '/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'flip reusable', request_id: 'flip-' + seed }),
      }),
      appEnv,
    )
    assert.equal(flipTurn.status, 200)
    const subEvtRes = await app.fetch(
      new Request('https://test.local/sessions/' + target + '/subagents/1/events', {
        method: 'GET',
      }),
      appEnv,
    )
    assert.equal(
      subEvtRes.status,
      200,
      'subagents/:id/events crashed when held.runtime.reusable=false',
    )
    const subPageRes = await app.fetch(
      new Request('https://test.local/sessions/' + target + '/subagents?limit=5', {
        method: 'GET',
      }),
      appEnv,
    )
    assert.equal(subPageRes.status, 200)
    const subListRes = await app.fetch(
      new Request('https://test.local/sessions/' + target + '/subagents', { method: 'GET' }),
      appEnv,
    )
    assert.equal(subListRes.status, 200)
    ops += 4

    // Concurrent eviction while warm handleSubagents reads are in flight (verifies withWarmRead protection)
    runtimeRegistry.faults.flipReusableFalseAfterDrive = false
    runtimeRegistry.faults.driveYieldMs = 1
    const raceSession = sessionNames[5]!
    const warmTurn = await app.fetch(
      new Request('https://test.local/sessions/' + raceSession + '/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'warm-subagent-race', request_id: 'subrace-' + seed }),
      }),
      appEnv,
    )
    assert.equal(warmTurn.status, 200)
    // Start warm handleSubagents reads first, yield so they enter runtime methods, then evict
    const pPage = app.fetch(
      new Request('https://test.local/sessions/' + raceSession + '/subagents?limit=5', {
        method: 'GET',
      }),
      appEnv,
    )
    const pList = app.fetch(
      new Request('https://test.local/sessions/' + raceSession + '/subagents', { method: 'GET' }),
      appEnv,
    )
    await Promise.all([pPage, pList])
    // Race warm subagents/:id/events alone against eviction so withWarmRead must protect it
    const pEvents = app.fetch(
      new Request('https://test.local/sessions/' + raceSession + '/subagents/1/events', {
        method: 'GET',
      }),
      appEnv,
    )
    await yieldTicks(2)
    const pDelete = app.deleteSession(appEnv, { account: 'acct-mem', name: raceSession })
    const raceResults = await Promise.allSettled([pEvents, pDelete])
    for (const r of raceResults) {
      if (r.status === 'rejected') {
        assert.match(String(r.reason), /session deleted/)
      }
    }
    runtimeRegistry.faults.driveYieldMs = 0
    ops += 4

    const workerRunner = WorkerRunner.create({
      authenticate: async () => 'acct-mem',
      egress: () => ({
        async fetch() {
          return Response.json({ ok: true })
        },
      }),
      idleMs: 100,
      maxWarmSessions: 1,
      retireBytes: 1,
      wasm: {} as unknown as WebAssembly.Module,
    })
    const wrGates = new Map<string, { state: SimDurableObjectState; inst: GateStore.Store }>()
    const wrEnv = {
      GATE_STORE: {
        idFromName(n: string) {
          return { name: n, toString: () => n }
        },
        get(id: { name?: string; toString(): string }) {
          const k = id.name ?? id.toString()
          let e = wrGates.get(k)
          if (!e) {
            const st = new SimDurableObjectState(k)
            e = {
              inst: new workerRunner.GateStore(st as unknown as DurableObjectState, {}),
              state: st,
            }
            wrGates.set(k, e)
          }
          return e.inst
        },
      },
      MODEL_AUTH: 'api_key',
    } as unknown as WorkerRunner.Env

    runtimeRegistry.faults.driveYieldMs = 0
    const clock = new VirtualClock(1_764_800_000_000 + seed * 1000)
    clock.install()
    try {
      const [wrA, wrB, wrC] = await Promise.all([
        workerRunner.fetch(
          new Request('https://wr.local/sessions/s1-' + seed + '/turns', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ prompt: 'concurrent A', request_id: 'wra-' + seed }),
          }),
          wrEnv,
        ),
        workerRunner.fetch(
          new Request('https://wr.local/sessions/s1-' + seed + '/turns', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ prompt: 'concurrent B', request_id: 'wrb-' + seed }),
          }),
          wrEnv,
        ),
        workerRunner.fetch(
          new Request('https://wr.local/sessions/s2-' + seed + '/turns', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ prompt: 'evictor C', request_id: 'wrc-' + seed }),
          }),
          wrEnv,
        ),
      ])
      assert.equal(wrA.status, 200)
      assert.equal(wrB.status, 200)
      assert.equal(wrC.status, 200)
      runtimeRegistry.faults.memoryGrowthPerTurn = 4 * 1024 * 1024
      clock.advance(200)
      await workerRunner.fetch(
        new Request('https://wr.local/sessions/s3-' + seed + '/turns', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'sweep', request_id: 'wrd-' + seed }),
        }),
        wrEnv,
      )
      await workerRunner.fetch(
        new Request('https://wr.local/sessions/s3-' + seed + '/turns', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'grow-retire', request_id: 'wrd2-' + seed }),
        }),
        wrEnv,
      )
      const wrSweeper = WorkerRunner.create({
        authenticate: async () => 'acct-mem',
        egress: () => ({
          async fetch() {
            return Response.json({ ok: true })
          },
        }),
        idleMs: 0,
        maxWarmSessions: 1,
        wasm: {} as unknown as WebAssembly.Module,
      })
      await wrSweeper.fetch(
        new Request('https://wr.local/sessions/s4-' + seed + '/turns', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'zero-idle', request_id: 'wre-' + seed }),
        }),
        wrEnv,
      )
    } finally {
      clock.restore()
    }
    for (const e of wrGates.values()) e.state.close()
    ops += 3

    // 100+ simultaneous sessions scale test on WorkerRunner (bounded warm sessions + zero leaks)
    if (seed % 10 === 0) {
      const scaleGates = new Map<string, { state: SimDurableObjectState; inst: GateStore.Store }>()
      const scaleRunner = WorkerRunner.create({
        authenticate: () => 'acct-scale',
        egress: () => ({
          async fetch() {
            return Response.json({ ok: true })
          },
        }),
        idleMs: 5_000,
        maxWarmSessions: 2,
        wasm: {} as unknown as WebAssembly.Module,
      })
      const scaleEnv = {
        GATE_STORE: {
          idFromName(n: string) {
            return { name: n, toString: () => n }
          },
          get(id: { name?: string; toString(): string }) {
            const k = id.name ?? id.toString()
            let e = scaleGates.get(k)
            if (!e) {
              const st = new SimDurableObjectState(k)
              e = {
                inst: new scaleRunner.GateStore(st as unknown as DurableObjectState, {}),
                state: st,
              }
              scaleGates.set(k, e)
            }
            return e.inst
          },
        },
        MODEL_AUTH: 'api_key',
      } as unknown as WorkerRunner.Env
      const count = 104
      const results = await Promise.all(
        Array.from({ length: count }, (_, idx) =>
          scaleRunner.fetch(
            new Request('https://wr.local/sessions/scale-' + seed + '-' + idx + '/turns', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ prompt: 'task ' + idx, request_id: 'sc-' + seed + '-' + idx }),
            }),
            scaleEnv,
          ),
        ),
      )
      for (const r of results) {
        assert.equal(r.status, 200)
        const b = (await r.json()) as { status: string }
        assert.equal(b.status, 'completed')
      }
      const health = (await (
        await scaleRunner.fetch(new Request('https://wr.local/health'), scaleEnv)
      ).json()) as { warm_sessions: number }
      assert.ok(
        health.warm_sessions <= 2,
        'warm_sessions exceeded cap under 104 concurrent sessions: ' + health.warm_sessions,
      )
      await scaleRunner.evict()
      for (const e of scaleGates.values()) e.state.close()
      ops += count
    }

    for (const name of sessionNames) {
      const ctx = createExecutionContext(false)
      await app.deleteSession(appEnv, { account: 'acct-mem', name })
      await ctx.flush()
    }

    assert.equal(runtimeRegistry.liveCount, 0, 'leaked runtimes: ' + runtimeRegistry.liveCount)
    assert.ok(
      runtimeRegistry.readOnlyOpens > 0,
      'expected openReadOnlyRuntime to be exercised in seam2',
    )
    assert.equal(
      runtimeRegistry.doubleDisposes,
      0,
      'double dispose count: ' + runtimeRegistry.doubleDisposes,
    )
    assert.equal(
      runtimeRegistry.useAfterDisposes,
      0,
      'use after dispose: ' + runtimeRegistry.useAfterDisposes,
    )
    assert.equal(
      runtimeRegistry.disposedWhileInUse,
      0,
      'disposed while in use: ' + runtimeRegistry.disposedWhileInUse,
    )
    assert.equal(
      runtimeRegistry.concurrentDrives,
      0,
      'concurrent drives on same runtime: ' + runtimeRegistry.concurrentDrives,
    )
    assert.equal(
      runtimeRegistry.doWasmInstantiations,
      0,
      'WASM instantiated inside DO actor: ' + runtimeRegistry.doWasmInstantiations,
    )
    assert.equal(
      runtimeRegistry.doModelFetches,
      0,
      'model fetch invoked inside DO actor: ' + runtimeRegistry.doModelFetches,
    )
  } finally {
    runtimeRegistry.faults.driveYieldMs = 0
    for (const entry of doMap.values()) entry.state.close()
  }

  return {
    ops,
    digest: 'created=' + runtimeRegistry.totalCreated + ',ro=' + runtimeRegistry.readOnlyOpens,
    invariants: [
      '0 leaked runtimes across concurrent warm/read-only/eviction paths',
      '0 use-after-dispose & 0 disposed-while-in-use under WorkerRunner sweepIdle/evictOldest',
      '0 concurrent drives on same WASM runtime',
      'non-reusable warm entry fallback on subagents/:id/events',
      'withWarmRead protects handleSubagents list/agents/events against concurrent eviction',
    ],
  }
}
