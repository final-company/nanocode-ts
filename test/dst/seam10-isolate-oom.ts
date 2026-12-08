import assert from 'node:assert/strict'
import * as App from '../../src/cloudflare/internal/AppEntry.ts'
import * as IsolateMemory from '../../src/cloudflare/internal/IsolateMemory.ts'
import {
  Rng,
  SimDurableObjectState,
  createExecutionContext,
  runInWorkerActor,
  runtimeRegistry,
  wrapDoActor,
} from './sim.ts'
import type { SeamResult } from './sim.ts'

function createSharedDoEnv(
  doMap: Map<string, { state: SimDurableObjectState; instance: unknown }>,
  AgentSessionClass: new (ctx: unknown, env: unknown) => unknown,
  selfFetch: (req: Request, env: App.Env) => Promise<Response>,
): App.Env {
  const env: Record<string, unknown> = {
    ANTHROPIC_API_KEY: 'dst-key',
    OPENAI_API_KEY: 'dst-openai',
    SESSION_SIGNING_SECRET: 'dst-secret',
  }
  env.SELF = {
    fetch(input: RequestInfo | URL, init?: RequestInit) {
      const request = input instanceof Request ? input : new Request(input, init)
      return runInWorkerActor(() => selfFetch(request, env as unknown as App.Env))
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
        const instance = wrapDoActor(new AgentSessionClass(state, env) as object)
        entry = { instance, state }
        doMap.set(key, entry)
      }
      return entry.instance
    },
  }
  return env as unknown as App.Env
}

export async function runSeam10(seed: number): Promise<SeamResult> {
  const rng = new Rng(seed)
  runtimeRegistry.reset()
  runtimeRegistry.faults.baseMemoryBytes = 12 * 1024 * 1024
  runtimeRegistry.faults.driveYieldMs = 1

  const doMap = new Map<string, { state: SimDurableObjectState; instance: unknown }>()
  let ops = 0
  const baseDateNow = Date.now
  let timeOffset = 0
  const advanceTime = (ms: number) => {
    timeOffset += ms
  }
  Date.now = () => baseDateNow() + timeOffset

  const maxActive = 2
  const isolateBudget = 60 * 1024 * 1024

  const appPrimary = App.create({
    authenticate: async () => 'acct-oom',
    egress: () => ({
      async fetch() {
        return Response.json({ ok: true })
      },
    }),
    hands: 'always',
    isolateMemoryBudgetBytes: isolateBudget,
    maxConcurrentActiveRuntimes: maxActive,
    workspace: false,
  })

  // Second cold isolate sharing the same DOs (simulates Cloudflare routing GET /turns/:id to another isolate)
  const appCold = App.create({
    authenticate: async () => 'acct-oom',
    egress: () => ({
      async fetch() {
        return Response.json({ ok: true })
      },
    }),
    hands: 'always',
    isolateMemoryBudgetBytes: isolateBudget,
    maxConcurrentActiveRuntimes: maxActive,
    workspace: false,
  })

  // Workspace app sharing the SAME isolate budget (mirrors nanoeval having nanocode + workspaces in one isolate)
  const appWorkspaces = App.create({
    authenticate: async () => 'acct-oom',
    egress: () => ({
      async fetch() {
        return Response.json({ ok: true })
      },
    }),
    isolateMemoryBudgetBytes: isolateBudget,
    maxConcurrentActiveRuntimes: maxActive,
  })

  const envPrimary = createSharedDoEnv(
    doMap,
    appPrimary.AgentSession as unknown as new (ctx: unknown, env: unknown) => unknown,
    (req, env) => appPrimary.fetch(req, env),
  )
  const envCold = { ...envPrimary } as App.Env
  const sessionA = 'oom-read-' + seed

  try {
    // -------------------------------------------------------------------------
    // INVARIANT A: Zero-WASM GET /sessions/:id/turns/:requestId (running + settled)
    // -------------------------------------------------------------------------
    const reqA = 'attempt-' + seed
    let releaseTurnA!: () => void
    const holdTurnA = new Promise<void>((resolve) => {
      releaseTurnA = resolve
    })
    let turnAEnteredDrive!: () => void
    const turnADriving = new Promise<void>((resolve) => {
      turnAEnteredDrive = resolve
    })

    runtimeRegistry.faults.onDriveStep = async ({ requestId }) => {
      if (requestId === reqA) {
        turnAEnteredDrive()
        await holdTurnA
      }
    }

    const ctxA = createExecutionContext(false)
    const submitResA = await appPrimary.fetch(
      new Request('https://test.local/sessions/' + sessionA + '/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'work', request_id: reqA }),
      }),
      envPrimary,
      ctxA as unknown as ExecutionContext,
    )
    assert.equal(submitResA.status, 202)
    ops++

    // Poll immediately after begin() on cold isolate BEFORE drive completes
    const pollBeforeDrive = await appCold.fetch(
      new Request('https://test.local/sessions/' + sessionA + '/turns/' + reqA),
      envCold,
    )
    assert.equal(pollBeforeDrive.status, 200)
    const bodyBefore = (await pollBeforeDrive.json()) as { request_id: string; status: string }
    assert.ok(
      bodyBefore.status === 'queued' || bodyBefore.status === 'running',
      'expected queued/running immediately after submit, got ' + bodyBefore.status,
    )
    assert.equal(runtimeRegistry.readOnlyOpens, 0, 'immediate poll must not open read-only WASM')
    ops++

    await turnADriving

    // Clear pending_turns row (simulating the first gate write clearing pending_turns mid-drive)
    const aDoKey = JSON.stringify(['acct-oom', sessionA])
    const aEntry = doMap.get(aDoKey)
    assert.ok(aEntry, 'expected sessionA DO')
    aEntry.state.sqlStorage.exec('DELETE FROM pending_turns WHERE request_id = ?', reqA)

    // Poll mid-drive on cold isolate (pending_turns is empty -> must hit active_running: true with 0 WASM!)
    const pollMidDrive = await appCold.fetch(
      new Request('https://test.local/sessions/' + sessionA + '/turns/' + reqA),
      envCold,
    )
    assert.equal(pollMidDrive.status, 200)
    const bodyMid = (await pollMidDrive.json()) as { request_id: string; status: string }
    assert.equal(bodyMid.status, 'running')
    assert.equal(runtimeRegistry.readOnlyOpens, 0, 'mid-drive poll must not open read-only WASM')
    ops++

    releaseTurnA()
    await ctxA.flush()
    runtimeRegistry.faults.onDriveStep = undefined

    // Poll settled completed turn repeatedly on cold isolate -> 0 WASM opens!
    for (let k = 0; k < 3; k++) {
      const pollDone = await appCold.fetch(
        new Request('https://test.local/sessions/' + sessionA + '/turns/' + reqA),
        envCold,
      )
      assert.equal(pollDone.status, 200)
      const bodyDone = (await pollDone.json()) as {
        ok?: { message?: string }
        request_id: string
        status: string
      }
      assert.equal(bodyDone.status, 'completed')
      assert.equal(bodyDone.request_id, reqA)
      assert.equal(
        runtimeRegistry.readOnlyOpens,
        0,
        'settled completed poll must not open read-only WASM',
      )
      ops++
    }

    // Also verify cancelled settled turn returns with 0 WASM opens on cold isolate
    const cancelReq = 'cancel-' + seed
    let releaseCancel!: () => void
    const holdCancel = new Promise<void>((resolve) => {
      releaseCancel = resolve
    })
    let cancelDriving!: () => void
    const cancelStarted = new Promise<void>((resolve) => {
      cancelDriving = resolve
    })
    runtimeRegistry.faults.onDriveStep = async ({ requestId }) => {
      if (requestId === cancelReq) {
        cancelDriving()
        await holdCancel
      }
    }
    const ctxCancel = createExecutionContext(false)
    await appPrimary.fetch(
      new Request('https://test.local/sessions/' + sessionA + '/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'to cancel', request_id: cancelReq }),
      }),
      envPrimary,
      ctxCancel as unknown as ExecutionContext,
    )
    await cancelStarted
    await appCold.fetch(
      new Request('https://test.local/sessions/' + sessionA + '/turns/' + cancelReq + '/cancel', {
        method: 'POST',
      }),
      envCold,
    )
    const pollCancelling = await appCold.fetch(
      new Request('https://test.local/sessions/' + sessionA + '/turns/' + cancelReq),
      envCold,
    )
    assert.equal(pollCancelling.status, 200)
    assert.equal(runtimeRegistry.readOnlyOpens, 0)
    releaseCancel()
    await ctxCancel.flush()
    runtimeRegistry.faults.onDriveStep = undefined
    ops++

    // -------------------------------------------------------------------------
    // INVARIANT B: Isolate-wide admission control rejects excess BEFORE WASM open
    // -------------------------------------------------------------------------
    const s1 = 'cap-1-' + seed
    const s2 = 'cap-2-' + seed
    const s3 = 'cap-3-' + seed
    let releaseBusy!: () => void
    const holdBusy = new Promise<void>((resolve) => {
      releaseBusy = resolve
    })
    let entered = 0
    let bothEntered!: () => void
    const bothBusy = new Promise<void>((resolve) => {
      bothEntered = resolve
    })

    runtimeRegistry.faults.onDriveStep = async ({ requestId }) => {
      if (requestId.startsWith('busy-')) {
        entered++
        if (entered === 2) bothEntered()
        await holdBusy
      }
    }

    // Seed s3 with an unfinished queued turn via cancelled waitUntil so alarm() will try POST /recover
    const ctxS3 = createExecutionContext(true)
    await appPrimary.fetch(
      new Request('https://test.local/sessions/' + s3 + '/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'recover me', request_id: 'rec-' + seed }),
      }),
      envPrimary,
      ctxS3 as unknown as ExecutionContext,
    )
    await new Promise((resolve) => setTimeout(resolve, 10))

    const ctx1 = createExecutionContext(false)
    const ctx2 = createExecutionContext(false)
    const [res1, res2] = await Promise.all([
      appPrimary.fetch(
        new Request('https://test.local/sessions/' + s1 + '/turns', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'hold 1', request_id: 'busy-1-' + seed }),
        }),
        envPrimary,
        ctx1 as unknown as ExecutionContext,
      ),
      appPrimary.fetch(
        new Request('https://test.local/sessions/' + s2 + '/turns', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'hold 2', request_id: 'busy-2-' + seed }),
        }),
        envPrimary,
        ctx2 as unknown as ExecutionContext,
      ),
    ])
    assert.equal(res1.status, 202)
    assert.equal(res2.status, 202)
    await bothBusy

    const snapFull = IsolateMemory.snapshot()
    assert.equal(snapFull.activeCount, maxActive)
    assert.ok(snapFull.totalBytes <= isolateBudget, 'isolate bytes must not exceed budget')

    const createdBeforePressure = runtimeRegistry.totalCreated
    const readOnlyBeforePressure = runtimeRegistry.readOnlyOpens

    // 1. Excess POST /recover via DO alarm() must be rejected BEFORE WASM instantiation (0 new opens)
    const recoverStatuses: number[] = []
    const envPrimarySpy: App.Env = {
      ...envPrimary,
      SELF: {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const req = input instanceof Request ? input : new Request(input, init)
          const resp = await runInWorkerActor(() => appPrimary.fetch(req, envPrimary))
          if (new URL(req.url).pathname.endsWith('/recover')) recoverStatuses.push(resp.status)
          return resp
        },
      },
    } as unknown as App.Env
    const s3DoKey = JSON.stringify(['acct-oom', s3])
    const s3Entry = doMap.get(s3DoKey)
    assert.ok(s3Entry, 'expected s3 DO')
    ;(s3Entry.instance as { env: App.Env }).env = envPrimarySpy
    await (s3Entry.instance as { alarm(): Promise<void> }).alarm()
    assert.ok(
      recoverStatuses.includes(503),
      'expected 503 capacity refusal on POST /recover, got ' + JSON.stringify(recoverStatuses),
    )
    assert.equal(
      runtimeRegistry.totalCreated,
      createdBeforePressure,
      'rejected POST /recover must NOT instantiate WASM',
    )
    ops++

    // 2. Under 100% drive saturation + heavy attach pressure, read/drain paths MUST NOT 503-livelock!
    //    (a) Legacy GET /turns/:id without turn_reports succeeds via readOnly semaphore & backfills turn_reports
    //    (b) GET /events (attempt drain/transcript read) succeeds with 200 (never 503!)
    const aEntryLegacy = doMap.get(JSON.stringify(['acct-oom', sessionA]))
    assert.ok(aEntryLegacy, 'expected sessionA DO')
    aEntryLegacy.state.sqlStorage.exec('DELETE FROM turn_reports WHERE request_id = ?', reqA)

    const legacyTurnReadUnderPressure = await appCold.fetch(
      new Request('https://test.local/sessions/' + sessionA + '/turns/' + reqA),
      envCold,
    )
    assert.equal(
      legacyTurnReadUnderPressure.status,
      200,
      'legacy GET /turns/:id must NOT 503 under active drive saturation',
    )
    const legacyBody = (await legacyTurnReadUnderPressure.json()) as { status: string }
    assert.equal(legacyBody.status, 'completed')
    assert.equal(
      runtimeRegistry.readOnlyOpens,
      readOnlyBeforePressure + 1,
      'legacy read backfills once via readOnly semaphore',
    )
    // Subsequent poll of the same turn hits backfilled turn_reports with 0 new WASM opens!
    const backfilledPoll = await appCold.fetch(
      new Request('https://test.local/sessions/' + sessionA + '/turns/' + reqA),
      envCold,
    )
    assert.equal(backfilledPoll.status, 200)
    assert.equal(runtimeRegistry.readOnlyOpens, readOnlyBeforePressure + 1)

    const eventsUnderDrivePressure = await appCold.fetch(
      new Request('https://test.local/sessions/' + sessionA + '/events'),
      envCold,
    )
    assert.equal(
      eventsUnderDrivePressure.status,
      200,
      'GET /events drain must NOT 503 under active drive saturation',
    )
    ops += 3

    // 3. Cross-app workspace request in same isolate must ALSO see the shared cap and return 503
    //    for sync turns (no ctx), while async 202 workspace turns (with ctx) enqueue directly onto
    //    the DO with ZERO WASM opens (never 503!) and recover via DO alarm once capacity frees.
    const createdBeforeWs = runtimeRegistry.totalCreated
    const wsOverCap = await appWorkspaces.fetch(
      new Request('https://test.local/sessions/ws-' + seed + '/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'ws turn', request_id: 'ws-' + seed }),
      }),
      envPrimary,
    )
    assert.equal(wsOverCap.status, 503)
    assert.equal(
      runtimeRegistry.totalCreated,
      createdBeforeWs,
      'cross-app over-capacity turn must NOT instantiate WASM',
    )
    ops++

    const wsAsyncSession = 'ws-async-' + seed
    const wsAsyncCtx = createExecutionContext(false)
    const wsAsyncRes = await appWorkspaces.fetch(
      new Request('https://test.local/sessions/' + wsAsyncSession + '/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'ws queued under pressure', request_id: 'wsq-' + seed }),
      }),
      envPrimary,
      wsAsyncCtx as unknown as ExecutionContext,
    )
    assert.equal(wsAsyncRes.status, 202, 'async 202 turn under saturation must enqueue, not 503')
    const wsAsyncBody = (await wsAsyncRes.json()) as { request_id: string; status: string }
    assert.equal(wsAsyncBody.status, 'queued')
    assert.equal(
      runtimeRegistry.totalCreated,
      createdBeforeWs,
      'zero-WASM enqueue under saturation must NOT instantiate WASM',
    )
    ops++

    // 4. POST /warm under saturation returns 204 without instantiating WASM
    const warmOverCap = await appPrimary.fetch(
      new Request('https://test.local/sessions/warm-' + seed + '/warm', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
      envPrimary,
    )
    assert.equal(warmOverCap.status, 204)
    assert.equal(runtimeRegistry.totalCreated, createdBeforeWs)
    ops++

    // Release busy turns -> both complete cleanly, and capacity frees up
    releaseBusy()
    await Promise.all([ctx1.flush(), ctx2.flush()])
    runtimeRegistry.faults.onDriveStep = undefined

    // Now that capacity is free, fire wsAsyncSession's DO alarm -> completes cleanly!
    const wsAsyncEntry = doMap.get(JSON.stringify(['acct-oom', wsAsyncSession]))
    assert.ok(wsAsyncEntry, 'expected wsAsync DO')
    ;(wsAsyncEntry.instance as { env: App.Env }).env = envPrimary
    await (wsAsyncEntry.instance as { alarm(): Promise<void> }).alarm()
    const wsAsyncDone = await appCold.fetch(
      new Request('https://test.local/sessions/' + wsAsyncSession + '/turns/wsq-' + seed),
      envCold,
    )
    assert.equal(wsAsyncDone.status, 200)
    assert.equal(((await wsAsyncDone.json()) as { status: string }).status, 'completed')
    ops++

    const pollS1 = await appCold.fetch(
      new Request('https://test.local/sessions/' + s1 + '/turns/busy-1-' + seed),
      envCold,
    )
    const pollS2 = await appCold.fetch(
      new Request('https://test.local/sessions/' + s2 + '/turns/busy-2-' + seed),
      envCold,
    )
    assert.equal(((await pollS1.json()) as { status: string }).status, 'completed')
    assert.equal(((await pollS2.json()) as { status: string }).status, 'completed')
    // Neither s1 nor s2 polls opened read-only WASM (readOnlyOpens unchanged since legacy + events checks)
    assert.equal(runtimeRegistry.readOnlyOpens, readOnlyBeforePressure + 2)
    ops += 2

    // -------------------------------------------------------------------------
    // INVARIANT C: 0 zero-tool turns under hands: "always" warm-reuse + late hand attach
    // -------------------------------------------------------------------------
    const sessionHand = 'hand-late-' + seed
    const t1 = await appPrimary.fetch(
      new Request('https://test.local/sessions/' + sessionHand + '/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'before hand', request_id: 'h1-' + seed }),
      }),
      envPrimary,
    )
    assert.equal(t1.status, 200)
    ops++

    // Late hand attach via real DO WebSocket route after warm session was created with 0 hands
    const mintRes = await appPrimary.fetch(
      new Request('https://test.local/sessions/' + sessionHand + '/hands', { method: 'POST' }),
      envPrimary,
    )
    assert.equal(mintRes.status, 200)
    const minted = (await mintRes.json()) as { token: string }
    const wsRes = await appPrimary.fetch(
      new Request('https://test.local/sessions/' + sessionHand + '/hands/devbox', {
        headers: {
          'sec-websocket-protocol': 'bearer, ' + minted.token,
          upgrade: 'websocket',
        },
      }),
      envPrimary,
    )
    assert.equal(wsRes.status, 101)
    const clientWs = (
      wsRes as unknown as {
        webSocket: { accept(): void; close(): void; peer?: unknown; send(msg: string): void }
      }
    ).webSocket
    clientWs.accept()
    const readyFrame = JSON.stringify({
      capabilities: [],
      definitions: [
        { description: 'run shell', input_schema: { type: 'object' }, name: 'exec_command' },
      ],
      name: 'devbox',
      protocol_version: 1,
      tools_only: true,
      type: 'ready',
    })
    const handDoEntry = doMap.get(JSON.stringify(['acct-oom', sessionHand]))
    assert.ok(handDoEntry, 'expected hand DO')
    await (
      handDoEntry.instance as { webSocketMessage(ws: unknown, msg: string): Promise<void> }
    ).webSocketMessage(clientWs.peer, readyFrame)
    await new Promise((resolve) => setTimeout(resolve, 10))

    const handsListRes = await appPrimary.fetch(
      new Request('https://test.local/sessions/' + sessionHand + '/hands'),
      envPrimary,
    )
    assert.equal(handsListRes.status, 200)
    const handsList = (await handsListRes.json()) as { hands: { name: string }[] }
    assert.ok(
      handsList.hands.some((h) => h.name === 'devbox'),
      'expected devbox in attached hands list: ' + JSON.stringify(handsList),
    )

    let runtimeIdTurn2 = 0
    let observedHandCountTurn2 = 0
    const createdBeforeTurn2 = runtimeRegistry.totalCreated
    runtimeRegistry.faults.onDriveStep = async ({ id, requestId }) => {
      if (requestId === 'h2-' + seed) {
        runtimeIdTurn2 = id
        const inst = runtimeRegistry.instances.get(id)
        observedHandCountTurn2 = Math.max(
          inst?.attachedHands.size ?? 0,
          inst?.configHandsCount ?? 0,
        )
      }
    }
    const t2 = await appPrimary.fetch(
      new Request('https://test.local/sessions/' + sessionHand + '/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'after late hand', request_id: 'h2-' + seed }),
      }),
      envPrimary,
    )
    runtimeRegistry.faults.onDriveStep = undefined
    assert.equal(t2.status, 200)
    assert.ok(
      runtimeRegistry.totalCreated > createdBeforeTurn2,
      'late hand attach must invalidate zero-hand warm runtime and reopen with attached hand',
    )
    assert.ok(runtimeIdTurn2 > 0, 'turn 2 must drive')
    assert.ok(
      observedHandCountTurn2 >= 1,
      'turn 2 after late hand attach must have >=1 attached hand (0 zero-tool turns), got ' +
        observedHandCountTurn2,
    )
    clientWs.close()
    ops++

    // -------------------------------------------------------------------------
    // INVARIANT D: /recover SSE abort (recoverHardCapMs) cancels streamWork,
    // frees IsolateMemory + driving/resuming/inUse, preserves turn_shape in DO
    // metadata even after pending_turns is cleared, and next recovery completes!
    // -------------------------------------------------------------------------
    const appShortCap = App.create({
      authenticate: async () => 'acct-oom',
      backgroundSliceMs: 15,
      egress: () => ({
        async fetch(request: Request) {
          if (abortStallEgress) {
            await new Promise<void>((_, reject) => {
              const onAborted = () => {
                sawSignalAbort = true
                reject(new Error('egress aborted by recoverHardCapMs'))
              }
              if (request.signal.aborted) onAborted()
              else request.signal.addEventListener('abort', onAborted, { once: true })
            })
          }
          return Response.json({ ok: true })
        },
      }),
      hands: 'always',
      isolateMemoryBudgetBytes: isolateBudget,
      maxConcurrentActiveRuntimes: maxActive,
      recoverHardCapMs: 120,
      recoverSliceMs: 60,
      workspace: false,
    })
    const envShortCap = createSharedDoEnv(
      doMap,
      appShortCap.AgentSession as unknown as new (ctx: unknown, env: unknown) => unknown,
      (req, env) => appShortCap.fetch(req, env),
    )
    const sessionAbort = 'recover-abort-' + seed
    const reqAbort = 'rabort-' + seed
    // Hold capacity while submitting so seedAbortRes takes the zero-WASM pending_turns queue path
    // (no background drive), ensuring DO alarm() exercises the real POST /recover SSE slice!
    const holdForSeed = await Promise.all([
      IsolateMemory.admit({
        budgetBytes: isolateBudget,
        hasWorkspace: false,
        maxActive,
        waitMs: 0,
      }),
      IsolateMemory.admit({
        budgetBytes: isolateBudget,
        hasWorkspace: false,
        maxActive,
        waitMs: 0,
      }),
    ])
    const ctxAbortSeed = createExecutionContext(true)
    const seedAbortRes = await appShortCap.fetch(
      new Request('https://test.local/sessions/' + sessionAbort + '/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deadline: { at_ms: 9_999_999_999_999, limit_ms: 600_000 },
          prompt: 'recover across hard cap',
          request_id: reqAbort,
          thinking: 'high',
          web_search: true,
        }),
      }),
      envShortCap,
      ctxAbortSeed as unknown as ExecutionContext,
    )
    for (const r of holdForSeed) r.release()
    assert.equal(seedAbortRes.status, 202)

    // First recovery attempt stalls in drive until DO recoverHardCapMs (80ms) aborts SSE
    let abortRecoverAttempts = 0
    let abortStallEgress = false
    let sawSignalAbort = false
    let recoveredConfig: Record<string, unknown> | undefined
    runtimeRegistry.faults.onDriveStep = async ({ id, options: rtOpts, requestId }) => {
      if (requestId !== reqAbort) return
      abortRecoverAttempts++
      if (abortRecoverAttempts === 1) {
        abortStallEgress = true
        try {
          await rtOpts.dispatch(
            {
              body: new Uint8Array(),
              endpoint: 'https://api.anthropic.com/v1/messages',
              headers: [],
              length: 0,
              method: 'POST',
              origin: 'root',
              provider: 'claude',
            },
            new AbortController().signal,
            { created_at: Date.now() },
          )
        } finally {
          abortStallEgress = false
        }
      } else {
        recoveredConfig = runtimeRegistry.instances.get(id)?.lastConfig
      }
    }

    const abortEntry = doMap.get(JSON.stringify(['acct-oom', sessionAbort]))
    assert.ok(abortEntry, 'expected abortEntry DO')
    await (abortEntry.instance as { alarm(): Promise<void> }).alarm()
    // Give worker-side streamWork a tick to finish cleanup after SSE abort
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.ok(sawSignalAbort, 'DO recoverHardCapMs SSE abort MUST cancel worker streamWork')
    assert.equal(
      IsolateMemory.activeCount(),
      0,
      'aborted /recover must release IsolateMemory active slot immediately',
    )
    assert.equal(
      IsolateMemory.snapshot().reservationCount,
      0,
      'aborted /recover must not leak IsolateMemory reservation',
    )

    // Delete pending_turns row before 2nd recovery to prove turn_shape persists in DO metadata
    // even after clear_pending_turn has deleted pending_turns!
    abortEntry.state.sqlStorage.exec('DELETE FROM pending_turns WHERE request_id = ?', reqAbort)
    await (abortEntry.instance as { alarm(): Promise<void> }).alarm()
    runtimeRegistry.faults.onDriveStep = undefined

    assert.ok(
      abortRecoverAttempts >= 2,
      '2nd recovery must actually drive after aborted 1st recovery',
    )
    assert.deepEqual(
      recoveredConfig?.deadline,
      { at_ms: 9_999_999_999_999, limit_ms: 600_000 },
      'turn_shape deadline must survive recovery even after pending_turns is cleared',
    )
    assert.equal(
      recoveredConfig?.web_search,
      true,
      'turn_shape web_search must survive recovery even after pending_turns is cleared',
    )
    assert.equal(recoveredConfig?.thinking, 'high', 'thinking level must survive recovery')
    const abortDoneRes = await appCold.fetch(
      new Request('https://test.local/sessions/' + sessionAbort + '/turns/' + reqAbort),
      envCold,
    )
    assert.equal(abortDoneRes.status, 200)
    assert.equal(
      ((await abortDoneRes.json()) as { status: string }).status,
      'completed',
      'turn must complete cleanly on recovery after hard-cap SSE abort',
    )
    ops += 2

    // -------------------------------------------------------------------------
    // INVARIANT E: Hanging runtime.dispose() on Session X must NOT poison or
    // serialize Session Y's retireRuntime / IsolateMemory.unregister()
    // -------------------------------------------------------------------------
    const sessionHangX = 'hang-x-' + seed
    const sessionCleanY = 'clean-y-' + seed
    const resX = await appPrimary.fetch(
      new Request('https://test.local/sessions/' + sessionHangX + '/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'x', request_id: 'hx-' + seed }),
      }),
      envPrimary,
    )
    assert.equal(resX.status, 200)
    const xRuntimeId = runtimeRegistry.nextId - 1
    const resY = await appPrimary.fetch(
      new Request('https://test.local/sessions/' + sessionCleanY + '/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'y', request_id: 'hy-' + seed }),
      }),
      envPrimary,
    )
    assert.equal(resY.status, 200)
    let releaseHangX!: () => void
    const hangXPromise = new Promise<void>((resolve) => {
      releaseHangX = resolve
    })
    runtimeRegistry.faults.onDispose = async ({ id }) => {
      if (id === xRuntimeId) await hangXPromise
    }
    const evictX = appPrimary.evictSession({ account: 'acct-oom', name: sessionHangX })
    const startedY = Date.now()
    await appPrimary.evictSession({ account: 'acct-oom', name: sessionCleanY })
    const elapsedY = Date.now() - startedY
    assert.ok(
      elapsedY < 1_000,
      'hanging dispose on Session X must NOT block Session Y retirement (took ' + elapsedY + 'ms)',
    )
    releaseHangX()
    await evictX
    runtimeRegistry.faults.onDispose = undefined
    ops += 2

    // -------------------------------------------------------------------------
    // INVARIANT F: 20s background slice.yielded handoff MUST decrement inUse
    // (zero activeCount leak) and complete cleanly on DO recovery alarm
    // -------------------------------------------------------------------------
    const sessionYield = 'slice-yield-' + seed
    const reqYield1 = 'sy1-' + seed
    const reqYield2 = 'sy2-' + seed
    // Pre-queue reqYield1 on DO without running background work, then submit reqYield2 with
    // backgroundSliceMs=15 and a 25ms drive step so slice.yielded triggers between the two turns!
    const holdForYield = await Promise.all([
      IsolateMemory.admit({
        budgetBytes: isolateBudget,
        hasWorkspace: false,
        maxActive,
        waitMs: 0,
      }),
      IsolateMemory.admit({
        budgetBytes: isolateBudget,
        hasWorkspace: false,
        maxActive,
        waitMs: 0,
      }),
    ])
    const ctxYieldPre = createExecutionContext(true)
    await appShortCap.fetch(
      new Request('https://test.local/sessions/' + sessionYield + '/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'first queued', request_id: reqYield1 }),
      }),
      envShortCap,
      ctxYieldPre as unknown as ExecutionContext,
    )
    for (const r of holdForYield) r.release()
    runtimeRegistry.faults.onDriveStep = async ({ requestId }) => {
      if (requestId === reqYield1) {
        await new Promise((resolve) => setTimeout(resolve, 25))
        advanceTime(25)
      }
    }
    const ctxYield2 = createExecutionContext(false)
    const yieldRes = await appShortCap.fetch(
      new Request('https://test.local/sessions/' + sessionYield + '/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'second after yield', request_id: reqYield2 }),
      }),
      envShortCap,
      ctxYield2 as unknown as ExecutionContext,
    )
    assert.equal(yieldRes.status, 202)
    await ctxYield2.flush()
    runtimeRegistry.faults.onDriveStep = undefined
    assert.equal(
      IsolateMemory.activeCount(),
      0,
      'slice.yielded handoff must release inUse & IsolateMemory activeCount immediately',
    )
    // Fire recovery alarm to finish reqYield2 cleanly
    const yieldEntry = doMap.get(JSON.stringify(['acct-oom', sessionYield]))
    assert.ok(yieldEntry, 'expected yieldEntry DO')
    await (yieldEntry.instance as { alarm(): Promise<void> }).alarm()
    const yield2Poll = await appCold.fetch(
      new Request('https://test.local/sessions/' + sessionYield + '/turns/' + reqYield2),
      envCold,
    )
    assert.equal(((await yield2Poll.json()) as { status: string }).status, 'completed')
    ops += 2

    // -------------------------------------------------------------------------
    // INVARIANT G: Live GET /sessions/:id/events?live=1 propagates request.signal
    // abort through Worker -> DO /internal/events -> EventHub.stream() cleanly
    // so SSE watchers never leak into exceededWallTime
    // -------------------------------------------------------------------------
    const sseController = new AbortController()
    const sseRes = await appPrimary.fetch(
      new Request('https://test.local/sessions/' + sessionA + '/events?live=1', {
        headers: { accept: 'text/event-stream' },
        method: 'GET',
        signal: sseController.signal,
      }),
      envPrimary,
    )
    assert.equal(sseRes.status, 200)
    assert.ok(sseRes.body, 'expected SSE response body')
    const sseReader = sseRes.body.getReader()
    const sseDo = doMap.get(JSON.stringify(['acct-oom', sessionA]))?.instance as
      | { sseWatchers?: number }
      | undefined
    assert.equal(sseDo?.sseWatchers, 1, 'expected 1 active SSE watcher before abort')
    const startedAbort = Date.now()
    sseController.abort()
    try {
      for (;;) {
        const { done } = await sseReader.read()
        if (done) break
      }
    } catch {
      // Expected abort error on reader
    } finally {
      sseReader.releaseLock()
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
    const elapsedAbort = Date.now() - startedAbort
    assert.ok(
      elapsedAbort < 1_000,
      'aborted SSE stream must close immediately (took ' + elapsedAbort + 'ms)',
    )
    assert.equal(
      sseDo?.sseWatchers,
      0,
      'aborted SSE stream must decrement DO sseWatchers back to 0 immediately',
    )
    ops++

    const disposedBeforeZombies = runtimeRegistry.disposedWhileInUse
    assert.equal(disposedBeforeZombies, 0, 'disposed while in use detected before zombie tests')

    // -------------------------------------------------------------------------
    // INVARIANT H & I: Zombie driving entry (simulated waitUntil abandonment)
    // must NOT make handleReadTurn lie {"status":"running"} once DO persists
    // terminal turn_report, AND must NOT wedge resumeSession or acquireSession.
    // -------------------------------------------------------------------------
    const appZombie = App.create({
      authenticate: async () => 'acct-oom',
      backgroundSliceMs: 1_000,
      egress: () => ({
        async fetch() {
          return Response.json({ ok: true })
        },
      }),
      hands: 'always',
      isolateMemoryBudgetBytes: isolateBudget,
      maxConcurrentActiveRuntimes: maxActive,
      recoveryDelayMs: 60,
      workspace: false,
    })
    const envZombie = createSharedDoEnv(
      doMap,
      appZombie.AgentSession as unknown as new (ctx: unknown, env: unknown) => unknown,
      (req, env) => appZombie.fetch(req, env),
    )

    // Helper: leave a genuine zombie in appZombie's driving Map (drive hangs without running
    // finally, and DO heartbeat is muted to mirror Cloudflare abandoning the waitUntil context).
    let muteZombieHeartbeat = false
    const makeZombie = async (session: string, reqId: string) => {
      let entered!: () => void
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve
      })
      runtimeRegistry.faults.onDriveStep = async ({ requestId }) => {
        if (requestId !== reqId) return
        entered()
        await new Promise<void>(() => {})
      }
      const ctxDrop = createExecutionContext(true)
      const res = await appZombie.fetch(
        new Request('https://test.local/sessions/' + session + '/turns', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'zombie ' + reqId, request_id: reqId }),
        }),
        envZombie,
        ctxDrop as unknown as ExecutionContext,
      )
      assert.equal(res.status, 202)
      await enteredPromise
      const entry = doMap.get(JSON.stringify(['acct-oom', session]))!
      const inst = entry.instance as { heartbeat?: (...a: unknown[]) => unknown }
      const origHeartbeat = inst.heartbeat?.bind(inst)
      if (origHeartbeat) {
        inst.heartbeat = (...a: unknown[]) =>
          muteZombieHeartbeat ? new Promise(() => {}) : origHeartbeat(...a)
      }
      muteZombieHeartbeat = true
      return {
        entry,
        restoreHeartbeat() {
          muteZombieHeartbeat = false
          if (origHeartbeat) inst.heartbeat = origHeartbeat
        },
      }
    }

    // (H) Another isolate finishes reqZ1 and persists terminal turn_report to DO SQLite while
    // Isolate A (appZombie) still holds a zombie driving entry; GET /turns/reqZ1 on Isolate A
    // must return terminal turn_report (not running) AND reclaim the zombie driving entry.
    const sessionZ1 = 'zombie-read-' + seed
    const reqZ1 = 'zr1-' + seed
    const z1 = await makeZombie(sessionZ1, reqZ1)
    runtimeRegistry.faults.onDriveStep = undefined
    await (
      z1.entry.instance as {
        saveTurnReport(r: { report: string; request_id: string; scope: string }): Promise<unknown>
      }
    ).saveTurnReport({
      report: JSON.stringify({
        ok: { message: 'done on isolate B', model: 'claude-opus-5-5', session_id: sessionZ1 },
        request_id: reqZ1,
        status: 'completed',
      }),
      request_id: reqZ1,
      scope: 'owner',
    })
    // Advance past readFreshMs (40ms) so handleReadTurn checks DO stub.readOpen()
    advanceTime(65)
    const readOnZombie = await appZombie.fetch(
      new Request('https://test.local/sessions/' + sessionZ1 + '/turns/' + reqZ1),
      envZombie,
    )
    z1.restoreHeartbeat()
    assert.equal(readOnZombie.status, 200)
    const readOnZombieBody = (await readOnZombie.json()) as { status: string }
    assert.equal(
      readOnZombieBody.status,
      'completed',
      'handleReadTurn on isolate with zombie driving entry must return terminal DO turn_report, not running',
    )
    assert.equal(
      IsolateMemory.activeCount(),
      0,
      'handleReadTurn must reclaim zombie driving entry and release IsolateMemory slot',
    )
    ops += 2

    // (I-1) Stale zombie driving entry must NOT cause resumeSession (/recover) to busy-loop
    const sessionZ2 = 'zombie-recover-' + seed
    const reqZ2 = 'zr2-' + seed
    const z2 = await makeZombie(sessionZ2, reqZ2)
    runtimeRegistry.faults.onDriveStep = undefined
    advanceTime(140)
    // Fire DO alarm directly against appZombie (same isolate holding the zombie!)
    await (z2.entry.instance as { alarm(): Promise<void> }).alarm()
    z2.restoreHeartbeat()
    const z2Done = await appZombie.fetch(
      new Request('https://test.local/sessions/' + sessionZ2 + '/turns/' + reqZ2),
      envZombie,
    )
    assert.equal(((await z2Done.json()) as { status: string }).status, 'completed')
    assert.equal(
      IsolateMemory.activeCount(),
      0,
      'resumeSession must reclaim stale zombie driving entry before driving recovery',
    )
    ops += 2

    // (I-2) Stale zombie driving entry must NOT hang acquireSession on a new POST /turns
    const sessionZ3 = 'zombie-acquire-' + seed
    const reqZ3 = 'zr3-' + seed
    const reqZ4 = 'zr4-' + seed
    const z3 = await makeZombie(sessionZ3, reqZ3)
    runtimeRegistry.faults.onDriveStep = undefined
    advanceTime(140)
    const nextRes = await appZombie.fetch(
      new Request('https://test.local/sessions/' + sessionZ3 + '/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'fresh turn after zombie', request_id: reqZ4 }),
      }),
      envZombie,
    )
    z3.restoreHeartbeat()
    assert.equal(nextRes.status, 200)
    assert.equal(((await nextRes.json()) as { status: string }).status, 'completed')
    await appZombie.evictSession({ account: 'acct-oom', name: sessionZ3 })
    assert.equal(IsolateMemory.activeCount(), 0)
    ops += 2
    const disposedAfterZombies = runtimeRegistry.disposedWhileInUse

    // -------------------------------------------------------------------------
    // INVARIANT J: ctx.waitUntil background hard cap aborts an overlong single
    // runtime.drive() call BEFORE 30s, runs finally (no zombie driving entry),
    // arms DO recovery alarm, and completes cleanly on recovery.
    // -------------------------------------------------------------------------
    const sessionBgCap = 'bg-hardcap-' + seed
    const reqBgCap = 'bgc-' + seed
    let bgCapAttempts = 0
    let sawBgHardCapAbort = false
    runtimeRegistry.faults.onDriveStep = async ({ options: rtOpts, requestId }) => {
      if (requestId !== reqBgCap) return
      bgCapAttempts++
      if (bgCapAttempts === 1) {
        abortStallEgress = true
        try {
          await rtOpts.dispatch(
            {
              body: new Uint8Array(),
              endpoint: 'https://api.anthropic.com/v1/messages',
              headers: [],
              length: 0,
              method: 'POST',
              origin: 'root',
              provider: 'claude',
            },
            new AbortController().signal,
            { created_at: Date.now() },
          )
        } catch (err) {
          sawBgHardCapAbort = true
          throw err
        } finally {
          abortStallEgress = false
        }
      }
    }
    const ctxBgCap = createExecutionContext(false)
    const bgCapRes = await appShortCap.fetch(
      new Request('https://test.local/sessions/' + sessionBgCap + '/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'overlong single step', request_id: reqBgCap }),
      }),
      envShortCap,
      ctxBgCap as unknown as ExecutionContext,
    )
    assert.equal(bgCapRes.status, 202)
    await ctxBgCap.flush()
    assert.ok(sawBgHardCapAbort, 'ctx.waitUntil background hardCap must abort stalled drive')
    assert.equal(
      IsolateMemory.activeCount(),
      0,
      'hard-capped ctx.waitUntil drive must clean up driving & IsolateMemory cleanly',
    )
    const bgCapEntry = doMap.get(JSON.stringify(['acct-oom', sessionBgCap]))!
    await (bgCapEntry.instance as { alarm(): Promise<void> }).alarm()
    runtimeRegistry.faults.onDriveStep = undefined
    const bgCapDone = await appCold.fetch(
      new Request('https://test.local/sessions/' + sessionBgCap + '/turns/' + reqBgCap),
      envCold,
    )
    assert.equal(((await bgCapDone.json()) as { status: string }).status, 'completed')
    ops += 2

    // Global safety assertions
    assert.equal(runtimeRegistry.doubleDisposes, 0, 'double dispose detected')
    assert.equal(runtimeRegistry.useAfterDisposes, 0, 'use after dispose detected')
    assert.equal(
      runtimeRegistry.disposedWhileInUse,
      disposedAfterZombies,
      'disposed while in use detected outside abandoned zombie reclamation',
    )
    assert.equal(runtimeRegistry.doWasmInstantiations, 0, 'WASM instantiated inside DO')
    assert.equal(IsolateMemory.activeCount(), 0, 'active isolate slots leaked')
    assert.equal(IsolateMemory.snapshot().reservationCount, 0, 'isolate reservations leaked')

    return {
      digest:
        'seed=' +
        seed +
        ':ro=' +
        runtimeRegistry.readOnlyOpens +
        ':rec=' +
        recoverStatuses.join(',') +
        ':hands=' +
        observedHandCountTurn2 +
        ':rng=' +
        rng.int(0, 1000),
      invariants: [
        'zero_wasm_turn_reads',
        'isolate_capacity_refuses_before_wasm',
        'zero_zero_tool_turns_on_late_hand_attach',
      ],
      ops,
    }
  } finally {
    Date.now = baseDateNow
    runtimeRegistry.faults.onDriveStep = undefined
    runtimeRegistry.faults.onDispose = undefined
    for (const s of [
      sessionA,
      'cap-1-' + seed,
      'cap-2-' + seed,
      'cap-3-' + seed,
      'ws-async-' + seed,
      'hand-late-' + seed,
      'recover-abort-' + seed,
      'hang-x-' + seed,
      'clean-y-' + seed,
      'slice-yield-' + seed,
      'zombie-read-' + seed,
      'zombie-recover-' + seed,
      'zombie-acquire-' + seed,
      'bg-hardcap-' + seed,
    ]) {
      await appPrimary
        .deleteSession(envPrimary, { account: 'acct-oom', name: s })
        .catch(() => undefined)
    }
  }
}
