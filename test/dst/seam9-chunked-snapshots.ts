import * as assert from 'node:assert/strict'
import * as GateStore from '../../src/cloudflare/internal/GateStore.ts'
import * as WorkerRunner from '../../src/cloudflare/internal/WorkerRunner.ts'
import type * as Contracts from '../../src/Contracts.ts'
import type { SeamResult } from './seam1-lease.ts'
import {
  Rng,
  SimDurableObjectState,
  VirtualClock,
  actorContext,
  runInWorkerActor,
  runtimeRegistry,
  wrapDoActor,
} from './sim.ts'

const { GateStore: GateStoreClass } = GateStore.create()

const SESSION: Contracts.GateSession = {
  id: '550e8400-e29b-41d4-a716-446655440099',
  key: 99n,
}

function makeKey(gen: number, kind: number, seq: number): Uint8Array {
  const out = new Uint8Array(10)
  out[0] = 0
  const view = new DataView(out.buffer)
  view.setUint32(1, gen, true)
  out[5] = kind
  view.setUint32(6, seq, true)
  return out
}

function makeBlob(seed: number, len: number): Uint8Array {
  const out = new Uint8Array(len)
  for (let i = 0; i < len; i += 64) {
    out[i] = (seed + i) & 0xff
  }
  out[0] = seed & 0xff
  out[len - 1] = (seed ^ 0x5a) & 0xff
  return out
}

export async function runSeam9(seed: number): Promise<SeamResult> {
  const rng = new Rng(seed)
  runtimeRegistry.reset()

  let ops = 0

  // 1. Multi-batch stageSnapshotRows + putSnapshotRows (cleared=true & incremental) + snapshotRowsPage
  const state = new SimDurableObjectState('seam9-store-' + seed)
  const store = new GateStoreClass(state as unknown as DurableObjectState, {})
  const claimed = store.claim(SESSION)
  ops++
  assert.equal(claimed.epoch, 1)

  let last = 0
  const gateCount = 4 + rng.int(6)
  for (let i = 0; i < gateCount; i++) {
    const res = store.append({
      body: makeBlob(seed + i, 256),
      epoch: 1,
      expected: last,
      session: SESSION,
    })
    assert.equal(res.appended, true)
    last = res.head.last
    ops++
  }

  const oldRows: Contracts.GateSnapshotRow[] = []
  for (let i = 0; i < 4; i++) {
    oldRows.push({ body: makeBlob(seed + 100 + i, 32 * 1024), key: makeKey(1, 1, i) })
  }
  assert.equal(
    store.putSnapshotRows({
      cleared: true,
      dropped: [],
      epoch: 1,
      head: makeBlob(seed + 1, 2048),
      rows: oldRows,
      session: SESSION,
    }),
    true,
  )
  ops++

  const rowCount = 12 + rng.int(12)
  const rowSize = 128 * 1024
  const expected = new Map<string, Uint8Array>()
  const gen2Head = makeBlob(seed + 2, 4096)
  expected.set('', gen2Head)

  const gen2Rows: Contracts.GateSnapshotRow[] = []
  for (let i = 0; i < rowCount; i++) {
    const key = makeKey(2, 1, i)
    const body = makeBlob(seed + 200 + i, rowSize)
    assert.ok(body.byteLength < 2 * 1024 * 1024, 'chunk row must remain below 2 MiB DO limit')
    gen2Rows.push({ body, key })
    expected.set(Buffer.from(key).toString('hex'), body)
  }

  const batchSize = 3 + rng.int(3)
  let firstStage = true
  for (let i = 0; i < gen2Rows.length - 2; i += batchSize) {
    const slice = gen2Rows.slice(i, Math.min(i + batchSize, gen2Rows.length - 2))
    const ok = store.stageSnapshotRows({
      cleared: firstStage,
      epoch: 1,
      rows: slice,
      session: SESSION,
    })
    assert.equal(ok, true, 'stageSnapshotRows must succeed for active epoch')
    firstStage = false
    ops++
  }
  const finalOk = store.putSnapshotRows({
    cleared: firstStage,
    dropped: [],
    epoch: 1,
    head: gen2Head,
    rows: gen2Rows.slice(gen2Rows.length - 2),
    session: SESSION,
  })
  assert.equal(finalOk, true, 'final putSnapshotRows commit must succeed')
  ops++

  const pageLimit = 512 * 1024
  const seen = new Map<string, Uint8Array>()
  let after: Uint8Array | undefined
  let pages = 0
  for (;;) {
    const page = store.snapshotRowsPage({ after, maxBytes: pageLimit, session: SESSION })
    pages++
    ops++
    let pageBytes = 0
    for (const row of page.rows) {
      const hex = Buffer.from(row.key).toString('hex')
      assert.equal(seen.has(hex), false, 'snapshotRowsPage must not return duplicate keys')
      seen.set(hex, row.body)
      pageBytes += row.key.byteLength + row.body.byteLength
    }
    assert.ok(
      pageBytes <= pageLimit + rowSize + 64,
      'snapshotRowsPage must bound bytes read per RPC: got ' + pageBytes,
    )
    if (page.done || page.rows.length === 0) break
    after = page.rows[page.rows.length - 1]!.key
    assert.ok(pages <= rowCount + 2, 'snapshotRowsPage must terminate')
  }

  assert.equal(
    seen.size,
    expected.size,
    'every gen2 row + head must survive cleared multi-batch stage+commit',
  )
  for (const [hex, body] of expected) {
    const actual = seen.get(hex)
    assert.ok(actual !== undefined, 'missing snapshot row ' + hex)
    assert.equal(actual.byteLength, body.byteLength)
    assert.equal(actual[0], body[0])
    assert.equal(actual[actual.byteLength - 1], body[body.byteLength - 1])
  }

  // 2. Verify WorkerRunner stays O(1) RPCs/turn under Workload-T-sized WASM growth (< defaultRetireBytes = 48 MiB)
  //    and maintains doWasmInstantiations === 0 + doModelFetches === 0
  const workerRunner = WorkerRunner.create({
    authenticate: async () => 'acct-t',
    egress: () => ({
      async fetch() {
        return Response.json({ ok: true })
      },
    }),
    idleMs: 60_000,
    maxWarmSessions: 1,
    wasm: {} as unknown as WebAssembly.Module,
  })

  let doRpcs = 0
  const wrGates = new Map<string, GateStore.Store>()
  const wrEnv = {
    GATE_STORE: {
      idFromName(n: string) {
        return { name: n, toString: () => n }
      },
      get(id: { name?: string; toString(): string }) {
        const k = id.name ?? id.toString()
        let inst = wrGates.get(k)
        if (!inst) {
          const st = new SimDurableObjectState('wr-t-' + seed + '-' + k)
          const raw = wrapDoActor(
            new workerRunner.GateStore(st as unknown as DurableObjectState, {}),
          )
          inst = new Proxy(raw, {
            get(target, prop, receiver) {
              const val = Reflect.get(target, prop, receiver)
              if (typeof val !== 'function') return val
              return (...args: unknown[]) => {
                doRpcs++
                return val.apply(target, args)
              }
            },
          })
          wrGates.set(k, inst)
        }
        return inst
      },
    },
    MODEL_AUTH: 'api_key',
  } as unknown as WorkerRunner.Env

  const clock = new VirtualClock(1_764_900_000_000 + seed * 1000)
  clock.install()
  runtimeRegistry.faults.driveYieldMs = 0
  runtimeRegistry.faults.memoryGrowthPerTurn = 3 * 1024 * 1024
  const wasmBefore = actorContext.doWasmInstantiations
  const fetchBefore = actorContext.doModelFetches
  const createdBefore = runtimeRegistry.totalCreated
  try {
    const turnCount = 10
    for (let i = 0; i < turnCount; i++) {
      const resp = await runInWorkerActor(() =>
        workerRunner.fetch(
          new Request('https://wr.local/sessions/heavy-t-' + seed + '/turns', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ prompt: 'heavy turn ' + i, request_id: 'ht-' + seed + '-' + i }),
          }),
          wrEnv,
        ),
      )
      assert.equal(resp.status, 200)
      ops++
    }
    assert.equal(
      runtimeRegistry.totalCreated - createdBefore,
      1,
      'heavy Workload T turns under 48 MiB growth must stay warm with zero eviction thrashing',
    )
    assert.ok(doRpcs <= turnCount * 2 + 4, 'DO RPCs must remain O(1)/turn: got ' + doRpcs)
    assert.equal(actorContext.doWasmInstantiations, wasmBefore, 'doWasmInstantiations must be 0')
    assert.equal(actorContext.doModelFetches, fetchBefore, 'doModelFetches must be 0')
    await workerRunner.evict()
  } finally {
    runtimeRegistry.faults.memoryGrowthPerTurn = 0
    clock.restore()
  }

  return {
    digest: 'chunked-ok:' + ops + ':' + pages + ':' + seen.size + ':' + doRpcs,
    invariants: [
      'stageSnapshotRows + putSnapshotRows with cleared=true preserves all staged chunks',
      'snapshotRowsPage bounds bytes per DO RPC and reassembles lossless key order',
      'heavy Workload T turns stay warm with O(1) DO RPCs/turn and zero eviction thrashing',
      'doWasmInstantiations === 0 and doModelFetches === 0',
    ],
    ops,
  }
}
