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

    const r1 = await IsolateMemory.admit({ budgetBytes: budget, hasWorkspace: false, maxActive, waitMs: 0 })
    const r2 = await IsolateMemory.admit({ budgetBytes: budget, hasWorkspace: false, maxActive, waitMs: 0 })

    try {
      Assert.equal(IsolateMemory.activeCount(), 2)
      await Assert.rejects(
        () => IsolateMemory.admit({ budgetBytes: budget, hasWorkspace: false, maxActive, waitMs: 0 }),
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
      const res = await IsolateMemory.admit({
        budgetBytes: 65 * MiB,
        hasWorkspace: false,
        maxActive: 3,
        waitMs: 0,
      })
      try {
        Assert.deepEqual(evicted, ['A', 'B'])
        Assert.equal(IsolateMemory.activeCount(), 2)
        Assert.ok(IsolateMemory.totalBytes() <= 65 * MiB)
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
    const budget = 60 * MiB
    const perWs = runtimeFloorBytes + runtimeJsOverheadBytes + workspaceShellOverheadBytes
    Assert.equal(perWs, 34 * MiB)

    const r1 = await IsolateMemory.admit({ budgetBytes: budget, hasWorkspace: true, maxActive: 3, waitMs: 0 })
    try {
      await Assert.rejects(
        () => IsolateMemory.admit({ budgetBytes: budget, hasWorkspace: true, maxActive: 3, waitMs: 0 }),
        IsolateMemory.CapacityError,
      )
      const r2 = await IsolateMemory.admit({
        budgetBytes: budget,
        hasWorkspace: false,
        maxActive: 3,
        waitMs: 0,
      })
      try {
        Assert.equal(IsolateMemory.totalBytes(), 52 * MiB)
      } finally {
        r2.release()
      }
    } finally {
      r1.release()
    }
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
})
