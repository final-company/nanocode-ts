import * as Assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as IsolateMemory from '../src/cloudflare/internal/IsolateMemory.ts'
import {
  runtimeFloorBytes,
  runtimeJsOverheadBytes,
  workspaceShellOverheadBytes,
} from '../src/cloudflare/internal/SessionOptions.ts'

const MiB = 1024 * 1024

describe('IsolateMemory', () => {
  it('enforces maxConcurrentActiveRuntimes atomically across concurrent admissions', async () => {
    const budget = 80 * MiB
    const maxActive = 2

    const r1 = await IsolateMemory.admit({
      budgetBytes: budget,
      hasWorkspace: false,
      maxActive,
      waitMs: 0,
    })
    const r2 = await IsolateMemory.admit({
      budgetBytes: budget,
      hasWorkspace: false,
      maxActive,
      waitMs: 0,
    })

    try {
      Assert.equal(IsolateMemory.activeCount(), 2)
      await Assert.rejects(
        () =>
          IsolateMemory.admit({ budgetBytes: budget, hasWorkspace: false, maxActive, waitMs: 0 }),
        IsolateMemory.CapacityError,
      )
    } finally {
      r1.release()
      r2.release()
    }
    Assert.equal(IsolateMemory.activeCount(), 0)
    Assert.equal(IsolateMemory.totalBytes(), 0)
  })

  it('evicts oldest idle runtimes across runners before refusing new admission', async () => {
    const evicted: string[] = []
    let idA: symbol | undefined
    let idB: symbol | undefined
    let idActive: symbol | undefined

    idA = IsolateMemory.register({
      active: false,
      child: false,
      evict: async () => {
        evicted.push('A')
        IsolateMemory.unregister(idA)
      },
      hasWorkspace: false,
      lastUsedAt: () => 100,
      memoryBytes: () => 20 * MiB,
    })
    idB = IsolateMemory.register({
      active: false,
      child: false,
      evict: async () => {
        evicted.push('B')
        IsolateMemory.unregister(idB)
      },
      hasWorkspace: false,
      lastUsedAt: () => 200,
      memoryBytes: () => 20 * MiB,
    })
    idActive = IsolateMemory.register({
      active: true,
      child: false,
      evict: async () => {
        evicted.push('ACTIVE')
        IsolateMemory.unregister(idActive)
      },
      hasWorkspace: false,
      lastUsedAt: () => 50,
      memoryBytes: () => 20 * MiB,
    })

    try {
      // Total currently: 3 * (20 + 2) = 66 MiB. New non-workspace needs 6 MiB.
      // Budget 45 MiB -> must evict oldest idle A first, then B, never ACTIVE.
      const res = await IsolateMemory.admit({
        budgetBytes: 45 * MiB,
        hasWorkspace: false,
        maxActive: 3,
        waitMs: 0,
      })
      try {
        Assert.deepEqual(evicted, ['A', 'B'])
        Assert.equal(IsolateMemory.activeCount(), 2)
        Assert.ok(IsolateMemory.totalBytes() <= 45 * MiB)
      } finally {
        res.release()
      }
    } finally {
      IsolateMemory.unregister(idA)
      IsolateMemory.unregister(idB)
      IsolateMemory.unregister(idActive)
    }
    Assert.equal(IsolateMemory.totalBytes(), 0)
  })

  it('accounts for active memory + workspace overhead and rejects excess before WASM open', async () => {
    const budget = 16 * MiB
    const perWs = runtimeFloorBytes + runtimeJsOverheadBytes + workspaceShellOverheadBytes
    Assert.equal(perWs, 9.5 * MiB)

    const r1 = await IsolateMemory.admit({
      budgetBytes: budget,
      hasWorkspace: true,
      maxActive: 3,
      waitMs: 0,
    })
    try {
      await Assert.rejects(
        () =>
          IsolateMemory.admit({ budgetBytes: budget, hasWorkspace: true, maxActive: 3, waitMs: 0 }),
        IsolateMemory.CapacityError,
      )
      const r2 = await IsolateMemory.admit({
        budgetBytes: budget,
        hasWorkspace: false,
        maxActive: 3,
        waitMs: 0,
      })
      try {
        Assert.equal(IsolateMemory.totalBytes(), 15 * MiB)
      } finally {
        r2.release()
      }
    } finally {
      r1.release()
    }
    Assert.equal(IsolateMemory.totalBytes(), 0)
  })

  it('never 503-blocks readOnly turn reads/drains when drive slots are 100% saturated, and serializes bursts cleanly', async () => {
    const budget = 84 * MiB
    const drives = await Promise.all(
      Array.from({ length: 12 }, () =>
        IsolateMemory.admit({ budgetBytes: budget, hasWorkspace: false, maxActive: 12, waitMs: 0 }),
      ),
    )
    try {
      Assert.equal(IsolateMemory.activeCount(), 12)
      // 13th drive MUST be refused cleanly before WASM open
      await Assert.rejects(
        () =>
          IsolateMemory.admit({
            budgetBytes: budget,
            hasWorkspace: false,
            maxActive: 12,
            waitMs: 0,
          }),
        IsolateMemory.CapacityError,
      )

      // Meanwhile, a burst of 10 concurrent readOnly opens (turn reads / event drains) MUST ALL
      // succeed without 503 by serializing cleanly through maxReadOnly=4!
      let peakReadOnly = 0
      const completed = await Promise.all(
        Array.from({ length: 10 }, async (_, idx) => {
          const r = await IsolateMemory.admit({
            budgetBytes: budget,
            hasWorkspace: false,
            maxReadOnly: 4,
            readOnly: true,
            waitMs: 2_000,
          })
          peakReadOnly = Math.max(peakReadOnly, IsolateMemory.readOnlyCount())
          Assert.ok(IsolateMemory.totalBytes() <= 104 * MiB)
          await new Promise((resolve) => setTimeout(resolve, 10 + (idx % 3) * 5))
          r.release()
          return idx
        }),
      )
      Assert.equal(completed.length, 10)
      Assert.ok(peakReadOnly >= 2 && peakReadOnly <= 4, 'peakReadOnly=' + peakReadOnly)
      Assert.equal(IsolateMemory.readOnlyCount(), 0)
    } finally {
      for (const r of drives) r.release()
    }
    Assert.equal(IsolateMemory.activeCount(), 0)
    Assert.equal(IsolateMemory.totalBytes(), 0)
  })

  it('wakes bounded waiters immediately when an active runtime releases', async () => {
    const r1 = await IsolateMemory.admit({
      budgetBytes: 80 * MiB,
      hasWorkspace: false,
      maxActive: 1,
      waitMs: 0,
    })
    setTimeout(() => r1.release(), 15)
    const r2 = await IsolateMemory.admit({
      budgetBytes: 80 * MiB,
      hasWorkspace: false,
      maxActive: 1,
      waitMs: 200,
    })
    r2.release()
    Assert.equal(IsolateMemory.activeCount(), 0)
  })

  it('gates readOnly opens by raw WASM bytes so 12 grown drives never 503-starve GET /events', async () => {
    const ids: symbol[] = []
    for (let i = 0; i < 12; i++) {
      ids.push(
        IsolateMemory.register({
          active: true,
          child: false,
          evict: async () => {},
          hasWorkspace: false,
          lastUsedAt: () => Date.now(),
          memoryBytes: () => 7 * MiB,
        }),
      )
    }
    try {
      // 12 * (7 + 1.5) = 102 MiB padded > 80 MiB budget and near 104 MiB readCeiling,
      // while actual raw WASM is 12 * 7 = 84 MiB -> 4 concurrent readOnly MUST still succeed!
      Assert.equal(IsolateMemory.totalBytes(), 102 * MiB)
      Assert.equal(IsolateMemory.rawWasmBytes(), 84 * MiB)
      const reads = await Promise.all(
        Array.from({ length: 4 }, () =>
          IsolateMemory.admit({ hasWorkspace: false, readOnly: true, waitMs: 0 }),
        ),
      )
      try {
        Assert.equal(IsolateMemory.readOnlyCount(), 4)
        Assert.equal(IsolateMemory.rawWasmBytes(), 100 * MiB)
      } finally {
        for (const r of reads) r.release()
      }
    } finally {
      for (const id of ids) IsolateMemory.unregister(id)
    }
    Assert.equal(IsolateMemory.totalBytes(), 0)
  })

  it('leaves bin-packing headroom for concurrent workspace sessions alongside 10 bare-metal drives', async () => {
    const bare = await Promise.all(
      Array.from({ length: 10 }, () => IsolateMemory.admit({ hasWorkspace: false, waitMs: 0 })),
    )
    const ws: IsolateMemory.Reservation[] = []
    try {
      // 10 bare-metal = 55 MiB (2 slots & 25 MiB remain in default 80 MiB / 12 slot budget)
      Assert.equal(IsolateMemory.totalBytes(), 55 * MiB)
      ws.push(await IsolateMemory.admit({ hasWorkspace: true, waitMs: 0 }))
      ws.push(await IsolateMemory.admit({ hasWorkspace: true, waitMs: 0 }))
      Assert.equal(IsolateMemory.activeCount(), 12)
      Assert.equal(IsolateMemory.totalBytes(), 74 * MiB)
      await Assert.rejects(
        () => IsolateMemory.admit({ hasWorkspace: true, waitMs: 0 }),
        IsolateMemory.CapacityError,
      )
    } finally {
      for (const r of ws) r.release()
      for (const r of bare) r.release()
    }
    Assert.equal(IsolateMemory.totalBytes(), 0)
  })
})
