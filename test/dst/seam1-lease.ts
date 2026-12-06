import * as assert from 'node:assert/strict'
import * as App from '../../src/cloudflare/internal/AppEntry.ts'
import * as Lease from '../../src/cloudflare/internal/Lease.ts'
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
              .exec<{ value: string }>(
                "SELECT json_extract(value, '$.runner_epoch') AS value FROM metadata WHERE key = ''",
              )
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

    // Gap 5: Lease-safe alarm() during a long streaming turn (> 2x RECOVERY_DELAY_MS).
    // Heartbeat keeps lease alive so alarm() re-arms instead of stealing epoch.
    if (seed % 25 === 0) {
      const longName = 'long-stream-' + seed
      const longKey = JSON.stringify(['acct-1', longName])
      const longEnv = { ...envA }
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
            .exec(
              "SELECT json_extract(value, '$.runner_epoch') AS value FROM metadata WHERE key = ''",
            )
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
            .exec(
              "SELECT json_extract(value, '$.runner_epoch') AS value FROM metadata WHERE key = ''",
            )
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
        {},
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
            .exec(
              "SELECT json_extract(value, '$.runner_epoch') AS value FROM metadata WHERE key = ''",
            )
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
            .exec(
              "SELECT json_extract(value, '$.runner_epoch') AS value FROM metadata WHERE key = ''",
            )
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

    await appA.deleteSession(envA, { account: 'acct-1', name: sessionName })
    await appB.deleteSession(envB, { account: 'acct-1', name: sessionName })
    assert.equal(
      runtimeRegistry.liveCount,
      0,
      'leaked runtimes in seam1: ' + runtimeRegistry.liveCount,
    )
    // Zero-WASM-in-DO alarm() recovery via streaming SELF /recover (never relying on 30s
    // post-response ctx.waitUntil), safety re-arm on truncated Worker stream, forged ticket
    // rejection (403), and strict error when env.SELF is absent.
    if (seed % 20 === 0) {
      const selfName = 'self-alarm-' + seed
      const selfKey = JSON.stringify(['acct-1', selfName])
      const selfDoMap = new Map<string, { state: SimDurableObjectState; instance: unknown }>()
      const selfCtx = createExecutionContext(true)
      let selfDispatches = 0
      let fakeNow = Date.now()
      const selfEnv = baseEnv(
        selfDoMap,
        appA.AgentSession as unknown as new (ctx: unknown, env: unknown) => unknown,
        async (request, env) => {
          selfDispatches++
          // First dispatch simulates a Worker isolate dying mid-stream before finishing.
          if (selfDispatches === 1) {
            return new Response(': start\n\n', {
              headers: { 'content-type': 'text/event-stream; charset=utf-8' },
              status: 200,
            })
          }
          // Second dispatch simulates Cloudflare returning 503 Worker exceeded resource limits.
          if (selfDispatches === 2) {
            return new Response('Worker exceeded resource limits', { status: 503 })
          }
          // Third dispatch simulates a transient transport/reset error mid-dispatch.
          if (selfDispatches === 3) {
            throw new Error('connection reset during SELF recovery')
          }
          // Fourth dispatch runs with waitUntil disabled, proving recovery completes over the
          // open streaming HTTP response rather than post-response ctx.waitUntil.
          return appA.fetch(request, env, selfCtx as unknown as ExecutionContext)
        },
        {},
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

        // First alarm dispatches to SELF, whose stream truncates -> safety alarm must remain armed!
        // First verify polling GET /turns/:id with ctx + env.SELF while lease is stale does NOT
        // hijack recovery into a 30s ctx.waitUntil(resumeSession); it must arm the DO recovery
        // alarm for streaming SELF /recover instead.
        let pollWaitUntils = 0
        const pollCtx = {
          passThroughOnException() {},
          waitUntil(_p: Promise<unknown>) {
            pollWaitUntils++
          },
        }
        const stalePollRes = await appB.fetch(
          new Request('https://test.local/sessions/' + selfName + '/turns/self-rec-' + seed),
          selfEnv,
          pollCtx as unknown as ExecutionContext,
        )
        assert.equal(stalePollRes.status, 200)
        assert.equal(
          pollWaitUntils,
          0,
          'GET /turns/:id with env.SELF must delegate stale-lease recovery to DO alarm/SELF, not ctx.waitUntil',
        )
        const armedAlarm = await selfDoMap.get(selfKey)!.state.storage.getAlarm()
        assert.ok(
          armedAlarm !== null,
          'GET /turns/:id with env.SELF must leave DO recovery alarm armed for SELF /recover',
        )
        assert.equal(selfDispatches, 0, 'polling itself must not invoke SELF directly')

        await selfStub.alarm()
        assert.equal(selfDispatches, 1)
        const selfEntry = selfDoMap.get(selfKey)!
        const alarmAfterTruncate = await selfEntry.state.storage.getAlarm()
        assert.ok(
          alarmAfterTruncate !== null && alarmAfterTruncate >= fakeNow,
          'safety alarm must remain armed in the future when SELF recovery stream truncates',
        )

        // Second alarm hits 503 Worker exceeded resource limits -> must NOT throw out of alarm()
        // and must keep a future retry alarm armed.
        await selfStub.alarm()
        assert.equal(selfDispatches, 2)
        const alarmAfter503 = await selfEntry.state.storage.getAlarm()
        assert.ok(
          alarmAfter503 !== null && alarmAfter503 >= fakeNow,
          'alarm() must re-arm cleanly instead of throwing when SELF returns 503',
        )

        // Third alarm hits a transport error -> must NOT throw out of alarm() and must re-arm.
        await selfStub.alarm()
        assert.equal(selfDispatches, 3)
        const alarmAfterThrow = await selfEntry.state.storage.getAlarm()
        assert.ok(
          alarmAfterThrow !== null && alarmAfterThrow >= fakeNow,
          'alarm() must re-arm cleanly instead of throwing on SELF transport error',
        )

        // Stale past alarmAt must NEVER block armRecoveryAlarm from scheduling a future alarm.
        const armStub = selfStub as unknown as {
          armRecoveryAlarm(r: { delay_ms: number }): Promise<void>
        }
        await armStub.armRecoveryAlarm({ delay_ms: 0 })
        const armedPast = await selfEntry.state.storage.getAlarm()
        assert.ok(armedPast !== null, 'armRecoveryAlarm(0) must schedule an alarm')
        await new Promise((resolve) => setTimeout(resolve, 15))
        const beforeRearm = Date.now()
        await armStub.armRecoveryAlarm({ delay_ms: 500 })
        const rearmedFuture = await selfEntry.state.storage.getAlarm()
        assert.ok(
          rearmedFuture !== null && rearmedFuture >= beforeRearm + 400,
          'armRecoveryAlarm must overwrite a stale past alarmAt with a fresh future alarm',
        )

        // Fourth alarm dispatches to SELF -> streaming /recover completes even with waitUntil dropped.
        await selfStub.alarm()
        assert.equal(selfDispatches, 4)

        const readRes = await appA.fetch(
          new Request('https://test.local/sessions/' + selfName + '/turns/self-rec-' + seed),
          selfEnv,
        )
        assert.equal(readRes.status, 200)
        assert.equal(((await readRes.json()) as { status: string }).status, 'completed')

        // Cross-isolate GET /turns/:id while a turn is actively running (fresh lease + heartbeat
        // with request_id) must short-circuit via active_running with ZERO read-only WASM opens.
        const fastReqId = 'self-fast-' + seed
        const fastPost = await appA.fetch(
          new Request('https://test.local/sessions/' + selfName + '/turns', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ prompt: 'fast active poll', request_id: fastReqId }),
          }),
          selfEnv,
          createExecutionContext(true) as unknown as ExecutionContext,
        )
        assert.equal(fastPost.status, 202)
        const doInst = selfStub as unknown as {
          begin(r: { scope: string }): Promise<{ epoch?: number; kind: string }>
          heartbeat(r: { epoch: number; request_id?: string }): Promise<{ kind: string }>
        }
        const leased = await doInst.begin({ scope: 'owner' })
        assert.equal(leased.kind, 'leased')
        await doInst.heartbeat({ epoch: leased.epoch!, request_id: fastReqId })
        selfDoMap
          .get(selfKey)!
          .state.sqlStorage.exec('DELETE FROM pending_turns WHERE request_id = ?', fastReqId)
        const opensBefore = runtimeRegistry.totalCreated
        const activePoll = await appB.fetch(
          new Request('https://test.local/sessions/' + selfName + '/turns/' + fastReqId),
          selfEnv,
        )
        assert.equal(activePoll.status, 200)
        assert.equal(((await activePoll.json()) as { status: string }).status, 'running')
        assert.equal(
          runtimeRegistry.totalCreated,
          opensBefore,
          'cross-isolate GET /turns/:id while active_running must not instantiate a WASM runtime',
        )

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
