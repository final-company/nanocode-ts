import * as assert from 'node:assert/strict'
import * as App from '../../src/cloudflare/internal/AppEntry.ts'
import * as GateStore from '../../src/cloudflare/internal/GateStore.ts'
import * as Lease from '../../src/cloudflare/internal/Lease.ts'
import * as WorkerRunner from '../../src/cloudflare/internal/WorkerRunner.ts'
import {
  Rng,
  SimDurableObjectState,
  actorContext,
  createExecutionContext,
  runInWorkerActor,
  runtimeRegistry,
  wrapDoActor,
} from './sim.ts'

export type SeamResult = { ops: number; invariants: string[]; digest?: string }

function baseEnv(
  doMap: Map<string, { state: SimDurableObjectState; instance: unknown }>,
  AgentSessionClass: new (ctx: unknown, env: unknown) => unknown,
  selfFetch?: (request: Request, env: App.Env) => Promise<Response>,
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
  if (selfFetch) {
    env.SELF = {
      fetch(input: RequestInfo | URL, init?: RequestInit) {
        const request = input instanceof Request ? input : new Request(input, init)
        return runInWorkerActor(() => selfFetch(request, env as unknown as App.Env))
      },
    }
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
        const instance = wrapDoActor(new AgentSessionClass(state, env) as object)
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
  const fresh = wrapDoActor(new AgentSessionClass(entry.state, env) as object)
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
        if (actorContext.getStore() === 'do') runtimeRegistry.doModelFetches++
        return Response.json({ ok: true })
      },
    }),
  })
  const appB = App.create({
    authenticate: async () => 'acct-1',
    egress: () => ({
      async fetch() {
        if (actorContext.getStore() === 'do') runtimeRegistry.doModelFetches++
        return Response.json({ ok: true })
      },
    }),
  })

  const envA = baseEnv(
    doMap,
    appA.AgentSession as unknown as new (ctx: unknown, env: unknown) => unknown,
    (request, env) => appA.fetch(request, env),
  )
  const envB = { ...envA, SESSIONS: envA.SESSIONS } as App.Env
  const sessionName = 'sess-' + seed
  const doKey = JSON.stringify(['acct-1', sessionName])
  const committedIds: string[] = []
  let maxEpochSeen = 0
  let alarmRacesVerified = 0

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
      const mode =
        i === 0
          ? 'alarm-race'
          : rng.pick([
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
        assert.ok(bumped.epoch > maxEpochSeen, 'fresh begin() must strictly advance lease epoch')
        maxEpochSeen = bumped.epoch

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
        const readEpoch = (): number => {
          const entry = doMap.get(doKey)
          if (!entry) return 0
          try {
            const row = entry.state.sqlStorage
              .exec<{ value: string }>("SELECT value FROM metadata WHERE key = 'runner_epoch'")
              .toArray()[0]
            return row ? Number(row.value) : 0
          } catch {
            return 0
          }
        }
        let epochBeforeAlarm = 0
        let epochAfterAlarm = 0
        let staleRejections = 0
        const origSqlTx = stub.sqlTransaction.bind(stub)
        stub.sqlTransaction = async (txReq: Lease.transaction.Request) => {
          const out = await origSqlTx(txReq)
          if (out.kind === 'stale') staleRejections++
          return out
        }
        let alarmFired = false
        runtimeRegistry.faults.onBeforeTurnComplete = async () => {
          if (!alarmFired) {
            alarmFired = true
            epochBeforeAlarm = readEpoch()
            await stub.alarm()
            epochAfterAlarm = readEpoch()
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
          assert.equal(alarmFired, true, 'alarm-race hook did not fire')
          assert.ok(
            epochAfterAlarm > epochBeforeAlarm,
            'alarm() failed to fence lease epoch: before=' +
              epochBeforeAlarm +
              ' after=' +
              epochAfterAlarm,
          )
          assert.ok(
            staleRejections >= 1,
            'raced runner was not fenced with StaleLeaseError after alarm() took lease!',
          )
          maxEpochSeen = Math.max(maxEpochSeen, epochAfterAlarm)
          alarmRacesVerified++
          committedIds.push(reqId)
        } finally {
          stub.sqlTransaction = origSqlTx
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

    // Exact-once completion ledger invariant: zero split-brain duplicate completions in SQLite
    assert.ok(alarmRacesVerified >= 1, 'expected at least one verified alarm lease-epoch race')
    const sql = doMap.get(doKey)!.state.sqlStorage
    for (const id of committedIds) {
      const gateCompletes = sql
        .exec<{ payload: string }>('SELECT payload FROM mws_gate WHERE request_id = ?', id)
        .toArray()
        .filter((r) => r.payload.includes('"kind":"complete"'))
      assert.equal(
        gateCompletes.length,
        1,
        'split-brain mws_gate completion count for ' + id + ': ' + gateCompletes.length,
      )
      const eventCompletes = sql
        .exec<{ event: string }>('SELECT event FROM dst_events WHERE request_id = ?', id)
        .toArray()
        .filter((r) => r.event.includes('"type":"turn.completed"'))
      assert.equal(
        eventCompletes.length,
        1,
        'split-brain dst_events completion count for ' + id + ': ' + eventCompletes.length,
      )
    }
    // 4f824fc serves finished GET /turns/:id from savedTurnReport without opening a runtime;
    // exercise a cold subagents read so openReadOnlyRuntime + dispose are always verified.
    const coldSubagentsRes = await appA.fetch(
      new Request('https://test.local/sessions/' + sessionName + '/subagents', {
        method: 'GET',
      }),
      envA,
    )
    assert.equal(
      coldSubagentsRes.status,
      200,
      'cold subagents read failed: ' + coldSubagentsRes.status,
    )
    ops++
    assert.ok(
      runtimeRegistry.readOnlyOpens > 0,
      'expected openReadOnlyRuntime to be exercised during post-restart reads',
    )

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

    // Competing WorkerRunners sharing one GateStore without pre-turn tip() RPC:
    // runner1 warms session -> runner2 fences epoch -> runner1 detects fenced append,
    // evicts, reopens, and completes turn 3 cleanly. Also verify /idle + single-RPC resume.
    const runner1 = WorkerRunner.create({
      authenticate: () => 'acct-1',
      egress: () => ({
        async fetch() {
          return Response.json({ ok: true })
        },
      }),
      idleMs: 60_000,
      maxWarmSessions: 2,
      wasm: {} as unknown as WebAssembly.Module,
    })
    const runner2 = WorkerRunner.create({
      authenticate: () => 'acct-1',
      egress: () => ({
        async fetch() {
          return Response.json({ ok: true })
        },
      }),
      idleMs: 60_000,
      maxWarmSessions: 2,
      wasm: {} as unknown as WebAssembly.Module,
    })
    const wrSess = 'wr-race-' + seed
    const wrPost = (r: ReturnType<typeof WorkerRunner.create>, reqId: string, prompt: string) =>
      r.fetch(
        new Request('https://wr.local/sessions/' + wrSess + '/turns', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt, request_id: reqId }),
        }),
        wrEnv,
      )
    const r1t1 = await wrPost(runner1, 'r1t1-' + seed, 'turn one')
    assert.equal(r1t1.status, 200)
    assert.equal(((await r1t1.json()) as { status: string }).status, 'completed')

    // Uncontested warm turn on runner1: verify zero extra tip() RPCs (mock does 2 appends: submit+drive).
    const gsEntry = gateMap.get('acct-1\0' + wrSess)
    assert.ok(gsEntry, 'gate store entry must exist')
    const origTip = gsEntry.inst.tip.bind(gsEntry.inst)
    let warmTipCalls = 0
    gsEntry.inst.tip = (s) => {
      warmTipCalls++
      return origTip(s)
    }
    const rpcsBeforeWarm = gsEntry.inst.stats().rpc_calls
    const r1t2 = await wrPost(runner1, 'r1t2-' + seed, 'turn two warm')
    assert.equal(r1t2.status, 200)
    assert.equal(((await r1t2.json()) as { status: string }).status, 'completed')
    gsEntry.inst.tip = origTip
    const rpcsWarmDelta = gsEntry.inst.stats().rpc_calls - rpcsBeforeWarm
    assert.equal(warmTipCalls, 0, 'warm turn must make 0 tip() RPCs, got ' + warmTipCalls)
    assert.ok(rpcsWarmDelta <= 2, 'warm turn must take <= 2 DO RPCs in mock, got ' + rpcsWarmDelta)

    // runner2 takes over session (bumps epoch), then runner1 runs again and self-heals on fence.
    const r2t3 = await wrPost(runner2, 'r2t3-' + seed, 'turn three fenced')
    assert.equal(r2t3.status, 200)
    assert.equal(((await r2t3.json()) as { status: string }).status, 'completed')

    const r1t4 = await wrPost(runner1, 'r1t4-' + seed, 'turn four recover after fence')
    assert.equal(r1t4.status, 200)
    assert.equal(((await r1t4.json()) as { status: string }).status, 'completed')

    // Idle eviction via /idle + cold resume on runner2.
    const idleRes = await runner1.fetch(
      new Request('https://wr.local/sessions/' + wrSess + '/idle', { method: 'POST' }),
      wrEnv,
    )
    assert.equal(idleRes.status, 200)
    await runner2.evict()
    const r2t5 = await wrPost(runner2, 'r2t5-' + seed, 'turn five cold resume')
    assert.equal(r2t5.status, 200)
    assert.equal(((await r2t5.json()) as { status: string }).status, 'completed')
    await runner1.evict()
    await runner2.evict()
    ops += 6

    // Gap 5: Lease-safe alarm() during a long streaming turn (> 2x RECOVERY_DELAY_MS).
    // Heartbeat keeps lease alive so alarm() re-arms instead of stealing epoch.
    if (seed % 25 === 0) {
      const longName = 'long-stream-' + seed
      const longKey = JSON.stringify(['acct-1', longName])
      const longEnv = { ...envA, RECOVERY_DELAY_MS: '60' }
      const origHook = runtimeRegistry.faults.onBeforeTurnComplete
      runtimeRegistry.faults.onBeforeTurnComplete = async () => {
        await new Promise((resolve) => setTimeout(resolve, 120))
      }
      let alarmFired = 0
      let epochBefore = 0
      let epochAfter = 0
      try {
        const longCtx = createExecutionContext(false)
        const turnPromise = appA.fetch(
          new Request('https://app.local/sessions/' + longName + '/turns', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ prompt: 'long streaming turn', request_id: 'ls-' + seed }),
          }),
          longEnv,
          longCtx,
        )
        // Fire DO alarm twice mid-turn after the heartbeat interval (30ms) has fired.
        await new Promise((resolve) => setTimeout(resolve, 55))
        const longEntry = doMap.get(longKey)!
        assert.ok(longEntry, 'long-stream DO entry must exist')
        const longStub = (
          envA.SESSIONS as unknown as {
            idFromName(n: string): unknown
            get(id: unknown): { alarm(): Promise<void> }
          }
        ).get((envA.SESSIONS as unknown as { idFromName(n: string): unknown }).idFromName(longKey))
        epochBefore = Number(
          longEntry.state.storage.sql
            .exec("SELECT value FROM metadata WHERE key = 'runner_epoch'")
            .toArray()[0]?.value ?? 0,
        )
        await longStub.alarm()
        alarmFired++
        await new Promise((resolve) => setTimeout(resolve, 40))
        await longStub.alarm()
        alarmFired++
        const longRes = await turnPromise
        assert.equal(longRes.status, 202)
        await longCtx.flush()
        epochAfter = Number(
          longEntry.state.storage.sql
            .exec("SELECT value FROM metadata WHERE key = 'runner_epoch'")
            .toArray()[0]?.value ?? 0,
        )
      } finally {
        runtimeRegistry.faults.onBeforeTurnComplete = origHook
      }
      assert.ok(alarmFired >= 2, 'alarm must have fired during long turn')
      assert.equal(
        epochAfter,
        epochBefore,
        'alarm() stole lease during active heartbeated turn: ' + epochBefore + ' -> ' + epochAfter,
      )
      await appA.deleteSession(longEnv, { account: 'acct-1', name: longName })
      ops += 2
    }

    // Subclass overriding published() observes events automatically (isWatched === true) and
    // cross-isolate POST /warm + GET /turns/:id must not steal an active background turn's lease.
    if (seed % 25 === 1) {
      const obsName = 'obs-idle-' + seed
      const obsKey = JSON.stringify(['acct-1', obsName])
      const observedEvents: Array<{ seq: number; event: unknown }> = []
      const BaseSession = appA.AgentSession as unknown as new (
        ctx: unknown,
        env: unknown,
      ) => {
        published(scope: string, events: unknown[], bytes: number[]): void
      }
      class ObservedAgentSession extends BaseSession {
        override published(
          _scope: string,
          events: Array<{ seq: number; event: unknown }>,
          _bytes: number[],
        ) {
          observedEvents.push(...events)
        }
      }
      const obsDoMap = new Map<string, { state: SimDurableObjectState; instance: unknown }>()
      const obsEnvA = baseEnv(
        obsDoMap,
        ObservedAgentSession,
        (request, env) => appA.fetch(request, env),
        { RECOVERY_DELAY_MS: '500' },
      )
      const obsEnvB = { ...obsEnvA, SESSIONS: obsEnvA.SESSIONS } as App.Env
      const origHook = runtimeRegistry.faults.onBeforeTurnComplete
      let releaseTurn!: () => void
      const turnGate = new Promise<void>((resolve) => {
        releaseTurn = resolve
      })
      let turnEntered!: () => void
      const turnStarted = new Promise<void>((resolve) => {
        turnEntered = resolve
      })
      runtimeRegistry.faults.onBeforeTurnComplete = async () => {
        turnEntered()
        await turnGate
      }
      const bgCtx = createExecutionContext(false)
      try {
        const reqId = 'obs-' + seed
        const postRes = await appA.fetch(
          new Request('https://app.local/sessions/' + obsName + '/turns', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ prompt: 'observed background turn', request_id: reqId }),
          }),
          obsEnvA,
          bgCtx,
        )
        assert.equal(postRes.status, 202)
        await turnStarted

        const obsEntry = obsDoMap.get(obsKey)!
        assert.ok(obsEntry, 'observed session DO must exist')
        const epochBefore = Number(
          obsEntry.state.storage.sql
            .exec("SELECT value FROM metadata WHERE key = 'runner_epoch'")
            .toArray()[0]?.value ?? 0,
        )

        // Cross-isolate POST /warm and GET /turns/:id must NOT steal the active lease.
        const warmRes = await appB.fetch(
          new Request('https://app.local/sessions/' + obsName + '/warm', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          }),
          obsEnvB,
        )
        assert.equal(warmRes.status, 204, 'warm during active turn must return 204')

        const pollRes = await appB.fetch(
          new Request('https://app.local/sessions/' + obsName + '/turns/' + reqId),
          obsEnvB,
        )
        assert.equal(pollRes.status, 200)
        const pollBody = (await pollRes.json()) as { status: string }
        assert.equal(pollBody.status, 'queued')

        const epochDuring = Number(
          obsEntry.state.storage.sql
            .exec("SELECT value FROM metadata WHERE key = 'runner_epoch'")
            .toArray()[0]?.value ?? 0,
        )
        assert.equal(
          epochDuring,
          epochBefore,
          'cross-isolate warm/poll stole active lease: ' + epochBefore + ' -> ' + epochDuring,
        )

        releaseTurn()
        await bgCtx.flush()
        assert.ok(
          observedEvents.length > 0,
          'subclass overriding published() must receive delivered events before turn finishes',
        )
      } finally {
        releaseTurn()
        await bgCtx.flush()
        runtimeRegistry.faults.onBeforeTurnComplete = origHook
        await appA.deleteSession(obsEnvA, { account: 'acct-1', name: obsName })
        for (const e of obsDoMap.values()) e.state.close()
      }
      ops += 4
    }
    for (const e of gateMap.values()) e.state.close()
    gateState.close()

    await appA.deleteSession(envA, { account: 'acct-1', name: sessionName })
    await appB.deleteSession(envB, { account: 'acct-1', name: sessionName })
    assert.equal(
      runtimeRegistry.liveCount,
      0,
      'leaked runtimes in seam1: ' + runtimeRegistry.liveCount,
    )
    // Zero-WASM-in-DO alarm() recovery via SELF with ctx.waitUntil(202), safety re-arm on
    // cancelled Worker ctx, forged ticket rejection (403), and strict error when env.SELF is absent.
    if (seed % 20 === 0) {
      const selfName = 'self-alarm-' + seed
      const selfKey = JSON.stringify(['acct-1', selfName])
      const selfDoMap = new Map<string, { state: SimDurableObjectState; instance: unknown }>()
      let selfCtx = createExecutionContext(true)
      let selfDispatches = 0
      const selfEnv = baseEnv(
        selfDoMap,
        appA.AgentSession as unknown as new (ctx: unknown, env: unknown) => unknown,
        async (request, env) => {
          selfDispatches++
          return appA.fetch(request, env, selfCtx as unknown as ExecutionContext)
        },
        { RECOVERY_DELAY_MS: '500' },
      )
      try {
        // Forged /recover without valid ticket must be rejected with 403.
        const forged = await appA.fetch(
          new Request('https://nanocode.internal/sessions/' + selfName + '/recover', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-nanocode-self-ticket': 'forged' },
            body: JSON.stringify({ object: 'do:' + selfKey }),
          }),
          selfEnv,
        )
        assert.equal(forged.status, 403)

        // Enqueue a turn whose waitUntil is cancelled (simulating Worker crash after 202).
        const crashCtx = createExecutionContext(true)
        const postRes = await appA.fetch(
          new Request('https://test.local/sessions/' + selfName + '/turns', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ prompt: 'recover via SELF', request_id: 'self-rec-' + seed }),
          }),
          selfEnv,
          crashCtx as unknown as ExecutionContext,
        )
        assert.equal(postRes.status, 202)
        const selfStub = (
          selfEnv.SESSIONS as unknown as {
            idFromName(n: string): unknown
            get(id: unknown): { alarm(): Promise<void> }
          }
        ).get(
          (selfEnv.SESSIONS as unknown as { idFromName(n: string): unknown }).idFromName(selfKey),
        )

        // First alarm dispatches to SELF, whose ctx is cancelled -> safety alarm must remain armed!
        await selfStub.alarm()
        assert.equal(selfDispatches, 1)
        const selfEntry = selfDoMap.get(selfKey)!
        assert.ok(
          (await selfEntry.state.storage.getAlarm()) !== null,
          'safety alarm must remain armed when SELF recovery waitUntil is cancelled',
        )

        // Second alarm dispatches to SELF with a healthy ctx -> 202 + waitUntil completes recovery.
        selfCtx = createExecutionContext(false)
        await selfStub.alarm()
        assert.equal(selfDispatches, 2)
        await selfCtx.flush()

        const readRes = await appA.fetch(
          new Request('https://test.local/sessions/' + selfName + '/turns/self-rec-' + seed),
          selfEnv,
        )
        assert.equal(readRes.status, 200)
        assert.equal(((await readRes.json()) as { status: string }).status, 'completed')

        // Missing env.SELF must throw explicitly (never fall back to in-DO WASM!).
        const noSelfDoMap = new Map<string, { state: SimDurableObjectState; instance: unknown }>()
        const noSelfEnv = baseEnv(
          noSelfDoMap,
          appA.AgentSession as unknown as new (ctx: unknown, env: unknown) => unknown,
        )
        const noSelfCrash = createExecutionContext(true)
        await appA.fetch(
          new Request('https://test.local/sessions/noself-' + seed + '/turns', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ prompt: 'no self', request_id: 'ns-' + seed }),
          }),
          noSelfEnv,
          noSelfCrash as unknown as ExecutionContext,
        )
        const noSelfStub = (
          noSelfEnv.SESSIONS as unknown as {
            idFromName(n: string): unknown
            get(id: unknown): { alarm(): Promise<void> }
          }
        ).get(
          (noSelfEnv.SESSIONS as unknown as { idFromName(n: string): unknown }).idFromName(
            JSON.stringify(['acct-1', 'noself-' + seed]),
          ),
        )
        await assert.rejects(() => noSelfStub.alarm(), /requires env.SELF/)
        for (const e of noSelfDoMap.values()) e.state.close()
      } finally {
        await appA.deleteSession(selfEnv, { account: 'acct-1', name: selfName })
        for (const e of selfDoMap.values()) e.state.close()
      }
      ops += 4
    }

    assert.equal(runtimeRegistry.concurrentDrives, 0, 'concurrent drives on same runtime')
    assert.equal(runtimeRegistry.useAfterDisposes, 0, 'use after dispose detected')
    assert.equal(runtimeRegistry.disposedWhileInUse, 0, 'runtime disposed while in use')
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
    for (const entry of doMap.values()) entry.state.close()
  }

  return {
    ops,
    digest:
      'turns=' +
      committedIds.length +
      ',alarmRaces=' +
      alarmRacesVerified +
      ',maxEpoch=' +
      maxEpochSeen +
      ',ro=' +
      runtimeRegistry.readOnlyOpens,
    invariants: [
      'strict lease epoch monotonicity & stale-write rejection',
      'alarm() lease-epoch fencing & exact-once completion ledger (zero split-brain writes)',
      'non-streaming 202 StaleLeaseError recovery & driven.retry reopen',
      'exact crash/restart/alarm durability parity',
      'zero leaked runtimes, zero concurrent drives, zero use-after-dispose',
      'zero WASM instantiations and zero model fetches inside Durable Objects (alarm/watch via SELF)',
    ],
  }
}
